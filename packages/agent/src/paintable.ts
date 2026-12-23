/**
 * Calls `begin` once a document that is still being parsed could first be painted: all of it is
 * there, and no stylesheet of its markup is still on its way. By itself rrweb begins only at `load`,
 * which also waits for every picture and every frame: one slow picture kept a page out of the viewer
 * that had long been in use.
 *
 * What it calls is taken when the bundle starts, before any page script.
 */
import { apply, weakSetAdd, weakSetHas } from "./captured";

const SHEETS = 'link[rel~="stylesheet" i][href]';

export function whenPaintable(target: Window, begin: () => void): void {
  const { document } = target;
  const select = document.querySelectorAll;
  const { matchMedia, removeEventListener } = target;
  /** Links that have loaded or failed: one that failed has no sheet either, and holds up nothing. */
  const settled = new WeakSet<object>();

  const awaited = (link: HTMLLinkElement) =>
    link.sheet === null &&
    !link.disabled &&
    !weakSetHas(settled, link) &&
    (link.media === "" || apply(matchMedia, target, [link.media]).matches);
  const stop = () => {
    apply(removeEventListener, document, ["readystatechange", look]);
    apply(removeEventListener, document, ["load", onSettled, true]);
    apply(removeEventListener, document, ["error", onSettled, true]);
    apply(removeEventListener, target, ["load", look]);
  };
  function look(): void {
    if (document.readyState === "loading") return;
    if (document.readyState !== "complete")
      for (const link of apply(select, document, [SHEETS]) as NodeListOf<HTMLLinkElement>)
        if (awaited(link)) return;
    stop();
    begin();
  }
  function onSettled(event: Event): void {
    if (event.target !== null) weakSetAdd(settled, event.target);
    look();
  }
  document.addEventListener("readystatechange", look);
  // Neither bubbles; on the way down both pass here.
  document.addEventListener("load", onSettled, true);
  document.addEventListener("error", onSettled, true);
  target.addEventListener("load", look);
}
