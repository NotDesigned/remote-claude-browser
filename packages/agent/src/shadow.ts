import { apply, weakMapHas, weakMapSet, weakSetAdd, weakSetHas } from "./captured";
import type { NativeMask } from "./native-mask";

/** Closed shadow roots are otherwise deliberately hidden by Element#shadowRoot. */
const closedRoots = new WeakMap<Element, ShadowRoot>();
const coercedRoots = new WeakSet<ShadowRoot>();

/**
 * Make closed roots reachable to rrweb without changing how open roots are returned.
 *
 * rrweb 2.1.1 deliberately reads Element#shadowRoot through an untainted native accessor, so a
 * page-world getter backed only by a WeakMap is not sufficient. Closed requests are created as
 * browser-reachable roots, while the page-visible shadowRoot and ShadowRoot#mode accessors retain
 * closed-root semantics. rrweb's clean accessor can then reach and serialize the underlying root.
 *
 * This must run before record() and before page scripts. `runImmediately` injection into an
 * ALREADY-LOADED page cannot retro-shim existing closed roots; session attach therefore has
 * degraded fidelity until the first navigation. There is intentionally no retrofit attempt.
 *
 * With `mask` (hardening), the three replacements look like the browser's own functions.
 */
export function installClosedShadowShim(mask?: NativeMask): void {
  const prototype = Element.prototype;
  const nativeAttachShadow = prototype.attachShadow;
  const shadowRootDescriptor = Object.getOwnPropertyDescriptor(prototype, "shadowRoot");
  const nativeShadowRootGetter = shadowRootDescriptor?.get;
  const modeDescriptor = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "mode");
  const nativeModeGetter = modeDescriptor?.get;

  if (
    typeof nativeAttachShadow !== "function" ||
    nativeShadowRootGetter === undefined ||
    nativeModeGetter === undefined
  )
    return;
  const getNativeShadowRoot = nativeShadowRootGetter;
  const getNativeMode = nativeModeGetter;
  const ElementCtor = Element;

  function attachShadow(this: Element, init: ShadowRootInit): ShadowRoot {
    if (
      !(this instanceof ElementCtor) ||
      arguments.length < 1 ||
      typeof init !== "object" ||
      init === null
    ) {
      // eslint-disable-next-line prefer-rest-params
      return apply(nativeAttachShadow, this, arguments) as ShadowRoot;
    }
    const modeValue = init.mode;
    const requestedClosed = modeValue === "closed";
    const root = apply(nativeAttachShadow, this, [
      requestedClosed ? { ...init, mode: "open" } : init,
    ]) as ShadowRoot;
    if (requestedClosed) {
      weakMapSet(closedRoots, this, root);
      weakSetAdd(coercedRoots, root);
    }
    return root;
  }

  function shadowRoot(this: Element): ShadowRoot | null {
    if (weakMapHas(closedRoots, this)) return null;
    return apply(getNativeShadowRoot, this, []) as ShadowRoot | null;
  }

  function mode(this: ShadowRoot): ShadowRootMode {
    return weakSetHas(coercedRoots, this)
      ? "closed"
      : (apply(getNativeMode, this, []) as ShadowRootMode);
  }

  if (mask !== undefined) {
    prototype.attachShadow = mask.method("attachShadow", attachShadow, nativeAttachShadow);
    mask.accessor(prototype, "shadowRoot", { get: shadowRoot });
    mask.accessor(ShadowRoot.prototype, "mode", { get: mode });
    return;
  }
  Object.defineProperty(prototype, "attachShadow", {
    configurable: true,
    writable: true,
    value: attachShadow,
  });
  Object.defineProperty(prototype, "shadowRoot", {
    ...shadowRootDescriptor,
    get: shadowRoot,
  });
  Object.defineProperty(ShadowRoot.prototype, "mode", {
    ...modeDescriptor,
    get: mode,
  });
}
