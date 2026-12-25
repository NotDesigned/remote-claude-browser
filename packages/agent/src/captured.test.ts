// @vitest-environment node
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_CONFIG } from "./config";
import { createEmitter } from "./emit";
import { createMainWorldBridge } from "./main-world-bridge";
import { installFontCapture } from "./font-capture";
import { installNativeMask } from "./native-mask";
import { followNaturalSizes } from "./natural-size";
import { installNotificationShim } from "./notifications";
import { installClosedShadowShim } from "./shadow";

afterEach(() => vi.unstubAllGlobals());

type Spied = [owner: object, key: PropertyKey, name: string];

/** What arrays, typed arrays, strings, regular expressions and other globals offer a page to hook. */
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const arrayIteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as object;
const builtIns = (page: object): Spied[] => [
  [Array.prototype, "slice", "Array.prototype.slice"],
  [Array.prototype, "map", "Array.prototype.map"],
  [Array.prototype, "filter", "Array.prototype.filter"],
  [Array.prototype, "push", "Array.prototype.push"],
  [Array.prototype, Symbol.iterator, "Array.prototype[Symbol.iterator]"],
  [arrayIteratorProto, "next", "%ArrayIteratorPrototype%.next"],
  [Map.prototype, Symbol.iterator, "Map.prototype[Symbol.iterator]"],
  [Map.prototype, "values", "Map.prototype.values"],
  [Set.prototype, Symbol.iterator, "Set.prototype[Symbol.iterator]"],
  [ArrayBuffer, "isView", "ArrayBuffer.isView"],
  [ArrayBuffer.prototype, "slice", "ArrayBuffer.prototype.slice"],
  [typedArrayProto, "slice", "%TypedArray%.prototype.slice"],
  [typedArrayProto, "set", "%TypedArray%.prototype.set"],
  [typedArrayProto, "buffer", "get %TypedArray%.prototype.buffer"],
  [typedArrayProto, "byteLength", "get %TypedArray%.prototype.byteLength"],
  [ArrayBuffer.prototype, "byteLength", "get ArrayBuffer.prototype.byteLength"],
  [Object, "freeze", "Object.freeze"],
  [Object, "getPrototypeOf", "Object.getPrototypeOf"],
  [Object, "getOwnPropertyDescriptor", "Object.getOwnPropertyDescriptor"],
  [Date, "now", "Date.now"],
  [Promise, "resolve", "Promise.resolve"],
  [Promise, "reject", "Promise.reject"],
  [String, "fromCharCode", "String.fromCharCode"],
  [String.prototype, "replace", "String.prototype.replace"],
  [RegExp.prototype, "exec", "RegExp.prototype.exec"],
  [RegExp.prototype, Symbol.replace, "RegExp.prototype[Symbol.replace]"],
  [URL.prototype, "href", "get URL.prototype.href"],
  [globalThis, "String", "String"],
  [globalThis, "Number", "Number"],
  [globalThis, "URL", "URL"],
  ...(["structuredClone", "setTimeout"] as const)
    .filter((key) => key in page)
    .map((key): Spied => [page, key, key]),
];

/**
 * Runs `act` while the built-ins a page could replace after the agent started are replaced by
 * spies, as a page would, and returns what reached them. `more` adds to the usual ones: methods,
 * getters and constructors alike.
 */
