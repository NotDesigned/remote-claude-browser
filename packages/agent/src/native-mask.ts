/**
 * One mask for every function the agent (and rrweb) puts in place of a browser built-in.
 *
 * A page can tell a replacement from the browser's own function by how it prints, by its name and
 * length, by whether it has a `prototype` or can be constructed, and by how its property is
 * described. This makes each replacement match the function it replaces on all of those, in its own
 * realm: `Function.prototype.toString` is replaced once, by a function that is itself masked, and
 * reads the text from a WeakMap holding what the browser printed for the original.
 *
 * What it cannot hide is tracked in the stealth baseline (packages/gateway/src/browser): stack
 * frames and the wrapper's realm.
 */

type AnyFunction = (...args: never[]) => unknown;

export interface NativeMask {
  /** `fake` prints as `original` does and has its name and length. Returns `fake`. */
  asNative<T extends object>(fake: T, original: object): T;
  /** `fake` prints as a built-in called `name`, with that name and length. Returns `fake`. */
  asNativeNamed<T extends object>(fake: T, name: string, length: number): T;
  /**
   * A method that calls `impl` with the same `this` and arguments, made the way browsers make
   * methods: no `prototype`, not constructible, printed and measured as `original` (or as a
   * built-in called `name` with `length` arguments when there is no original).
   */
  method<T extends AnyFunction>(
    name: string,
    impl: (this: never, ...args: never[]) => unknown,
    original?: object | number,
  ): T;
  /**
   * Replaces the getter and/or setter of `proto[key]` with ones calling `get`/`set`, keeping the
   * native descriptor's flags and whichever half is not replaced.
   */
  accessor(
    proto: object,
    key: string,
    parts: { get?: (this: never) => unknown; set?: (this: never, value: never) => void },
  ): void;
  /**
   * rrweb's hook: `wrapper` stands in for `original`. `target` is the realm rrweb installed it in
   * when that is another one (a same-origin frame it records from above): that realm's own
   * toString must print it as native too, so it gets a mask of its own.
   */
  mask(wrapper: object, original: object, target?: Window): void;
}

const masks = new WeakMap<object, NativeMask>();
const texts = new WeakMap<object, string>();
const apply = Reflect.apply;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const reflectSetPrototypeOf = Reflect.setPrototypeOf;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const textOf = (value: object): string | undefined => apply(weakGet, texts, [value]);
const remember = (value: object, text: string): void => {
  apply(weakSet, texts, [value, text]);
};

/**
 * A Proxy of a built-in that does not give itself away as one. A bare Proxy lets
 * Object.setPrototypeOf(fn, fn) or Object.setPrototypeOf(fn, Object.create(fn)) through, where V8
 * throws for the function itself: this throws the same, as `realmTypeError` (the TypeError of the
 * realm the Proxy lives in). The handler has no prototype: the engine looks up every trap on it, and
 * on a plain object a trap the page put on Object.prototype (`get`, `apply`...) would run.
 *
 * Known limits: the cycle check calls getPrototypeOf on the new chain, so a page's own Proxy in it
 * sees that (V8 stops at a Proxy instead); and on a target that is not extensible the trap returns
 * false, which V8 reports as a trap returning falsish rather than as not extensible.
 */
export function cycleCheckedProxy<T extends object>(
  target: T,
  handler: ProxyHandler<T>,
  realmTypeError: ErrorConstructor,
): T {
  const proxy: T = new Proxy(target, {
    __proto__: null,
    ...handler,
    setPrototypeOf(object: T, nextProto: object | null): boolean {
      for (let cursor = nextProto; cursor !== null; cursor = getPrototypeOf(cursor)) {
        if (cursor === proxy || cursor === object) {
          throw new realmTypeError("Cyclic __proto__ value");
        }
      }
      return reflectSetPrototypeOf(object, nextProto);
    },
  } as ProxyHandler<T>);
  return proxy;
}

function makeForeignProxy<T extends AnyFunction>(
  target: T,
  onApply: (fn: T, thisArg: unknown, args: unknown[]) => unknown,
  realmTypeError: ErrorConstructor,
): T {
  return cycleCheckedProxy(
    target,
    { apply: (fn, thisArg: unknown, args: unknown[]) => onApply(fn, thisArg, args) },
    realmTypeError,
  );
}

