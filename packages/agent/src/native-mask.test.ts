// @vitest-environment node
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  cycleCheckedProxy,
  installNativeMask,
  replaceAccessor,
  replaceMethod,
} from "./native-mask";

/** A realm of its own, so replacing its Function.prototype.toString leaves the tests' alone. */
function realm() {
  const context = createContext({});
  const win = runInContext("globalThis", context) as Window & typeof globalThis;
  const toString = (value: unknown): string =>
    runInContext("(v) => Function.prototype.toString.call(v)", context)(value);
  return { win, toString, run: (code: string) => runInContext(code, context) };
}

/** What a page measures about a function. */
function shape(f: unknown, toString: (value: unknown) => string) {
  const fn = f as { name: string; length: number };
  let constructible = true;
  try {
    Reflect.construct(Object, [], f as () => void);
  } catch {
    constructible = false;
  }
  return {
    keys: Reflect.ownKeys(f as object).map(String),
    name: fn.name,
    length: fn.length,
    text: toString(f),
    prototype: "prototype" in (f as object),
    constructible,
  };
}

describe("native mask", () => {
  it("replaces toString once, with a function that looks like the browser's own", () => {
    const { win, toString } = realm();
    const native = shape(win.Function.prototype.toString, toString);
    const mask = installNativeMask(win);
    expect(installNativeMask(win)).toBe(mask);
    expect(shape(win.Function.prototype.toString, toString)).toEqual(native);
    expect(Object.getOwnPropertyDescriptor(win.Function.prototype, "toString")).toMatchObject({
      writable: true,
      enumerable: false,
      configurable: true,
    });
    // Everything else still prints its own source.
    expect(
      toString(function example(a: number) {
        return a;
      }),
    ).toContain("return a");
    expect(() => toString({})).toThrow(/requires that 'this' be a Function/);
  });

  it("makes methods the way browsers do: printed and measured as the original", () => {
    const { win, toString, run } = realm();
    const push = run("Array.prototype.push") as (...items: unknown[]) => number;
    const before = shape(push, toString);
    const mask = installNativeMask(win);
    const seen: unknown[] = [];
    const fake = mask.method<typeof push>(
      "push",
      function (this: unknown[], ...items: unknown[]) {
        seen.push(this, ...items);
        return push.apply(this, items);
      },
      push,
    );
    expect(shape(fake, toString)).toEqual(before);
    const list: unknown[] = [];
    expect(fake.call(list, 1, 2)).toBe(2);
    expect(seen).toEqual([list, 1, 2]);
    // Without an original: a built-in of that name and arity.
    const named = mask.method("query", () => 1, 1);
    expect(shape(named, toString)).toMatchObject({
      name: "query",
      length: 1,
      text: "function query() { [native code] }",
      prototype: false,
      constructible: false,
    });
  });

  it("replaces an accessor half and keeps the other half and the descriptor's flags", () => {
    const { win, toString, run } = realm();
    const proto = run("Map.prototype") as object;
    const native = Object.getOwnPropertyDescriptor(proto, "size")!;
    const before = shape(native.get, toString);
    const mask = installNativeMask(win);
    mask.accessor(proto, "size", {
      get: function (this: Map<unknown, unknown>) {
        return (native.get as () => number).call(this) + 100;
      },
    });
    const after = Object.getOwnPropertyDescriptor(proto, "size")!;
    expect(after.enumerable).toBe(native.enumerable);
    expect(after.configurable).toBe(native.configurable);
    expect(after.set).toBe(native.set);
    expect(shape(after.get, toString)).toEqual(before);
    expect(run("new Map([[1, 2]]).size")).toBe(101);
    // A setter where the browser has none is named and printed as a setter would be.
    const holder = {};
    Object.defineProperty(holder, "value", { get: () => 1, configurable: true, enumerable: true });
    mask.accessor(holder, "value", { set: () => undefined });
    expect(toString(Object.getOwnPropertyDescriptor(holder, "value")!.set)).toBe(
      "function set value() { [native code] }",
    );
  });

  it("masks rrweb's wrappers and Proxies, and chains to what was registered before", () => {
    const { win, toString, run } = realm();
    const insert = run("Array.prototype.splice") as () => void;
    const mask = installNativeMask(win);
    const proxy = new Proxy(insert, {
      apply: (target, self, args) => Reflect.apply(target, self, args),
    });
    expect(toString(proxy)).toBe("function () { [native code] }");
    mask.mask(proxy, insert);
    expect(toString(proxy)).toBe("function splice() { [native code] }");
    // A wrapper of a wrapper prints as the browser's function, not as the first wrapper's source.
    const first = mask.method("splice", () => undefined, insert);
    const second = function wrapped() {
      return 1;
    };
    mask.mask(second, first);
    expect(shape(second, toString)).toMatchObject({
      name: "splice",
      length: 2,
      text: "function splice() { [native code] }",
    });
    expect(mask.asNativeNamed(() => 1, "Notification", 1)).toHaveProperty("name", "Notification");
  });

  it("masks a wrapper in the realm rrweb installed it in, keeping that realm's own mask", () => {
    const top = realm();
    const child = realm();
    // The child frame's own agent masked a function of its own before the top recorded it.
    child.run(`
      const native = Function.prototype.toString;
      const own = function agentWrapper() {};
      const replaced = { toString() { return this === own ? "function own() { [native code] }" : native.call(this); } }.toString;
      Object.defineProperty(Function.prototype, "toString", { value: replaced, writable: true, configurable: true });
      globalThis.own = own;
    `);
    const childToString = child.win.Function.prototype.toString;
    const mask = installNativeMask(top.win);
    const original = child.run(
      "Object.getOwnPropertyDescriptor(Object.prototype, '__proto__').set",
    ) as object;
    const setter = Object.getOwnPropertyDescriptor(
      {
        set value(_value: unknown) {
          void _value;
        },
      },
      "value",
    )!.set!;
    mask.mask(setter, original, child.win);
    expect(child.toString(setter)).toBe(child.toString(original));
    expect(top.toString(setter)).toBe(child.toString(original));
    // The child realm's toString now looks like that realm's own function, and the child agent's
    // mask still answers for what it masked.
    const replacedToString = child.win.Function.prototype.toString;
    expect(replacedToString).not.toBe(childToString);
    expect(Object.getPrototypeOf(replacedToString)).toBe(child.win.Function.prototype);
    expect(shape(replacedToString, child.toString)).toEqual(shape(childToString, child.toString));
    expect(child.toString(child.run("own"))).toBe("function own() { [native code] }");
  });

  it("bridges child realms reached via iframe contentWindow and contentDocument, including reloads", () => {
    const top = realm();
    const blankChild = realm();
    const srcdocChild = realm();
    let currentChild = blankChild;
    const validFrames = new WeakSet<object>();
    const iframeProto = top.run("Object.create(Object.prototype)") as Record<string, unknown>;
    const nativeContentWindow = function getContentWindow(this: object) {
      if (!validFrames.has(this)) throw new top.win.TypeError("Illegal invocation");
      return currentChild.win;
    };
    const nativeContentDocument = function getContentDocument(this: object) {
      if (!validFrames.has(this)) throw new top.win.TypeError("Illegal invocation");
      return { defaultView: currentChild.win };
    };
    Object.defineProperty(iframeProto, "contentWindow", {
      get: nativeContentWindow,
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(iframeProto, "contentDocument", {
      get: nativeContentDocument,
      enumerable: true,
      configurable: true,
    });
    (top.win as unknown as Record<string, unknown>).HTMLIFrameElement = {
      prototype: iframeProto,
    };

    const mask = installNativeMask(top.win);
    const parentQuery = mask.method("query", () => Promise.resolve(null), 1);

    const frame = Object.create(iframeProto) as {
      contentWindow: Window & typeof globalThis;
      contentDocument: { defaultView: Window & typeof globalThis };
    };
    validFrames.add(frame);

    // Accessing contentWindow bridges the synchronous blank realm before returning it.
    const blankWin = frame.contentWindow;
    expect(blankWin.Function.prototype.toString.call(parentQuery)).toBe(
      "function query() { [native code] }",
    );
    expect(blankWin.Function.prototype.toString.call(top.win.Function.prototype.toString)).toBe(
      "function toString() { [native code] }",
    );

    // Invalid receiver still throws the realm's TypeError("Illegal invocation").
    const cwGet = Object.getOwnPropertyDescriptor(iframeProto, "contentWindow")!.get!;
    expect(() => cwGet.call(Object.create(iframeProto))).toThrow(top.win.TypeError);

    // Neither the main-realm getter nor the foreign-realm toString Proxy may fail cyclic
    // __proto__ detection (Object.setPrototypeOf(fn, fn) / Object.create(fn)).
    expect(() => Object.setPrototypeOf(cwGet, cwGet)).toThrow(/Cyclic __proto__/);
    const childToString = blankWin.Function.prototype.toString;
    expect(() => Object.setPrototypeOf(childToString, childToString)).toThrow(
      blankChild.win.TypeError,
    );
    expect(() => Object.setPrototypeOf(childToString, Object.create(childToString))).toThrow(
      blankChild.win.TypeError,
    );

    // Navigating the same iframe (e.g. srcdoc) replaces its inner realm; reading contentDocument
    // bridges the new inner realm as well.
    currentChild = srcdocChild;
    const doc = frame.contentDocument;
    expect(doc.defaultView.Function.prototype.toString.call(parentQuery)).toBe(
      "function query() { [native code] }",
    );
  });
});

describe("cycleCheckedProxy", () => {
  it("throws for a cyclic prototype, keeps every other trap, and lets the rest through", () => {
    const target = function builtIn(this: unknown, a: unknown) {
      return a;
    };
    const calls: unknown[] = [];
    const proxy = cycleCheckedProxy(
      target,
      {
        apply: (fn, thisArg, args) => {
          calls.push(args[0]);
          return Reflect.apply(fn, thisArg, args);
        },
      },
      RangeError,
    );
    expect(proxy(7)).toBe(7);
    expect(calls).toEqual([7]);
    expect(() => Object.setPrototypeOf(proxy, proxy)).toThrow(RangeError);
    expect(() => Object.setPrototypeOf(proxy, Object.create(proxy))).toThrow(
      "Cyclic __proto__ value",
    );
    const other = function () {};
    Object.setPrototypeOf(proxy, other);
    expect(Object.getPrototypeOf(target)).toBe(other);
    // Traps are looked up on the handler; one the page puts on Object.prototype never runs.
    Object.defineProperty(Object.prototype, "get", {
      configurable: true,
      writable: true,
      value: () => "page",
    });
    let name: unknown;
    try {
      name = proxy.name;
    } finally {
      delete (Object.prototype as { get?: unknown }).get;
    }
    expect(name).toBe("builtIn");
  });
});

describe("replaceAccessor and replaceMethod without a mask", () => {
  it("swap only the halves given, keeping the native descriptor's flags", () => {
    class Owner {
      get value() {
        return "native";
      }
      set value(_v: string) {}
    }
    const before = Object.getOwnPropertyDescriptor(Owner.prototype, "value")!;
    const get = function () {
      return "replaced";
    };
    replaceAccessor(Owner.prototype, "value", { get }, undefined);
    expect(Object.getOwnPropertyDescriptor(Owner.prototype, "value")).toEqual({ ...before, get });
    const impl = () => 1;
    expect(replaceMethod("impl", impl, () => 0, undefined)).toBe(impl);
  });
});
