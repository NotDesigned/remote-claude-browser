/**
 * Calls `begin` once the document that a window shows could first be painted: all of it is there, and
 * no stylesheet is still on its way. By itself rrweb begins only at `load`, which also waits for every
 * picture and every frame: one slow picture kept a page out of the viewer that had long been in use.
 * What comes after all is sent when it is there, like what the page changes: a stylesheet
 * (patches/@rrweb__record@2.1.1.patch), or what stands behind a script that is slow to answer.
 *
 * What it calls and reads through is taken when the bundle starts, before any page script.
 */
import { apply, weakSetAdd, weakSetHas } from "./captured";

/**
 * How long a document may take to be parsed, and a parsed one may lack a stylesheet: the browser
 * itself paints what there is of the one, and the other without a sheet that a script put in. A script
 * or a sheet that never answers would keep the page out for good.
 */
const PATIENCE_MS = 3_000;
const { includes } = String.prototype;

export function createPaintableWait(
  target: Window & typeof globalThis,
): (begin: () => void) => void {
  const { matchMedia, removeEventListener, setTimeout, clearTimeout } = target;
  const select = target.document.querySelectorAll;
  const reader = <T extends object, K extends keyof T & string>(of: { prototype: T }, name: K) => {
    const { get } = Object.getOwnPropertyDescriptor(of.prototype, name)!;
    return (object: T) => apply(get!, object, []) as T[K];
  };
  const stateOf = reader(target.Document, "readyState");
  const bodyOf = reader(target.Document, "body");
  const targetOf = reader(target.Event, "target");
  const lengthOf = reader(target.NodeList, "length");
  const matches = reader(target.MediaQueryList, "matches");
  const textOf = reader(target.Node, "textContent");
  const styleSheetOf = reader(target.HTMLStyleElement, "sheet");
  const linkSheetOf = reader(target.HTMLLinkElement, "sheet");
  const disabledOf = reader(target.HTMLLinkElement, "disabled");
  const mediaOf = reader(target.HTMLLinkElement, "media");

  return (begin) => wait(target.document, begin);

  function wait(document: Document, begin: () => void): void {
    /** What has loaded or failed: a link that failed has no sheet either, and holds up nothing. */
    const settled = new WeakSet<object>();
    let patience: unknown;
    /** Whether a document that is still being parsed has had its time. */
    let late = false;

    const some = <T extends Element>(selector: string, awaited: (element: T) => boolean) => {
      const found = apply(select, document, [selector]) as NodeListOf<T>;
      for (let index = 0; index < lengthOf(found); index += 1)
        if (!weakSetHas(settled, found[index]!) && awaited(found[index]!)) return true;
      return false;
    };
    const awaitsSheet = () =>
      some<HTMLLinkElement>('link[rel~="stylesheet" i][href]', (link) => {
        if (linkSheetOf(link) !== null || disabledOf(link)) return false;
        const media = mediaOf(link);
        return media === "" || matches(apply(matchMedia, target, [media]) as MediaQueryList);
      }) ||
      // One that imports another has its sheet, without that, from the start.
      some<HTMLStyleElement>(
        "style",
        (style) => styleSheetOf(style) !== null && apply(includes, textOf(style)!, ["@import"]),
      );

    const start = () => {
      apply(clearTimeout, target, [patience]);
      apply(removeEventListener, document, ["readystatechange", onState]);
      apply(removeEventListener, document, ["load", onSettled, true]);
      apply(removeEventListener, document, ["error", onSettled, true]);
      apply(removeEventListener, target, ["load", look]);
      begin();
    };
    function look(): void {
      const state = stateOf(document);
      // Without a body the browser has nothing to paint either.
      const there = state === "loading" ? late && bodyOf(document) !== null : true;
      if (state === "complete" || (there && !awaitsSheet())) start();
      else patience ??= apply(setTimeout, target, [onPatienceEnd, PATIENCE_MS]);
    }
    function onPatienceEnd(): void {
      if (stateOf(document) !== "loading") return start();
      late = true;
      patience = undefined;
      look();
    }
    function onState(): void {
      // The stylesheets of a parsed document have a time of their own.
      apply(clearTimeout, target, [patience]);
      patience = undefined;
      look();
    }
    function onSettled(event: Event): void {
      const element = targetOf(event);
      if (element !== null) weakSetAdd(settled, element);
      look();
    }
    document.addEventListener("readystatechange", onState);
    // Neither bubbles; on the way down both pass here.
    document.addEventListener("load", onSettled, true);
    document.addEventListener("error", onSettled, true);
    target.addEventListener("load", look);
    look();
  }
}
