/**
 * Built-ins the agent's replacements call while the page runs, taken when the bundle starts, before
 * any page script. Called through these, a page that later replaces Function.prototype.call or a
 * collection's methods neither sees the agent at work nor what passes through it.
 */
export const apply = Reflect.apply;
export const construct = Reflect.construct;
export const isArray = Array.isArray;
export const NativeString = String;

/**
 * Reads through what the browser has at `name` when the agent starts: a page that wraps it later does
 * not see the agent ask.
 */
export const native = <From, T, Args extends unknown[] = []>(
  owner: object | undefined,
  name: string,
) => {
  const found = owner && Object.getOwnPropertyDescriptor(owner, name);
  const read = (found?.get ?? found?.value) as (...args: Args) => T;
  return (of: From, ...args: Args): T => apply(read, of, args);
};

const mapProto = Map.prototype;
const weakMapProto = WeakMap.prototype;
const weakSetProto = WeakSet.prototype;
const setProto = Set.prototype;
const nativeMapGet = mapProto.get;
const nativeMapHas = mapProto.has;
const nativeMapSet = mapProto.set;
const nativeMapDelete = mapProto.delete;
const nativeMapForEach = mapProto.forEach;
const nativeWeakMapGet = weakMapProto.get;
const nativeWeakMapHas = weakMapProto.has;
const nativeWeakMapSet = weakMapProto.set;
const nativeWeakSetHas = weakSetProto.has;
const nativeWeakSetAdd = weakSetProto.add;
const nativeSetHas = setProto.has;
const nativeSetAdd = setProto.add;
const nativeSetDelete = setProto.delete;
const nativeSetForEach = setProto.forEach;

export const mapGet = <K, V>(map: Map<K, V>, key: K): V | undefined =>
  apply(nativeMapGet, map, [key]) as V | undefined;
export const mapHas = <K>(map: Map<K, unknown>, key: K): boolean =>
  apply(nativeMapHas, map, [key]) as boolean;
export const mapSet = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  apply(nativeMapSet, map, [key, value]);
};
export const mapDelete = <K>(map: Map<K, unknown>, key: K): void => {
  apply(nativeMapDelete, map, [key]);
};
/** Iterating without the page's iterator methods (Map.prototype[Symbol.iterator] and its next). */
export const mapForEach = <K, V>(map: Map<K, V>, callback: (value: V, key: K) => void): void => {
  apply(nativeMapForEach, map, [callback]);
};
export const weakMapGet = <K extends object, V>(map: WeakMap<K, V>, key: unknown): V | undefined =>
  apply(nativeWeakMapGet, map, [key]) as V | undefined;
export const weakMapHas = (map: WeakMap<object, unknown>, key: unknown): boolean =>
  apply(nativeWeakMapHas, map, [key]) as boolean;
export const weakMapSet = <K extends object, V>(map: WeakMap<K, V>, key: K, value: V): void => {
  apply(nativeWeakMapSet, map, [key, value]);
};
export const weakSetHas = (set: WeakSet<object>, value: unknown): boolean =>
  apply(nativeWeakSetHas, set, [value]) as boolean;
export const weakSetAdd = <T extends object>(set: WeakSet<T>, value: T): void => {
  apply(nativeWeakSetAdd, set, [value]);
};
export const setHas = (set: Set<unknown>, value: unknown): boolean =>
  apply(nativeSetHas, set, [value]) as boolean;
export const setAdd = <T>(set: Set<T>, value: T): void => {
  apply(nativeSetAdd, set, [value]);
};
export const setDelete = (set: Set<unknown>, value: unknown): void => {
  apply(nativeSetDelete, set, [value]);
};
export const setForEach = <T>(set: Set<T>, callback: (value: T) => void): void => {
  apply(nativeSetForEach, set, [callback]);
};
