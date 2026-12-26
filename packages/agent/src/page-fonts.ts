/**
 * The fonts of every document that a window records. A frame of the page's own site is recorded by the
 * window above it, but which fonts its scripts have added only the agent in the frame knows
 * (font-capture.ts). It hands that up with an event on the document of the window that records, under a
 * name nobody else knows.
 */
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import { apply, weakMapGet, weakMapSet } from "./captured";
import { SERIALIZED_DOCUMENT_NODE } from "./document-context";
import type { EachDocument } from "./each-document";
import { addFontsToSnapshot, type FontCapture } from "./font-capture";
import { isCrossOriginChild } from "./stitch";

/** Far from the recorder's own ids, which count up from 1. */
const FIRST_STYLE_ID = 1_000_000_000;

interface HandedUp {
  window: Window;
  fonts: FontCapture;
}

/** The window whose agent records the document of `window`. */
function recorderOf(window: Window): Window {
  while (window.parent !== window && !isCrossOriginChild(window)) window = window.parent;
  return window;
}

/** What it returns puts into a snapshot, or a frame's document, the fonts scripts have added there. */
export function followPageFonts(options: {
  window: Window & typeof globalThis;
  eachDocument: EachDocument;
  /** Of the event that hands them up. */
  eventName: string;
  fonts: FontCapture;
  nodeOf(id: number): Node | null;
  idOf(node: Node): number;
  tell(event: eventWithTime): void;
}): (event: eventWithTime) => void {
  const { window, eventName, nodeOf, idOf, tell } = options;
  const { addEventListener, dispatchEvent } = window.EventTarget.prototype;
  const { CustomEvent } = window;
  const known = new WeakMap<Window, FontCapture>();
  let lastId = FIRST_STYLE_ID;
  const newId = () => ++lastId;

  const follow = ({ window, fonts }: HandedUp) => {
    weakMapSet(known, window, fonts);
    fonts.onLateFont = () => {
      const change = fonts.change(idOf(window.document.head), newId);
      if (change !== null) tell(change);
    };
  };
  const own: HandedUp = { window, fonts: options.fonts };
  const recorder = recorderOf(window);
  if (recorder === window) {
    follow(own);
    options.eachDocument((document) =>
      apply(addEventListener, document, [
        eventName,
        (event: CustomEvent<HandedUp>) => follow(event.detail),
      ]),
    );
  } else {
    const init = { __proto__: null, detail: own } as CustomEventInit<HandedUp>;
    apply(dispatchEvent, recorder.document, [new CustomEvent(eventName, init)]);
  }

  const give = (view: Window, document: unknown) => {
    const fonts = weakMapGet(known, view);
    if (fonts !== undefined) addFontsToSnapshot(document, fonts.styles(newId));
  };
  return ({ type, data }) => {
    if (type === EventType.FullSnapshot) give(window, data.node);
    else if (
      type === EventType.IncrementalSnapshot &&
      data.source === IncrementalSource.Mutation &&
      data.isAttachIframe === true
    )
      for (let index = 0; index < data.adds.length; index++) {
        const { node } = data.adds[index]!;
        // One of another site has its own fonts in it, and is no document of this window's.
        const document = node.type === SERIALIZED_DOCUMENT_NODE ? nodeOf(node.id) : null;
        const view = (document as Document | null)?.defaultView;
        if (view) give(view, node);
      }
  };
}
