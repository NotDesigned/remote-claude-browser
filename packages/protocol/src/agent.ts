/**
 * Agent <-> gateway channel types.
 *
 * Page -> gateway: the agent calls a CDP binding with an `M2|` chunk (see chunk.ts). Production
 * embeds a randomized binding name; `BINDING_NAME` remains the standalone bundle/test default.
 *
 * Gateway -> page: bindings are one-way. Production captures an isolated-world relay as a CDP
 * RemoteObject and invokes it with `Runtime.callFunctionOn`; randomized private events reach the
 * MAIN-world handler without a page global. The standalone bundle retains the legacy
 * `window.__mirror_cmd` default. Responses return through the binding as `cmdres` messages.
 *
 * docId — the per-document epoch: a random uint32 generated at agent startup (i.e. once per
 * document). Every event carries it. The gateway keys ordering on `(targetId, docId)`. A `hello`
 * with a new docId on the same target means a navigation happened: close the old epoch and expect
 * a FullSnapshot to open the new one. Any `rrweb` msg with a stale docId arriving after a newer
 * `hello` MUST be dropped. This kills "events straddle a navigation" bugs by construction.
 *
 * Attach sequence (order matters): on `Target.attachedToTarget` ->
 *   `Page.enable` -> isolated relay + MAIN agent new-document scripts ->
 *   `Runtime.runIfWaitingForDebugger` -> isolated world + context-scoped bindings.
 * Filter auto-attach to page/iframe target types; resume workers immediately without injecting.
 */
import type { eventWithTime } from "./rrweb";
import type { EditState } from "./wire";

/** Standalone/default CDP binding name; production embeds a randomized per-session name. */
export const BINDING_NAME = "__mirror_emit";
/** Standalone/default command helper; production uses a captured RemoteObject bridge. */
export const CMD_FN_NAME = "__mirror_cmd";
/** Standalone/default node helper; production uses a captured RemoteObject bridge. */
export const MIRROR_NODE_FN_NAME = "__mirror_node";

/** Page -> gateway messages (reassembled from M2 chunks, then JSON.parse). */
export type AgentMsg =
  | {
      kind: "hello";
      /** Per-document epoch: random uint32 minted at agent startup. */
      docId: number;
      url: string;
      /** True only for the top-level frame. OOPIF agents send hello for diagnostics, but their
       *  rrweb events are suppressed (D2) — rrweb stitches child frames into the top stream. */
      isTop: boolean;
      ts: number;
    }
  | { kind: "rrweb"; docId: number; e: eventWithTime }
  /**
   * The answer to a `fence`, emitted after every effect of earlier input reached the recorder: it
   * travels in the ordered stream like `rrweb`, so everything before it in the stream happened
   * first.
   */
  | { kind: "fence"; docId: number; n: number; edit: EditState | null }
  | ({ kind: "cmdres" } & CmdRes);

/**
 * Gateway -> page command set. This is the WHOLE v1 agent API surface — frozen (D1).
 * `rect`/`scroll` resolve nodeId via `record.mirror.getNode(id)` (the recorder's own mirror,
 * so ids are guaranteed consistent with what the viewer sees).
 */
export type AgentCmd =
  | { cmd: "snapshot"; reqId: number } // record.takeFullSnapshot(true)
  | { cmd: "resolve"; reqId: number; nodeId: number } // -> ResolveResult, one OOPIF level
  /** -> RectResult, or ok:false if node gone. With `press`, also where in it to press. */
  | { cmd: "rect"; reqId: number; nodeId: number; press?: PressPlace }
  | { cmd: "scroll"; reqId: number; nodeId: number; x: number; y: number } // nodeId 0 = window
  /**
   * Hardening, before a `scroll`: where a trusted wheel would scroll this scroller up towards `y`,
   * judged from the page's live position -> WheelPointResult, or null when no wheel should go.
   */
  | { cmd: "wheelpoint"; reqId: number; nodeId: number; y: number }
  | {
      cmd: "value";
      reqId: number;
      nodeId: number;
      value: string;
      /** False: no `change` event after the `input` one. */
      commit?: boolean;
      /** Checkbox/radio committed state; when present, `value` is not applied. */
      checked?: boolean;
      /** Multiple-select committed option values; when present, `value` is not applied. */
      values?: string[];
    } // the control's own setter, then input/change
  /**
   * Around a trusted `Input.insertText` of text with line breaks: "mark" notes how much of the
   * focused editor's text follows its caret, "restore" puts the caret back that far from the end
   * and in view (Chrome leaves it some lines up). An agent from before answers ok:false.
   */
  | { cmd: "caret-tail"; reqId: number; phase: "mark" | "restore" }
  /** Emit a `fence` message once earlier input has settled. */
  | { cmd: "fence"; reqId: number; n: number }
  | { cmd: "ping"; reqId: number }; // liveness