function watched(act: () => void, more: Spied[] = []): string[] {
  const seen: string[] = [];
  let recording = false;
  // Index loops and assignments: the spies may cover the array methods and iterators themselves.
  const note = (name: string) => {
    if (recording) seen[seen.length] = name;
  };
  const replaced: [object, PropertyKey, PropertyDescriptor][] = [];
  const reflectApply = Reflect.apply;
  const reflectConstruct = Reflect.construct;
  const spy = (owner: object, key: PropertyKey, name: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
    replaced[replaced.length] = [owner, key, descriptor];
    if (descriptor.get !== undefined) {
      const get = descriptor.get;
      Object.defineProperty(owner, key, {
        ...descriptor,
        get(this: unknown) {
          note(name);
          return reflectApply(get, this, []);
        },
      });
      return;
    }
    const original = descriptor.value as (...args: unknown[]) => unknown;
    // A Proxy keeps a constructor's own members (String.fromCharCode) and `new` working.
    const replacement: typeof original = new Proxy(original, {
      apply(target, thisArg, args) {
        note(name);
        return reflectApply(target, thisArg, args);
      },
      construct(target, args, newTarget): object {
        note(name);
        return reflectConstruct(target, args, newTarget === replacement ? target : newTarget);
      },
    });
    Object.defineProperty(owner, key, { ...descriptor, value: replacement });
  };
  const usual: Spied[] = [
    [Function.prototype, "call", "Function.prototype.call"],
    [Function.prototype, "apply", "Function.prototype.apply"],
    [Reflect, "construct", "Reflect.construct"],
    [WeakMap.prototype, "get", "WeakMap.prototype.get"],
    [WeakMap.prototype, "has", "WeakMap.prototype.has"],
    [WeakMap.prototype, "set", "WeakMap.prototype.set"],
    [WeakSet.prototype, "has", "WeakSet.prototype.has"],
    [WeakSet.prototype, "add", "WeakSet.prototype.add"],
    [Set.prototype, "has", "Set.prototype.has"],
    [Set.prototype, "add", "Set.prototype.add"],
    [Set.prototype, "forEach", "Set.prototype.forEach"],
    [Map.prototype, "get", "Map.prototype.get"],
    [Map.prototype, "has", "Map.prototype.has"],
    [Map.prototype, "set", "Map.prototype.set"],
    [Map.prototype, "delete", "Map.prototype.delete"],
    [Map.prototype, "forEach", "Map.prototype.forEach"],
    [Array, "isArray", "Array.isArray"],
    [JSON, "stringify", "JSON.stringify"],
  ];
  const all = [...usual, ...more];
  for (let i = 0; i < all.length; i++) spy(...all[i]!);
  const initKeys = ["bubbles", "cancelable", "composed"];
  for (let i = 0; i < initKeys.length; i++) {
    const key = initKeys[i]!;
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        note(`Object.prototype.${key}`);
        return undefined;
      },
    });
  }
  recording = true;
  try {
    act();
  } finally {
    recording = false;
    for (let i = 0; i < initKeys.length; i++)
      delete (Object.prototype as Record<string, unknown>)[initKeys[i]!];
    for (let i = replaced.length - 1; i >= 0; i--) {
      const [owner, key, descriptor] = replaced[i]!;
      Object.defineProperty(owner, key, descriptor);
    }
  }
  return seen;
}