/**
 * `impl` as the replacement for the method `original`: made the way the browser makes its own
 * through the mask (hardening), `impl` itself without one. The caller puts it in place.
 */
export function replaceMethod<T extends object>(
  name: string,
  impl: T,
  original: object,
  mask: NativeMask | undefined,
): T {
  if (mask === undefined) return impl;
  return mask.method(
    name,
    impl as unknown as (this: never, ...args: never[]) => unknown,
    original,
  ) as unknown as T;
}

/**
 * Replaces the getter and/or setter of `proto[key]`: through the mask (hardening), or without one
 * as the agent always has, as the native descriptor with `parts` in place of those halves.
 */
export function replaceAccessor(
  proto: object,
  key: string,
  parts: { get?: (this: never) => unknown; set?: (this: never, value: never) => void },
  mask: NativeMask | undefined,
): void {
  if (mask !== undefined) {
    mask.accessor(proto, key, parts);
    return;
  }
  defineProperty(proto, key, { ...getOwnPropertyDescriptor(proto, key), ...parts });
}

const CHILD_FRAME_ACCESSORS = [
  ["HTMLIFrameElement", "contentWindow"],
  ["HTMLIFrameElement", "contentDocument"],
  ["HTMLFrameElement", "contentWindow"],
  ["HTMLFrameElement", "contentDocument"],
  ["HTMLObjectElement", "contentWindow"],
  ["HTMLObjectElement", "contentDocument"],
] as const;

function bridgeChildWindow(child: unknown): void {
  if (child === null || child === undefined) return;
  try {
    const target = child as Window & typeof globalThis;
    // Accessing .Function on a cross-origin WindowProxy throws SecurityError.
    if (target.Function?.prototype !== undefined) installNativeMask(target);
  } catch {
    // Cross-origin or detached child frame: leave untouched.
  }
}