/**
 * Inputs the browser edits with its own box, picker or spinner. The viewer sends their value whole
 * and `value` sets it, as it does a select's: a number or a date has no selection a script can read,
 * so an edit of one cannot be told as keys. Any other input is a text field, which `value` refuses.
 */
export const VALUE_INPUT_TYPES: ReadonlySet<string> = new Set([
  "checkbox",
  "color",
  "date",
  "datetime-local",
  "month",
  "number",
  "radio",
  "range",
  "time",
  "week",
]);

/** What the agent adds to the data of rrweb's scroll event: the scroller is as far down as it goes. */
export interface ScrollAtEnd {
  end?: true;
}

/**
 * What the agent adds to the data of rrweb's mutation event when it sends a large change in parts:
 * the rest of the change follows in the next mutation events. The first part has what the page shows,
 * but for something small that shows far from where its place in the page is.
 */
export interface PartOfChange {
  /** What scrolls around the rest, or among the part. */
  more?: PartScroller[];
}

/** What the agent adds to the data of its mutation event about pictures' sizes (NATURAL_SIZE). */
export interface PictureSizes {
  /** What is read moves for them in the page too: `overflow-anchor: none` around one says so. */
  moves?: true;
}

/** A scroller on the page, for a replay that has only part of what is in it. */
export interface PartScroller extends ScrollAtEnd {
  /** As rrweb names it in a scroll event, and where it is. */
  id: number;
  x: number;
  y: number;
  /** The height of all that scrolls in it. */
  height: number;
  /** Something of the part in it, and where its top is from the scroller's. */
  at?: { id: number; top: number };
  /** Where what is still to come above and below what is in sight has its place. */
  above?: Gap;
  below?: Gap;
}

/** In node `parentId`, before node `nextId` or at the end of it. */
export interface Gap {
  parentId: number;
  nextId: number | null;
}

/** What an agent from before fences answers one with. */
export const UNKNOWN_FENCE_ERROR = "unknown command: fence";

/**
 * The error `rect` and `scroll` give for a node another frame's recorder owns. The gateway
 * then resolves it through the frames; any other failure means the node is gone.
 */
export const NODE_IN_FRAME_ERROR = "node is in another frame";

/** A box of the page's viewport, in whole CSS px. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A part of the page in view that scrolls up and down, without its scrollbar, as the picture shows
 * it (agent/src/scroll-areas.ts). The viewer moves its picture with the hand by it (viewer/src/
 * px-scroll.ts).
 */
export interface ScrollArea extends Box {
  /** How far down it is, and how far down it goes. */
  top: number;
  max: number;
  /**
   * What lies over it and does not move with it, such as a header or a composer. `inside`: a wheel
   * there scrolls the area all the same. `gone`: it does no longer, but a picture may show it still.
   */
  still: (Box & { inside?: true; gone?: true })[];
  /**
   * Another document: that it scrolls is not known here. It begins at `x`, `y`, and `hit` is a point
   * at which it lies on top.
   */
  blind?: { x: number; y: number; hit: [number, number] };
}

/** `rect` result: viewport CSS px. */
/** Where in an element a press is, as fractions of its box. */
export interface PressPlace {
  rx: number;
  ry: number;
  /**
   * The element stands in for one it held, which the page may have made anew: a control called this
   * (controls.ts), or nothing to press if this is empty.
   */
  name?: string;
  /** A tap with no control within a finger's reach: it is to have none there in the page, either. */
  clear?: boolean;
}

export interface RectResult {
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  /** For a frame, how far inside its box its content starts. */
  borderLeft?: number;
  borderTop?: number;
  /** Where to press instead of the place asked for; null: nowhere, something else lies over it. */
  press?: Pick<PressPlace, "rx" | "ry"> | null;
}

/** `wheelpoint` result: a point in the frame's root viewport that hit-tests to the scroller. */
export interface WheelPointResult {
  x: number;
  y: number;
  /** Pixels to scroll up, at most one wheel notch. */
  dy: number;
  /** The page runs as a phone, where a touch scroll is what a person would send. */
  touch?: true;
}

/** `resolve` result for this document or one of its direct cross-origin child frames. */
export type ResolveResult =
  { kind: "local" } | { kind: "remote"; iframeNodeId: number; remoteId: number };

/** Shape of the `cmdres` AgentMsg body, matched to the AgentCmd by reqId. */
export interface CmdRes {
  reqId: number;
  ok: boolean;
  data?: unknown;
  err?: string;
}

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
/** An AgentCmd before the sender assigns a reqId (used by AgentLink.sendCmd implementations). */
export type AgentCmdInput = DistributiveOmit<AgentCmd, "reqId">;

/**
 * Sites whose canvases the page view samples, as verification challenges draw their pictures on
 * canvases. A rule is a host, which also covers its subdomains, optionally followed by a path prefix.
 */
export const DEFAULT_CANVAS_SITES: readonly string[] = [
  "hcaptcha.com",
  "google.com/recaptcha/",
  "recaptcha.net",
  "challenges.cloudflare.com",
  "arkoselabs.com",
];