describe("what the agent's replacements call while the page runs", () => {
  it("the bridge: events, envelopes and outgoing messages", () => {
    const page = new EventTarget();
    vi.stubGlobal("document", page);
    vi.stubGlobal("SubmitEvent", Event);
    const names = { ...DEFAULT_AGENT_CONFIG.bridge, inboundEventName: "in", readyEventName: "go" };
    const bridge = createMainWorldBridge(names, (start) => start(page as Document, false));
    const commands: unknown[] = [];
    bridge.install({
      command: (value) => commands.push(value),
      voice: () => undefined,
      notify: () => undefined,
      node: () => null,
    });
    const emitter = createEmitter(9, bridge.emitBinding);
    const ready = new CustomEvent("go");
    const inbound = new CustomEvent("in", {
      detail: JSON.stringify({ method: "command", args: [{ cmd: "ping" }] }),
    });
    const outbound: unknown[] = [];
    page.addEventListener(names.outboundEventName, (event) =>
      outbound.push((event as CustomEvent).detail),
    );
    expect(
      watched(() => {
        emitter.emit({ kind: "hello", docId: 9, url: "", isTop: true, ts: 0 });
        page.dispatchEvent(ready);
        emitter.emit({ kind: "hello", docId: 9, url: "", isTop: true, ts: 1 });
        page.dispatchEvent(inbound);
      }),
    ).toEqual([]);
    expect(outbound).toHaveLength(2);
    expect(commands).toEqual([{ cmd: "ping" }]);
  });

  it("the sizes of pictures", () => {
    class FakePicture extends EventTarget {
      naturalWidth_ = 0;
      get naturalWidth() {
        return this.naturalWidth_;
      }
      get naturalHeight() {
        return 160;
      }
      get complete() {
        return this.naturalWidth_ > 0;
      }
    }
    const picture = new FakePicture();
    const told: eventWithTime[] = [];
    const sizes = followNaturalSizes(
      { EventTarget, HTMLImageElement: FakePicture } as unknown as Window & typeof globalThis,
      {
        nodeOf: () => picture as unknown as Node,
        tell: (event) => void (told[told.length] = event),
        dom: { parent: () => null, unanchored: () => false, nextFrame: (then) => then() },
      },
    );
    const event = (data: object) =>
      ({ type: EventType.IncrementalSnapshot, data }) as eventWithTime;
    const arrived = new Event("load");
    expect(
      watched(() => {
        sizes.record(picture as unknown as Node, 7);
        sizes.before(event({ source: IncrementalSource.Mutation, attributes: [{ id: 7 }] }));
        picture.naturalWidth_ = 300;
        sizes.before(event({ source: IncrementalSource.Scroll }));
        picture.naturalWidth_ = 200;
        picture.dispatchEvent(arrived);
        picture.naturalWidth_ = 100;
        sizes.before(event({ source: IncrementalSource.ViewportResize }));
      }, [
        // The time of an event is no secret: every one of the recorder's is made with it.
        ...builtIns(globalThis).filter(([owner]) => owner !== Date),
        [Array.prototype, "flatMap", "Array.prototype.flatMap"],
        [FakePicture.prototype, "naturalWidth", "HTMLImageElement.prototype.naturalWidth"],
        [EventTarget.prototype, "addEventListener", "EventTarget.prototype.addEventListener"],
      ]),
    ).toEqual([]);
    expect(told).toHaveLength(3);
  });

  for (const masked of [false, true])
    it(`the closed-shadow shim (${masked ? "hardened" : "legacy"})`, () => {
      class FakeShadowRoot {
        constructor(readonly realMode: string) {}
        get mode() {
          return this.realMode;
        }
      }
      class FakeElement {
        root: FakeShadowRoot | null = null;
        attachShadow(init: { mode: string }) {
          this.root = new FakeShadowRoot(init.mode);
          return this.root;
        }
        get shadowRoot() {
          return this.root?.realMode === "open" ? this.root : null;
        }
      }
      vi.stubGlobal("Element", FakeElement);
      vi.stubGlobal("ShadowRoot", FakeShadowRoot);
      installClosedShadowShim(
        masked ? installNativeMask(globalThis as unknown as Window) : undefined,
      );
      const closed = new FakeElement();
      const open = new FakeElement();
      const closedRoot = closed.attachShadow({ mode: "closed" });
      open.attachShadow({ mode: "open" });
      const read: unknown[] = [];
      expect(
        watched(() => {
          read.push(closed.shadowRoot, open.shadowRoot === open.root, closedRoot.mode);
          read.push(open.root!.mode);
        }),
      ).toEqual([]);
      expect(read).toEqual([null, true, "closed", "open"]);
    });

  /** The window the notification shim is installed in, with only what it uses. */
  function notificationPage() {
    class FakeNode extends EventTarget {
      get baseURI() {
        return "https://example.test/chat/1";
      }
    }
    class FakeDocument extends FakeNode {}
    for (const [key, value] of [
      ["hidden", false],
      ["visibilityState", "visible"],
    ] as const)
      Object.defineProperty(FakeDocument.prototype, key, {
        get: () => value,
        enumerable: true,
        configurable: true,
      });
    (FakeDocument.prototype as unknown as { hasFocus(): boolean }).hasFocus = () => true;
    class FakeStatus extends EventTarget {
      get state() {
        return "denied";
      }
    }
    class FakePermissions {
      async query() {
        return new FakeStatus();
      }
    }
    class FakeRegistration {}
    const document = new FakeDocument() as FakeDocument &
      Pick<Document, "hidden" | "visibilityState" | "hasFocus">;
    const target = {
      EventTarget,
      Event,
      TypeError,
      Promise,
      Function,
      Node: FakeNode,
      Document: FakeDocument,
      document,
      location: { origin: "https://example.test" },
      Permissions: FakePermissions,
      ServiceWorkerRegistration: FakeRegistration,
      setTimeout,
      structuredClone,
    } as unknown as Window & typeof globalThis;
    return { target, document, FakeNode, FakePermissions, FakeRegistration };
  }

  it("the notification shim's permission state and visibility", async () => {
    const { target, document, FakePermissions } = notificationPage();
    installNotificationShim(target, () => undefined);
    const status = (await new FakePermissions().query()) as unknown as PermissionStatus;
    await Promise.resolve();
    const permissions = target.Permissions.prototype as unknown as {
      query(this: unknown, descriptor: object): Promise<PermissionStatus>;
    };
    const queried = await permissions.query.call(new FakePermissions(), {
      name: "notifications",
    });
    const read: unknown[] = [];
    expect(
      watched(() => {
        read.push(queried.state, status.state);
        read.push(document.hidden, document.visibilityState, document.hasFocus());
      }),
    ).toEqual([]);
    expect(read).toEqual(["prompt", "denied", false, "visible", true]);
  });

  for (const masked of [false, true])
    it(`the Notification constructor and showNotification (${masked ? "hardened" : "legacy"})`, async () => {
      const { target, FakeNode, FakeRegistration } = notificationPage();
      const sent: unknown[] = [];
      const shim = installNotificationShim(
        target,
        (message) => void (sent[sent.length] = message),
        masked ? installNativeMask(globalThis as unknown as Window) : undefined,
      );
      await Promise.resolve();
      type PageNotification = Notification & { vibrate: readonly number[]; actions: unknown[] };
      const Notification = target.Notification as unknown as new (
        title: unknown,
        options?: Record<string, unknown>,
      ) => PageNotification;
      const registration = new FakeRegistration() as unknown as {
        showNotification(title: string, options?: Record<string, unknown>): Promise<void>;
        getNotifications(): Promise<PageNotification[]>;
      };
      const pageSpies = (): Spied[] => [
        ...builtIns(target),
        [FakeNode.prototype, "baseURI", "get Node.prototype.baseURI"],
      ];
      let denied: PageNotification | undefined;
      // Without permission: made anyway, with an error event to come.
      expect(watched(() => void (denied = new Notification("t")), pageSpies())).toEqual([]);
      shim.receive({ permission: "granted" });
      sent.length = 0;
      let first: PageNotification | undefined;
      let second: PageNotification | undefined;
      let persistent: Promise<void> | undefined;
      let listed: Promise<PageNotification[]> | undefined;
      expect(
        watched(() => {
          first = new Notification("Done", {
            body: "Your reply is ready",
            icon: "/icon.png",
            tag: "chat",
            data: { reply: 1 },
            vibrate: [100, 50],
          });
          // The same tag replaces the first one.
          second = new Notification("Again", { tag: "chat", vibrate: 200 });
          second.close();
          persistent = registration.showNotification("Saved", {
            tag: "sw",
            actions: [{ action: "open", title: "Open" }],
          });
          listed = registration.getNotifications();
        }, pageSpies()),
      ).toEqual([]);
      expect(denied).toBeInstanceOf(Notification);
      expect(first!.icon).toBe("https://example.test/icon.png");
      expect(first!.data).toEqual({ reply: 1 });
      expect(first!.vibrate).toEqual([100, 50]);
      expect(Object.isFrozen(first!.vibrate)).toBe(true);
      expect(second!.vibrate).toEqual([200]);
      await persistent;
      const open = await listed!;
      expect(open).toHaveLength(1);
      expect(open[0]!.actions).toEqual([{ action: "open", title: "Open" }]);
      expect(sent.map((message) => (message as { op: string }).op)).toEqual([
        "show",
        "show",
        "close",
        "show",
      ]);
    });

  for (const masked of [false, true])
    it(`FontFace and FontFaceSet.add (${masked ? "hardened" : "legacy"})`, () => {
      class FakeFontFace {
        constructor(readonly family: string) {}
      }
      const faces: object[] = [];
      class FakeFontFaceSet {
        add(face: object) {
          faces[faces.length] = face;
          return this;
        }
        has(face: object) {
          return faces.includes(face);
        }
      }
      const later: (() => void)[] = [];
      const win = {
        FontFace: FakeFontFace,
        FontFaceSet: FakeFontFaceSet,
        TypeError,
        location: { href: "https://frame.test/doc/page" },
        setTimeout: (callback: () => void) => (later[later.length] = callback),
      };
      const onLateFont = vi.fn();
      const capture = installFontCapture(
        win as unknown as Window,
        masked ? { mask: installNativeMask(globalThis as unknown as Window) } : {},
      );
      capture.onLateFont = onLateFont;
      // A snapshot went out already: a font now says so, through the page's timer.
      expect(capture.styles(() => 1)).toEqual([]);
      const fonts = new FakeFontFaceSet();
      const bytes = new Uint16Array([0x0201, 0x0403]);
      const buffer = new Uint8Array([5, 6]).buffer;
      const view = new DataView(new Uint8Array([0, 7, 8, 0]).buffer, 1, 2);
      const FontFace = win.FontFace as unknown as new (...args: unknown[]) => object;
      expect(
        watched(() => {
          const made = [
            new FontFace("Bytes", bytes),
            new FontFace("Buffer", buffer),
            new FontFace("View", view),
            new FontFace("Icons", "url(../i.woff2)", { weight: "300 800" }),
          ];
          for (let i = 0; i < made.length; i++) fonts.add(made[i]!);
        }, [...builtIns(win)]),
      ).toEqual([]);
      expect(faces).toHaveLength(4);
      expect(later).toHaveLength(1);
      bytes.fill(0);
      expect(capture.styles(() => 1).map(({ attributes }) => attributes!._cssText)).toEqual([
        '@font-face { font-family: "Bytes"; src: url("data:font/woff2;base64,AQIDBA=="); }',
        '@font-face { font-family: "Buffer"; src: url("data:font/woff2;base64,BQY="); }',
        '@font-face { font-family: "View"; src: url("data:font/woff2;base64,Bwg="); }',
        '@font-face { font-family: "Icons"; src: url("https://frame.test/i.woff2"); font-weight: 300 800; }',
      ]);
    });
});
