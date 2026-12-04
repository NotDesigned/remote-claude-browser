// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_CONFIG } from "./config";
import { createEmitter } from "./emit";
import { createMainWorldBridge } from "./main-world-bridge";
import { installNativeMask } from "./native-mask";
import { installNotificationShim } from "./notifications";
import { installClosedShadowShim } from "./shadow";

afterEach(() => vi.unstubAllGlobals());

/**
 * Runs `act` while the built-ins a page could replace after the agent started are replaced by
 * spies, as a page would, and returns what reached them.
 */
function watched(act: () => void): string[] {
  const seen: string[] = [];
  const replaced: [object, PropertyKey, PropertyDescriptor][] = [];
  const spy = (owner: object, key: PropertyKey, name: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
    replaced.push([owner, key, descriptor]);
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(owner, key, {
      ...descriptor,
      value: function (this: unknown, ...args: unknown[]) {
        seen.push(name);
        return Reflect.apply(original, this, args);
      },
    });
  };
  spy(Function.prototype, "call", "Function.prototype.call");
  spy(Function.prototype, "apply", "Function.prototype.apply");
  spy(WeakMap.prototype, "get", "WeakMap.prototype.get");
  spy(WeakMap.prototype, "has", "WeakMap.prototype.has");
  spy(WeakMap.prototype, "set", "WeakMap.prototype.set");
  spy(WeakSet.prototype, "has", "WeakSet.prototype.has");
  spy(WeakSet.prototype, "add", "WeakSet.prototype.add");
  spy(Set.prototype, "has", "Set.prototype.has");
  spy(Set.prototype, "add", "Set.prototype.add");
  spy(Array, "isArray", "Array.isArray");
  spy(JSON, "stringify", "JSON.stringify");
  for (const key of ["bubbles", "cancelable", "composed"])
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        seen.push(`Object.prototype.${key}`);
        return undefined;
      },
    });
  try {
    act();
  } finally {
    for (const key of ["bubbles", "cancelable", "composed"])
      delete (Object.prototype as Record<string, unknown>)[key];
    for (const [owner, key, descriptor] of replaced.reverse())
      Object.defineProperty(owner, key, descriptor);
  }
  return seen;
}

describe("what the agent's replacements call while the page runs", () => {
  it("the bridge: events, envelopes and outgoing messages", () => {
    const page = new EventTarget();
    vi.stubGlobal("document", page);
    const names = { ...DEFAULT_AGENT_CONFIG.bridge, inboundEventName: "in", readyEventName: "go" };
    const bridge = createMainWorldBridge(names);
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

  it("the notification shim's permission state and visibility", async () => {
    class FakeDocument extends EventTarget {}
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
    const document = new FakeDocument() as FakeDocument &
      Pick<Document, "hidden" | "visibilityState" | "hasFocus">;
    const target = {
      EventTarget,
      Event,
      TypeError,
      Promise,
      Function,
      Document: FakeDocument,
      document,
      location: { origin: "https://example.test" },
      Permissions: FakePermissions,
      setTimeout,
    } as unknown as Window & typeof globalThis;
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
});
