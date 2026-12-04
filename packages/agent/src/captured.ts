/**
 * Built-ins the agent's replacements call while the page runs, taken when the bundle starts, before
 * any page script. Called through these, a page that later replaces Function.prototype.call or a
 * collection's methods neither sees the agent at work nor what passes through it.
 */
export const apply = Reflect.apply;

const weakMapProto = WeakMap.prototype;
const weakSetProto = WeakSet.prototype;
const setProto = Set.prototype;
const nativeWeakMapGet = weakMapProto.get;
const nativeWeakMapHas = weakMapProto.has;
const nativeWeakMapSet = weakMapProto.set;
const nativeWeakSetHas = weakSetProto.has;
const nativeWeakSetAdd = weakSetProto.add;
const nativeSetHas = setProto.has;
const nativeSetAdd = setProto.add;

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
