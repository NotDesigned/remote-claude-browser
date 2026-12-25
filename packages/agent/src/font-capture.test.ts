import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { encodeBase64 } from "./base64";
import {
  addFontsToSnapshot,
  fontFaceRule,
  installFontCapture,
  type FontCapture,
} from "./font-capture";
import { installNativeMask } from "./native-mask";

class FakeFontFace {
  constructor(
    readonly family: string,
    readonly source: unknown,
  ) {}
}

function fakeWindow() {
  const set = new Set<object>();
  class FakeFontFaceSet {
    add(face: object) {
      set.add(face);
      return this;
    }
    has(face: object) {
      return set.has(face);
    }
    delete(face: object) {
      return set.delete(face);
    }
  }
  return {
    FontFace: FakeFontFace,
    FontFaceSet: FakeFontFaceSet,
    location: { href: "https://frame.test/doc/page" },
    fonts: new FakeFontFaceSet(),
    set,
  };
}

let lastId = 1_000;
const newId = () => ++lastId;
/** The rules in the next snapshot. */
const css = (capture: FontCapture) =>
  capture
    .styles(newId)
    .map(({ attributes }) => attributes!._cssText)
    .join("\n");

describe("fontFaceRule", () => {
  it("writes the same font as a stylesheet rule", () => {
    expect(
      fontFaceRule({
        family: "Icons",
        source: 'url("https://a.test/i.woff2")',
        descriptors: { weight: "300 800", style: "normal", unicodeRange: "U+E000-F8FF" },
      }),
    ).toBe(
      '@font-face { font-family: "Icons"; src: url("https://a.test/i.woff2"); font-style: normal; font-weight: 300 800; unicode-range: U+E000-F8FF; }',
    );
  });

  it("embeds bytes, and keeps a quoted family name valid", () => {
    expect(fontFaceRule({ family: '"Fizzy Lake"', source: new Uint8Array([1, 2, 3]) })).toBe(
      '@font-face { font-family: "Fizzy Lake"; src: url("data:font/woff2;base64,AQID"); }',
    );
  });

  it("encodes more than one chunk", () => {
    const bytes = new Uint8Array(0x8000 * 2 + 1).fill(65);
    expect(atob(encodeBase64(bytes))).toBe("A".repeat(bytes.length));
  });
});