/** Idempotent per inner realm. Must run before any page script. */
export function installNativeMask(win: Window): NativeMask {
  const realm = win as Window & typeof globalThis;
  const FunctionPrototype = realm.Function.prototype;
  const existing = apply(weakGet, masks, [FunctionPrototype]) as NativeMask | undefined;
  if (existing !== undefined) return existing;
  const nativeToString = FunctionPrototype.toString;
  /** What the browser prints for `original`, or what was registered for it. */
  const printed = (original: object): string =>
    textOf(original) ?? (apply(nativeToString, original, []) as string);
  const setNameAndLength = (fake: object, name: unknown, length: unknown): void => {
    // A native function's own `length` and `name` are non-writable, non-enumerable, configurable.
    try {
      defineProperty(fake, "length", { value: length, configurable: true });
      defineProperty(fake, "name", { value: name, configurable: true });
    } catch {
      // A frozen function keeps what it has.
    }
  };

  const mask: NativeMask = {
    asNative(fake, original) {
      const text = printed(original);
      const source = original as { name?: unknown; length?: unknown };
      if (
        (fake as { name?: unknown }).name !== source.name ||
        (fake as { length?: unknown }).length !== source.length
      )
        setNameAndLength(fake, source.name, source.length);
      remember(fake, text);
      return fake;
    },
    asNativeNamed(fake, name, length) {
      setNameAndLength(fake, name, length);
      remember(fake, `function ${name}() { [native code] }`);
      return fake;
    },
    method<T extends AnyFunction>(
      name: string,
      impl: (this: never, ...args: never[]) => unknown,
      original?: object | number,
    ): T {
      const holder = {
        [name](this: unknown, ...args: unknown[]): unknown {
          return apply(impl as AnyFunction, this, args);
        },
      };
      const fake = holder[name] as unknown as T;
      if (typeof original === "object" || typeof original === "function")
        return mask.asNative(fake, original);
      return mask.asNativeNamed(fake, name, original ?? 0);
    },
    accessor(proto, key, parts) {
      const native = getOwnPropertyDescriptor(proto, key);
      const get = parts.get;
      const set = parts.set;
      const holder = {
        get [key](): unknown {
          return apply(get as AnyFunction, this, []);
        },
        set [key](value: unknown) {
          apply(set as AnyFunction, this, [value]);
        },
      };
      const made = getOwnPropertyDescriptor(holder, key)!;
      const named = (fake: object, original: unknown, prefix: string): object =>
        typeof original === "function"
          ? mask.asNative(fake, original)
          : mask.asNativeNamed(fake, `${prefix} ${key}`, prefix === "get" ? 0 : 1);
      defineProperty(proto, key, {
        get:
          get === undefined ? native?.get : (named(made.get!, native?.get, "get") as () => unknown),
        set:
          set === undefined
            ? native?.set
            : (named(made.set!, native?.set, "set") as (value: unknown) => void),
        enumerable: native?.enumerable ?? true,
        configurable: native?.configurable ?? true,
      });
    },
    mask(wrapper, original, target) {
      mask.asNative(wrapper, original);
      if (target === undefined || target === win) return;
      let other: NativeMask | undefined;
      try {
        other = installNativeMask(target);
      } catch {
        // A realm this one cannot reach has nothing of ours in it.
      }
      other?.asNative(wrapper, original);
    },
  };

  const lookup = function (this: unknown): string {
    if ((typeof this === "function" || typeof this === "object") && this !== null) {
      const text = textOf(this);
      if (text !== undefined) return text;
    }
    return apply(nativeToString, this, []) as string;
  };
  // Another realm's (a same-origin frame's) toString is a Proxy of the one it has: a function made
  // here would carry this realm's Function.prototype, and the Proxy keeps that realm's own name,
  // length and prototype. What it wraps may be that frame's agent's mask, which still answers.
  const foreign = realm.Function !== Function;
  const toString = foreign
    ? makeForeignProxy(
        nativeToString as AnyFunction,
        (_target, thisArg: unknown) => apply(lookup, thisArg, []) as string,
        realm.TypeError,
      )
    : mask.method<() => string>("toString", lookup as (this: never) => unknown, nativeToString);
  if (foreign) remember(toString, printed(nativeToString));
  const descriptor = getOwnPropertyDescriptor(FunctionPrototype, "toString");
  defineProperty(FunctionPrototype, "toString", {
    value: toString,
    writable: descriptor?.writable ?? true,
    enumerable: descriptor?.enumerable ?? false,
    configurable: descriptor?.configurable ?? true,
  });
  apply(weakSet, masks, [FunctionPrototype, mask]);

  // Synchronous same-origin child realms (fresh about:blank iframes, srcdoc frames) are reached via
  // contentWindow / contentDocument before any new-document script can run in them. In the main
  // realm use a normal masked getter (never a Proxy, which cyclic-__proto__ detectors flag); in
  // foreign realms use a cycle-checking Proxy so the getter keeps that realm's Function.prototype.
  const globals = realm as unknown as Record<string, { prototype?: object } | undefined>;
  for (const [ctorName, prop] of CHILD_FRAME_ACCESSORS) {
    const proto = globals[ctorName]?.prototype;
    if (!proto) continue;
    const propDesc = getOwnPropertyDescriptor(proto, prop);
    const nativeGet = propDesc?.get;
    if (typeof nativeGet !== "function") continue;
    const isDocument = prop === "contentDocument";
    const readChild = (value: unknown): unknown => {
      if (isDocument) {
        if (value !== null && value !== undefined) {
          try {
            bridgeChildWindow((value as Document).defaultView);
          } catch {
            // Ignore detached or cross-origin documents.
          }
        }
      } else {
        bridgeChildWindow(value);
      }
      return value;
    };
    try {
      if (foreign) {
        const wrappedGet = makeForeignProxy(
          nativeGet as AnyFunction,
          (target, thisArg: unknown, args: unknown[]) => readChild(apply(target, thisArg, args)),
          realm.TypeError,
        );
        remember(wrappedGet, printed(nativeGet));
        defineProperty(proto, prop, {
          ...propDesc,
          get: wrappedGet,
        });
      } else {
        mask.accessor(proto, prop, {
          get: function (this: unknown): unknown {
            return readChild(apply(nativeGet, this, []));
          } as unknown as (this: never) => unknown,
        });
      }
    } catch {
      // Ignore non-configurable frame accessors in synthetic test realms.
    }
  }

  return mask;
}
