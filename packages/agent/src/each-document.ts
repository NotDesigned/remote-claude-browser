/**
 * A window can outlive the document its scripts were started in, and nothing starts them again:
 *  - One that a page opened, with window.open or a link with rel=opener, begins blank with that
 *    page's origin. The address it was opened for replaces the document. If it has the same origin,
 *    the window with its globals, timers and own listeners stays (HTML: "initial about:blank").
 *  - document.open keeps the document and the window, and takes every listener off both.
 * What listens on the document or the window, or describes the document, is therefore started by a
 * callback here, which runs for the document of now and again for each that comes.
 *
 * Used in the page's own world and in the gateway's private one (isolated-rtc.ts), neither of which
 * can tell the other once its listeners are gone. What is called here is taken at the start, before
 * any page script.
 */
export type EachDocument = (
  /** `reopened`: the same document again, which has lost its listeners, as has the window. */
  start: (document: Document, reopened: boolean) => void,
) => void;

const apply = Reflect.apply;

/** `probe`: an event name that nobody else knows, to find out whether the listeners are there. */
export function followDocument(target: Window & typeof globalThis, probe: string): EachDocument {
  const { addEventListener, dispatchEvent } = target.EventTarget.prototype;
  const { observe } = target.MutationObserver.prototype;
  const NativeEvent = target.Event;
  const starts: Parameters<EachDocument>[0][] = [];
  let followed = target.document;
  let heard = false;
  const onProbe = () => {
    heard = true;
  };
  const look = () => {
    const { document } = target;
    const reopened = document === followed;
    if (reopened) {
      heard = false;
      apply(dispatchEvent, document, [new NativeEvent(probe)]);
      if (heard) return;
    }
    followed = document;
    listen();
    for (let index = 0; index < starts.length; index++) starts[index]!(document, reopened);
  };
  // document.open leaves the observers of the document, and takes its children away.
  const observer = new target.MutationObserver(look);
  function listen() {
    apply(addEventListener, followed, [probe, onProbe]);
    // The next document is parsed; its pictures may be long in coming, or never come. Of all it says
    // on the way there, a window that was blank hears this alone, and only if it does not capture.
    apply(addEventListener, target, ["DOMContentLoaded", look]);
    // Unless the page keeps that to itself.
    apply(addEventListener, target, ["load", look]);
    // No prototype: the browser looks up what is missing here on one the page may have changed.
    apply(observe, observer, [followed, { __proto__: null, childList: true }]);
  }
  listen();
  return (start) => {
    starts[starts.length] = start;
    start(followed, false);
  };
}
