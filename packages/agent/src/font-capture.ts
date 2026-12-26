/**
 * Fonts a page adds from script exist only in that document's font set, not in its markup.
 *
 * rrweb starts watching for them with its first snapshot, after some scripts have run, and its
 * replayer adds them to the top document whichever frame they came from. So each document remembers
 * its own from the start, and its snapshots carry each as an ordinary stylesheet. One that the page
 * has taken out again, as a PDF reader does with those of each document, goes when the next arrives or
 * with the next snapshot.
 */

import type { eventWithTime } from "@mirror/protocol";
import { encodeBase64 } from "./base64";
import {
  apply,
  construct,
  mapDelete,
  mapForEach,
  mapHas,
  mapSet,
  NativeString,
  weakMapGet,
  weakMapSet,
} from "./captured";
import { mutationEvent } from "./mutation";
import { cycleCheckedProxy, replaceMethod, type NativeMask } from "./native-mask";

/** Lets several fonts arriving together cost the viewer one change. */
const LATE_FONT_DELAY_MS = 500;

const DESCRIPTORS: Record<string, string> = {
  style: "font-style",
  weight: "font-weight",
  stretch: "font-stretch",
  unicodeRange: "unicode-range",
  display: "font-display",
  featureSettings: "font-feature-settings",
  variationSettings: "font-variation-settings",
};

export interface CapturedFontSource {
  family: string;
  source: string | Uint8Array;
  descriptors?: Record<string, unknown> | undefined;
}

/** The stylesheet rule equivalent to a `new FontFace(family, source, descriptors)`. */
export function fontFaceRule(font: CapturedFontSource): string {
  const src =
    typeof font.source === "string"
      ? font.source
      : `url("data:font/woff2;base64,${encodeBase64(font.source)}")`;
  const family = font.family.replace(/^["']|["']$/g, "").replace(/["\\]/g, "\\$&");
  const lines = [`font-family: "${family}"`, `src: ${src}`];
  for (const [name, property] of Object.entries(DESCRIPTORS)) {
    const value = font.descriptors?.[name];
    if (typeof value === "string" && value !== "") lines.push(`${property}: ${value}`);
  }
  return `@font-face { ${lines.join("; ")}; }`;
}

const absoluteUrls = (source: string, base: string): string =>
  source.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, _quote: string, url: string) => {
    try {
      return `url("${new URL(url, base).href}")`;
    } catch {
      return whole;
    }
  });

// The FontFace and FontFaceSet.add replacements run inside the page's own calls: what they use is
// taken when the bundle starts, so a page that replaces it afterwards sees nothing of them. Writing
// the rule (regular expressions, URL, base64) waits for a snapshot, outside those calls.
const NativeUint8Array = Uint8Array;
const isView = ArrayBuffer.isView;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getterOf = (proto: object, key: PropertyKey) =>
  Object.getOwnPropertyDescriptor(proto, key)!.get!;
const typedArrayName = getterOf(typedArrayProto, Symbol.toStringTag);
const typedArraySet = (typedArrayProto as Uint8Array).set;
const bufferByteLength = getterOf(ArrayBuffer.prototype, "byteLength");
const viewParts = (proto: object) =>
  [
    getterOf(proto, "buffer"),
    getterOf(proto, "byteOffset"),
    getterOf(proto, "byteLength"),
  ] as const;
const typedArrayParts = viewParts(typedArrayProto);
const dataViewParts = viewParts(DataView.prototype);

/**
 * A copy of the font's bytes, made as the FontFace is: the page may transfer or reuse its buffer
 * afterwards. Only internal slots are read, never a getter, method or constructor the page could
 * have replaced since.
 */
function copyBytes(source: unknown): Uint8Array | null {
  try {
    let bytes: Uint8Array;
    if (isView(source)) {
      // Indexed, not destructured: array destructuring goes through the page's array iterator.
      const parts =
        apply(typedArrayName, source, []) === undefined ? dataViewParts : typedArrayParts;
      bytes = new NativeUint8Array(
        apply(parts[0], source, []) as ArrayBuffer,
        apply(parts[1], source, []) as number,
        apply(parts[2], source, []) as number,
      );
    } else {
      // Throws for anything but an ArrayBuffer.
      apply(bufferByteLength, source, []);
      bytes = new NativeUint8Array(source as ArrayBuffer);
    }
    const copy = new NativeUint8Array(apply(typedArrayParts[2], bytes, []) as number);
    apply(typedArraySet, copy, [bytes]);
    return copy;
  } catch {
    // Not binary (the browser made the source a string), or detached: no bytes to keep.
    return null;
  }
}

const DESCRIPTOR_NAMES = Object.keys(DESCRIPTORS);

/**
 * The descriptors the rule may use, read when the page adds the font, as before: a FontFace that is
 * never added has its descriptors read only by the browser, once, as stock Chrome does.
 */
function copyDescriptors(given: unknown): Record<string, unknown> | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  // No prototype: storing a name never reaches a setter the page put on Object.prototype.
  const copy = { __proto__: null } as unknown as Record<string, unknown>;
  for (let i = 0; i < DESCRIPTOR_NAMES.length; i++) {
    const name = DESCRIPTOR_NAMES[i]!;
    copy[name] = (given as Record<string, unknown>)[name];
  }
  return copy;
}

/** The recorder never sees these elements: `newId` gives it ids that are not its own. */
export interface FontCapture {
  /** A style element for each font the document has now, for its snapshot. */
  styles(newId: () => number): SerializedNode[];
  /** The change since either was last asked, in the head with that id; null for none. */
  change(head: number, newId: () => number): eventWithTime | null;
  /** Called after a snapshot when a font has arrived, once for each burst. */
  onLateFont?: () => void;
}