describe("installFontCapture", () => {
  it("remembers only fonts added to the document, and copies their bytes", () => {
    const win = fakeWindow();
    const capture = installFontCapture(win as unknown as Window);
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    new win.FontFace("Unused", buffer);
    const face = new win.FontFace("Icons", buffer);
    expect(face).toBeInstanceOf(FakeFontFace);
    new Uint8Array(buffer).fill(0);
    win.fonts.add(face);
    expect(win.set.has(face)).toBe(true);
    expect(css(capture)).toBe(
      '@font-face { font-family: "Icons"; src: url("data:font/woff2;base64,AQID"); }',
    );
  });

  it("reads the descriptors only when the font is added, as the browser alone would", () => {
    const win = fakeWindow();
    const capture = installFontCapture(win as unknown as Window);
    const reads: PropertyKey[] = [];
    const descriptors = new Proxy(
      { weight: "700" },
      {
        get(target, key, receiver) {
          reads.push(key);
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
    const make = () =>
      new (win.FontFace as unknown as new (...args: unknown[]) => object)(
        "Bold",
        "url(a.woff2)",
        descriptors,
      );
    make();
    expect(reads).toEqual([]);
    const face = make();
    expect(reads).toEqual([]);
    win.fonts.add(face);
    expect(reads.length).toBeGreaterThan(0);
    expect(css(capture)).toContain("font-weight: 700");
  });

  it("resolves a relative source against the document", () => {
    const win = fakeWindow();
    const capture = installFontCapture(win as unknown as Window);
    win.fonts.add(new win.FontFace("Icons", "url(../i.woff2)"));
    expect(css(capture)).toContain('src: url("https://frame.test/i.woff2")');
  });

  it("tells once of fonts that arrive together after a snapshot", () => {
    const win = fakeWindow();
    const onLateFont = vi.fn();
    const timers: (() => void)[] = [];
    const capture = installFontCapture(win as unknown as Window, {
      setTimer: (callback) => timers.push(callback),
    });
    capture.onLateFont = onLateFont;
    win.fonts.add(new win.FontFace("Early", "url(a.woff2)"));
    expect(timers).toHaveLength(0);

    css(capture);
    win.fonts.add(new win.FontFace("Late", "url(b.woff2)"));
    win.fonts.add(new win.FontFace("Later", "url(c.woff2)"));
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(onLateFont).toHaveBeenCalledOnce();
  });
});

describe("installFontCapture with hardening", () => {
  /** A page realm whose FontFace is a built-in-like class, with the agent's mask installed. */
  function hardenedPage() {
    const context = createContext({});
    const realm = runInContext(
      `globalThis.FontFace = class FontFace { constructor(family, source) { this.family = family; } };
       globalThis.location = { href: "https://frame.test/" };
       globalThis`,
      context,
    ) as Window & typeof globalThis;
    const originalFontFace = realm.FontFace;
    installFontCapture(realm, { mask: installNativeMask(realm) });
    const run = <T>(code: string): T => runInContext(code, context) as T;
    return { realm, originalFontFace, run };
  }

  it("throws the realm's TypeError when the page makes FontFace's prototype chain a cycle", () => {
    const { realm, run } = hardenedPage();
    for (const code of [
      "Object.setPrototypeOf(FontFace, FontFace)",
      "Object.setPrototypeOf(FontFace, Object.create(FontFace))",
    ]) {
      let thrown: unknown;
      try {
        run(code);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(realm.TypeError);
      expect((thrown as Error).message).toBe("Cyclic __proto__ value");
    }
    // An ordinary prototype still takes, and can be put back.
    expect(
      run(`(() => {
        const before = Object.getPrototypeOf(FontFace);
        const other = function () {};
        Object.setPrototypeOf(FontFace, other);
        const took = Object.getPrototypeOf(FontFace) === other;
        Object.setPrototypeOf(FontFace, before);
        return took && Object.getPrototypeOf(FontFace) === before;
      })()`),
    ).toBe(true);
  });

  it("constructs and answers instanceof as before, and is its prototype's constructor", () => {
    const { originalFontFace, run } = hardenedPage();
    const descriptor = run<PropertyDescriptor>(
      "Object.getOwnPropertyDescriptor(FontFace.prototype, 'constructor')",
    );
    expect(descriptor).toMatchObject({ writable: true, enumerable: false, configurable: true });
    expect(
      run(`(() => {
        const face = new FontFace("Icons", "url(i.woff2)");
        return [
          face instanceof FontFace,
          face.constructor === FontFace,
          FontFace.prototype.constructor === FontFace,
          face.family,
          FontFace.name,
          FontFace.length,
        ];
      })()`),
    ).toEqual([true, true, true, "Icons", "FontFace", 2]);
    expect(run("FontFace") === originalFontFace).toBe(false);
    expect(run("Object.getPrototypeOf(new FontFace('x', 'y'))")).toBe(originalFontFace.prototype);
    expect(() => run("FontFace('x', 'y')")).toThrow(/class constructor/i);
  });

  it("ignores traps a page puts on Object.prototype", () => {
    const { run } = hardenedPage();
    // In the browser the agent shares the page's Object.prototype; here the agent's is this realm's.
    Object.defineProperty(Object.prototype, "get", {
      configurable: true,
      writable: true,
      value: () => "page",
    });
    let name: unknown;
    try {
      name = run("FontFace.name");
    } finally {
      delete (Object.prototype as { get?: unknown }).get;
    }
    expect(name).toBe("FontFace");
  });
});

describe("addFontsToSnapshot", () => {
  const snapshot = () => ({
    type: 0,
    childNodes: [
      { type: 1 },
      {
        type: 2,
        tagName: "html",
        childNodes: [{ type: 2, tagName: "head", childNodes: [] as unknown[] }],
      },
    ],
  });
  const head = (root: ReturnType<typeof snapshot>) =>
    root.childNodes[1]!.childNodes![0]!.childNodes!;

  const style = { type: 2, tagName: "style", attributes: { _cssText: "@font-face {}" }, id: 9 };

  it("adds the stylesheets to the head", () => {
    const root = snapshot();
    addFontsToSnapshot(root, [style]);
    expect(head(root)).toEqual([style]);
  });

  it("changes nothing without fonts, or without a head", () => {
    const root = snapshot();
    addFontsToSnapshot(root, []);
    expect(head(root)).toEqual([]);
    expect(() => addFontsToSnapshot({ type: 0, childNodes: [] }, [style])).not.toThrow();
  });
});

describe("what has changed of the fonts", () => {
  interface Change {
    adds: { parentId: number; node: { id: number; attributes: { _cssText: string } } }[];
    removes: { parentId: number; id: number }[];
  }
  const page = () => {
    const win = fakeWindow();
    const capture = installFontCapture(win as unknown as Window);
    const face = (family: string) => new win.FontFace(family, `url(/${family}.woff2)`);
    const change = (head = 7) =>
      (capture.change(head, newId)?.data as unknown as Change | undefined) ?? null;
    return { win, capture, face, change };
  };

  it("gives each font once: with a snapshot, or on its own after it", () => {
    const { win, capture, face, change } = page();
    win.fonts.add(face("First"));
    expect(css(capture)).toContain("First");
    expect(change()).toBeNull();
    win.fonts.add(face("Second"));
    win.fonts.add(face("Third"));
    // Without a head there is no place for them yet.
    expect(change(-1)).toBeNull();
    const { adds, removes } = change()!;
    expect(removes).toEqual([]);
    expect(adds.map(({ parentId }) => parentId)).toEqual([7, 7]);
    expect(adds.map(({ node }) => node.attributes._cssText)).toEqual([
      expect.stringContaining("Second"),
      expect.stringContaining("Third"),
    ]);
    expect(change()).toBeNull();
    expect(css(capture)).toMatch(/First[^]*Second[^]*Third/);
  });

  it("takes away those the page has no more, and does not send one it had only for a moment", () => {
    const { win, capture, face, change } = page();
    const [first, second, moment, third] = ["First", "Second", "Moment", "Third"].map(face);
    win.fonts.add(first!);
    win.fonts.add(second!);
    const [, given] = capture.styles(newId);
    for (const added of [moment!, third!]) win.fonts.add(added);
    for (const removed of [second!, moment!]) win.fonts.delete(removed);
    const { adds, removes } = change()!;
    expect(adds.map(({ node }) => node.attributes._cssText)).toEqual([
      expect.stringContaining("Third"),
    ]);
    expect(removes).toEqual([{ parentId: 7, id: given!.id }]);
    expect(change()).toBeNull();
    win.fonts.delete(first!);
    expect(css(capture)).not.toMatch(/First|Second|Moment/);
    // The snapshot is without it already.
    expect(change()).toBeNull();
    win.fonts.add(first!);
    expect(change()!.adds).toHaveLength(1);
  });
});