export interface FontCaptureOptions {
  setTimer?(callback: () => void, ms: number): unknown;
  /**
   * Hardening: the replacements look native, and the font set is hooked where Chrome keeps it (it
   * has no global FontFaceSet; without this, fonts reach the replay only through rrweb's own
   * collectFonts, which replaces window.FontFace with a plain function).
   */
  mask?: NativeMask;
}

/** A font as its FontFace was made. */
interface PendingFont extends CapturedFontSource {
  /** The document's URL then, which a string source's relative URLs resolve against. */
  base: string;
  /** The set the page added it to, and its style element once the replay has been given it. */
  set?: FontFaceSet;
  style?: SerializedNode;
}

/** Must run before the page's own scripts. */
export function installFontCapture(target: Window, options: FontCaptureOptions = {}): FontCapture {
  const win = target as Window & typeof globalThis;
  const sources = new WeakMap<object, PendingFont>();
  const added = new Map<object, PendingFont>();
  /** The style elements the replay has, of fonts the page has no more. */
  let gone: number[] = [];
  let lateTimer: unknown = null;
  let snapshotTaken = false;
  const nativeSetTimeout = win.setTimeout;
  const schedule =
    options.setTimer ??
    ((callback: () => void, ms: number) => apply(nativeSetTimeout, win, [callback, ms]));

  const mask = options.mask;
  if (typeof win.FontFace === "function") {
    const original = win.FontFace;
    const handler: ProxyHandler<typeof FontFace> = {
      construct(constructor, args: unknown[], newTarget) {
        const face = construct(constructor, args, newTarget) as object;
        const given = args[1];
        const source = typeof given === "string" ? given : copyBytes(given);
        if (source !== null)
          weakMapSet(sources, face, {
            family: NativeString(args[0]),
            source,
            descriptors: args[2] as Record<string, unknown> | undefined,
            base: target.location.href,
          });
        return face;
      },
    };
    if (mask === undefined) {
      win.FontFace = new Proxy(original, handler);
    } else {
      // Hardening: a Proxy that passes the cyclic __proto__ test, and that its prototype names as
      // its constructor, as the browser's FontFace.prototype.constructor names FontFace.
      const proxy = cycleCheckedProxy(original, handler, win.TypeError);
      win.FontFace = proxy;
      const constructor = Object.getOwnPropertyDescriptor(original.prototype, "constructor");
      if (constructor?.value === original)
        Object.defineProperty(original.prototype, "constructor", { ...constructor, value: proxy });
      mask.mask(proxy, original);
    }
  }

  const prototype =
    (win as unknown as { FontFaceSet?: { prototype: FontFaceSet } }).FontFaceSet?.prototype ??
    (mask !== undefined && win.document?.fonts
      ? (Object.getPrototypeOf(win.document.fonts) as FontFaceSet)
      : undefined);
  const has = prototype?.has;
  if (prototype) {
    const add = prototype.add;
    const replacement = function (this: FontFaceSet, face: FontFace) {
      const result = apply(add, this, [face]) as FontFaceSet;
      const font = weakMapGet(sources, face);
      if (font !== undefined && !mapHas(added, face)) {
        font.descriptors = copyDescriptors(font.descriptors);
        font.set = this;
        mapSet(added, face, font);
        if (snapshotTaken && capture.onLateFont && lateTimer === null)
          lateTimer = schedule(() => {
            lateTimer = null;
            capture.onLateFont?.();
          }, LATE_FONT_DELAY_MS);
      }
      return result;
    };
    prototype.add = replaceMethod("add", replacement, add, mask);
  }

  const forgetGone = () =>
    mapForEach(added, (font, face) => {
      if (apply(has!, font.set, [face])) return;
      mapDelete(added, face);
      if (font.style !== undefined) gone[gone.length] = font.style.id!;
      delete font.style;
    });
  /** Of each font, or only of those the replay has not been given. */
  const stylesOf = (newId: () => number, late: boolean): SerializedNode[] => {
    const styles: SerializedNode[] = [];
    mapForEach(added, (font) => {
      if (late && font.style !== undefined) return;
      const { source, base } = font;
      font.style ??= styleNode(
        newId(),
        fontFaceRule(
          typeof source === "string" ? { ...font, source: absoluteUrls(source, base) } : font,
        ),
      );
      styles[styles.length] = font.style;
    });
    gone = [];
    return styles;
  };
  const capture: FontCapture = {
    styles(newId) {
      snapshotTaken = true;
      forgetGone();
      return stylesOf(newId, false);
    },
    change(head, newId) {
      if (head < 0) return null;
      forgetGone();
      const removes = gone.map((id) => ({ parentId: head, id }));
      const adds = stylesOf(newId, true).map((node) => ({ parentId: head, nextId: null, node }));
      return adds.length + removes.length === 0 ? null : mutationEvent({ adds, removes });
    },
  };
  return capture;
}

interface SerializedNode {
  type?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNode[];
  id?: number;
}

const ELEMENT_NODE = 2;

/** Puts them in the head of a serialized document. */
export function addFontsToSnapshot(root: unknown, styles: readonly SerializedNode[]): void {
  const html = (root as SerializedNode).childNodes?.find(
    (node) => node.type === ELEMENT_NODE && node.tagName === "html",
  );
  const head = html?.childNodes?.find(
    (node) => node.type === ELEMENT_NODE && node.tagName === "head",
  );
  head?.childNodes?.push(...styles);
}

const styleNode = (id: number, css: string): SerializedNode => ({
  type: ELEMENT_NODE,
  tagName: "style",
  attributes: { _cssText: css },
  childNodes: [],
  id,
});
