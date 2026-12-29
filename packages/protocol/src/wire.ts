/**
 * Viewer <-> gateway wire protocol.
 *
 * Transport: one WebSocket per viewer per session, permessage-deflate on, JSON envelopes; a large
 * message goes in pieces (pieces.ts).
 * encodeMsg/decodeUp/decodeDown are the ONLY encode/decode choke points — if profiling ever
 * demands CBOR/msgpack, this module is the only place that changes. Don't pre-pay.
 *
 * ## seq semantics
 * `seq` is per-tab and monotonic across `snapshot` and `delta` messages. The gateway assigns it;
 * the viewer treats any gap as divergence and MUST send `resync-req`, then discard all state for
 * that tab and rebuild from the next snapshot (tear down the Replayer + iframe entirely — never
 * reuse a Replayer instance across resyncs).
 *
 * ## epoch semantics
 * `epoch` is gateway-assigned per tab: an epoch is a document as the page last gave it whole.
 * Each page snapshot opens a new one: after a navigation (agent docId change), a viewport change,
 * or whenever the gateway asks the page because its own copy cannot serve (a lost agent message,
 * a broken or dormant live tree, too many sheet edits, or, without the live tree, a join after
 * its delta buffer overflowed). The gateway's own check of its live tree (VERIFY) opens one only
 * when the tree turned out wrong, with a snapshot of what the page showed. Epochs are unique
 * across the gateway's tab hubs, so a different one means a different document and never "older"
 * or "newer". Every epoch opens with a `snapshot` message.
 *
 * A `snapshot` carries the events it already includes, and its `seq` is the last event it
 * reflects: [Meta, FullSnapshot], followed, from a gateway without the live tree, by the deltas
 * buffered since. A gateway with the live tree (`tree1`) also sends one viewer a `snapshot` it
 * synthesized from its copy of the page; that one continues the current epoch.
 *
 * Input gating: the gateway drops a viewer's input for a tab while a viewport change is pending
 * there, and until that viewer has acknowledged (`view-ack`) the tab's latest viewport epoch, the
 * epoch whose snapshot has the agreed geometry. Epochs opened for any other reason leave the gate
 * as it is. A click therefore always lands on a layout of the size the viewer showed.
 *
 * ## key-event rule
 * Keys go as `key` down/up pairs, translated server-side through a vendored US layout table into
 * Input.dispatchKeyEvent; a keyDown may carry the text it typed here (`text`, which older gateways
 * ignore). The `text` message (-> Input.insertText) carries text inserted in one piece: IME
 * commits, pastes and a soft keyboard's words.
 *
 * ## backpressure
 * Per viewer (the gateway's ws/viewerconn.ts): past STALL_BYTES (8 MiB) of socket backlog the
 * viewer is stalled and its deltas and pixel frames are dropped. Once the backlog is below
 * RESUME_BYTES (1 MiB) it gets what it lacks: only the missed deltas when the live tree's tail
 * still holds them, otherwise `resync` and a current snapshot (always, without the live tree). A
 * viewer stalled for STALL_CLOSE_MS (30 s), or whose backlog passes HARD_CAP_BYTES (64 MiB), is
 * closed and reconnects. Slow viewers cost O(1) memory and never hold back the others.
 */
import type { Box, ScrollArea } from "./agent";
import type { PageAnswer, PageAsk } from "./asks";
import { REMOTE_FOCUS_EVENT } from "./focus";
import type { NotifyContent, NotifyEventType, NotifyPermission, NotifyPolicy } from "./notify";
import type { eventWithTime } from "./rrweb";
import { SCRIPT_ANIMATIONS } from "./script-animations";
import { withoutSteps, withSteps } from "./node-ids";
import type { MicReport } from "./voice";

/** A tab is identified by its CDP targetId. */
export type TabId = string;

/**
 * Modifier bitfield — CDP's encoding, used verbatim on the wire:
 * Alt=1, Ctrl=2, Meta/Cmd=4, Shift=8.
 */
export const Mod = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;
export type Mods = number;

/** A tab group of the browser, such as the Claude extension makes of the tabs it works in. */
export interface TabGroup {
  id: number;
  title: string;
  color: "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";
}

export interface TabMeta {
  id: TabId;
  url: string;
  title: string;
  favicon?: string;
  active: boolean;
  /**
   * The tab is in the session's temporary browser context: the profile's exit and identity, but
   * none of its cookies or storage, all discarded when the last temporary tab closes.
   */
  temp?: boolean;
  /**
   * The tab was put to sleep after a while unseen in the background: its page is closed, and
   * activating the tab opens its address again (as a new tab id, in the same place).
   */
  asleep?: boolean;
  /** The Claude extension's side panel, which works on another of these tabs. */
  panel?: boolean;
  /** Its tab group. The tabs of one stand beside each other. */
  group?: TabGroup;
}

export interface PresenceEntry {
  id: string;
  name: string;
}

/**
 * How sharp the pixel view is: `balanced` as goes with a quick answer, `sharp` as the
 * viewer's screen at any price.
 */
export type PxQuality = "balanced" | "sharp";

export type SnapshotReason = "nav" | "viewport" | "resync";

/**
 * `resync-req` reason for a divergence of this viewer's own making (local typing echo), not of
 * the stream's: the gateway answers that viewer alone from its cached snapshot and deltas,
 * without asking the page for a new snapshot that every viewer would have to rebuild from. Only a
 * gateway without the live tree tells the reasons apart: with `tree1`, every `resync-req` is
 * answered for the asking viewer alone.
 */
export const LOCAL_RESYNC_REASON = "editable";

/**
 * What the page's focused editable holds, never its text: its recorder id (-1 inside a
 * cross-origin frame), the length and editHash of its normalized text, and the selection as
 * offsets into that text, [anchor, focus]: a backward selection has the larger offset first
 * (agents before that sent [start, end]). A password field reports its length only (hash "").
 * `breaks`: how many line breaks an editor's whole text has. The normalized text lacks those at its
 * end, and with them says nothing of an Enter there. The gateway counts them in its live tree.
 */
export interface EditState {
  node: number;
  len: number;
  hash: string;
  sel: [number, number];
  breaks?: number;
}

/**
 * Where the page's caret is taken to be as an input is made: at offset `at` of the text that hashes
 * to `hash`, `presses` arrow presses in from the nearer end. A page moves its caret without a word
 * when it writes its editor again, or puts another with the same text in its place; the gateway then
 * takes it back there before the input.
 */
export interface CaretPlace {
  hash: string;
  at: number;
  from: "start" | "end";
  presses: number;
}

/** The most code units a `key` message's `text` may carry (one grapheme, as a key types it). */
export const MAX_KEY_TEXT = 8;

/**
 * The gateway keeps each tab's current DOM (its live tree) and serves joins, catch-ups and one
 * viewer's recovery from it: it understands `held` and `resync-req.node`, and sends `caught-up`
 * and `subtree`.
 */
export const CAP_LIVE_TREE = "tree1";

/**
 * A silent connection is a lost one: the gateway says something every few seconds, and sends what is
 * large in pieces to a page that asks for them (pieces.ts). It also understands `visibility`. Without
 * this (0.9.1 and earlier) a page closes its connection when it is hidden, and waits long for a
 * silent one.
 */
export const CAP_LINK = "link1";

/**
 * Custom events whose latest one is part of a page's state: a synthesized snapshot carries the
 * latest of each (for script animations, of each element).
 */
export const STICKY_CUSTOM_TAGS: readonly string[] = [REMOTE_FOCUS_EVENT, SCRIPT_ANIMATIONS];

/** The `ids` a viewer's connection asks for when it reads node ids as steps (node-ids.ts). */
export const IDS_AS_STEPS = "steps";

/** At most this many tabs in a `held` message, and resume cursors on a reconnect. */
export const MAX_HELD_TABS = 8;

/**
 * WebSocket close codes after which a viewer does not reconnect: another page of the same client
 * took the session over, the session ended for good, or its browser could not be started, of which
 * the page says more once it opens the session anew.
 */
export const VIEWER_REPLACED_CODE = 4009;
export const SESSION_ENDED_CODE = 4010;
export const SESSION_UNAVAILABLE_CODE = 4013;
/** The gateway stops, for an update as a rule: a new one takes connections shortly after. */
export const GATEWAY_STOPPING_CODE = 1012;
/** The page was hidden for longer than its connection is kept: it connects again when shown. */
export const VIEWER_HIDDEN_CODE = 4011;
/** The session went to sleep, or its browser starts anew: connecting again opens its pages. */
export const SESSION_ASLEEP_CODE = 4012;

/** Whether a browser's User-Agent is a phone's. */
export const isPhoneAgent = (userAgent: string): boolean => /\bMobi/.test(userAgent);

/**
 * How long a hidden page keeps its connection (`visibility`). A computer's browser runs a hidden
 * page's timers slowly but goes on reading its connection, and answers the gateway's pings without
 * the page: half an hour, as long as an offline session keeps its pages by default. A phone stops
 * the page within seconds and drops its connections soon after: a minute, for a look at another app.
 */
export const hiddenKeepMs = (phone: boolean): number => (phone ? 60_000 : 30 * 60_000);

/** Sent only to the viewer whose input it covers. */
export type InputAckMsg = {
  t: "input-ack";
  tab: TabId;
  /** Cumulative: every input of this viewer and tab with iseq <= this was dispatched or refused. */
  iseq: number;
  /** The quiet fence after a burst: no newer input was waiting when it was taken. */
  final?: true;
  /**
   * The newest input that is typing (isTyping) and was not given to the page: made for a document
   * the tab had left, say. Each ack says it, for a page whose numbers go on across its connections.
   */
  lost?: number;
} & (
  | {
      /** Fenced in the page's stream: the input's effects are in it up to `seq` of `epoch`. */
      mode: "page";
      epoch: number;
      seq: number;
      /** Null means no focused editable. */
      edit: EditState | null;
    }
  /** No fence (old agent or timeout). */
  | { mode: "dispatch" }
);

/** Gateway -> viewer. */
export interface ServerStatusMsg {
  t: "server-status";
  sampledAt: number;
  clientsOnline: number;
  clientsAllocated: number;
  pixelsActive: number;
  /** Null when pixel sessions have no separate global limit. */
  pixelsMax: number | null;
  cpuPercent: number | null;
  cpuCount: number;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  browserMemoryBytes: number | null;
  browserMemoryLimitBytes: number | null;
  /** This session's browser exit IANA zone, matching the browser's local time. */
  timeZone?: string;
  /** Geographic labels from the exit IP lookup, independent of the IANA zone name. */
  exitCity?: string;
  exitCountry?: string;
}

export type Down =
  | ServerStatusMsg
  | {
      t: "hello";
      viewerId: string;
      role: "driver" | "viewer";
      sessionId: string;
      /** Desktop dimensions available for the page layout in this workspace. */
      viewportLimit?: { width: number; height: number };
      /** Gateway wall-clock reference for viewer clock-skew estimation. */
      serverTs?: number;
      /**
       * Tabs whose replay this connection continued from the viewer's resume cursor: the join
       * payload carries only the missed deltas and the viewer keeps its geometry and input.
       */
      resumed?: TabId[];
      /**
       * The viewer build this gateway serves. A page running another build was loaded before a
       * deploy and should reload; older gateways omit it.
       */
      build?: string;
      /** What this gateway does beyond the base protocol, such as CAP_LIVE_TREE. */
      caps?: string[];
      /**
       * The last `iseq` it took of this page's input to each tab, over the page's earlier
       * connections (0 for a tab not named): what comes after it is sent again. Without this the
       * gateway does not know the page (its first connection, or the gateway was restarted): nothing
       * is sent again there.
       */
      taken?: Record<TabId, number>;
    }
  /**
   * Application-level RTT echo (browser JS cannot observe WebSocket control-frame pong timing).
   * `sent` counts every byte the gateway wrote to this connection, after compression.
   */
  | { t: "pong"; id: number; sentTs: number; serverTs: number; sent?: number }
  /**
   * `answered` is the `number` of the last `nav` activation dealt with, whatever came of it. A viewer
   * that has asked for a tab since then still has its list to come; this one is from before.
   */
  | { t: "tabs"; tabs: TabMeta[]; answered?: number }
  | {
      t: "chrome";
      tab: TabId;
      url: string;
      loading: boolean;
      canBack: boolean;
      canFwd: boolean;
      failed?: boolean;
    }
  /** Renderer recovery is separate from gateway/WebSocket connectivity. */
  | { t: "tab-state"; tab: TabId; state: "recovering" | "ready" | "failed" }
  /**
   * data = [Meta, FullSnapshot, ...deltas it already includes]; seq = the last event it reflects.
   * A page snapshot opens `epoch`; one synthesized from the live tree continues it.
   */
  | {
      t: "snapshot";
      tab: TabId;
      epoch: number;
      seq: number;
      data: eventWithTime[];
      /** Why it was sent (for a page snapshot, why its epoch opened); older gateways omitted it. */
      reason?: SnapshotReason;
    }
  /**
   * A burst's deltas travel together, batched for up to 16 ms on the gateway (DEFAULT_BATCH_MS);
   * one after a quiet moment goes at once.
   */
  | {
      t: "delta";
      tab: TabId;
      epoch: number;
      seq: number;
      data: eventWithTime[];
      /** Gateway wall clock when this went out, for the viewer's latency breakdown. */
      sentAt?: number;
    }
  /** Gateway-initiated: discard all state for the tab; a fresh snapshot follows. */
  | { t: "resync"; tab: TabId }
  /**
   * With `tree1`: the replay of `tab` this viewer holds (its `held` cursor) is now complete up
   * to `seq` of `epoch`; any delta it lacked was sent just before.
   */
  | { t: "caught-up"; tab: TabId; epoch: number; seq: number }
  /**
   * With `tree1`, to one viewer: the current content of node `node` as of `seq` of `epoch` (this
   * viewer has every delta up to `seq` and none after): Meta, a FullSnapshot of only the path to
   * the node and its subtree, and the attach events of frames on the path.
   */
  | {
      t: "subtree";
      tab: TabId;
      epoch: number;
      seq: number;
      node: number;
      data: eventWithTime[];
    }
  /**
   * Whether the page did not take the last value set in one of the tab's controls. While it has
   * not, the gateway drops Enter pressed in that control or outside any field (it would submit the
   * old value). `reason` is short user-facing Chinese text, never page content; older gateways omit
   * it. Sent again to each viewer after `hello`.
   */
  | { t: "input-status"; tab: TabId; failed: boolean; reason?: string }
  | { t: "cpa-oauth"; tab: TabId; status: "submitted" | "error" }
  /** Claude's panel is being opened (`nav` with the action `claude`), or could not be. */
  | { t: "claude-panel"; failed: boolean }
  | { t: "mode"; tab: TabId; mode: "dom" | "px" }
  /** Starts or restarts the pixel view's video stream; a keyframe follows. */
  | { t: "vid-cfg"; tab: TabId; codec: string; description: string }
  /** One H.264 frame, as a binary frame on the wire. `seq` reveals a dropped frame. */
  | {
      t: "vid";
      tab: TabId;
      seq: number;
      key: boolean;
      w: number;
      h: number;
      data: Uint8Array;
    }
  /**
   * What of the page in the picture scrolls, the innermost first, and what is in sight of its text
   * fields that lie on top (text-fields.ts). Sent again when it changes, and after a scroll, whose end
   * moves `top`.
   */
  | { t: "px-areas"; tab: TabId; areas: ScrollArea[]; fields?: Box[] }
  /**
   * The page is being asked what of it scrolls, or has said so: what was sent last holds for the
   * pictures that were sent before it was asked.
   */
  | { t: "px-asked"; tab: TabId; answered: boolean }
  /**
   * The page has taken the picture view's wheels up to number `n` (`ptr.n`). `shown`: the pictures
   * sent before this message show all that came of them.
   */
  | { t: "px-scrolled"; tab: TabId; n: number; shown?: true }
  /** Frames per second at each stage on the gateway, for diagnosing a slow picture. */
  | { t: "px-stats"; tab: TabId; captureFps: number; encodeFps: number; dropFps: number }
  /** A stylesheet that following snapshots refer to by this hash (see sheets.ts). */
  | { t: "css"; hash: string; text: string }
  /** The requested geometry already matches the current snapshot; input may start. */
  | { t: "view-ok"; tab: TabId; w: number; h: number }
  /** A shared browser permits one pixel stream; no other workspace identity is exposed. */
  | { t: "px-capacity"; available: boolean }
  /**
   * Pixel-fallback frame, viewport-sized. Base64 JPEG inside the gateway; on the wire it travels
   * as a binary frame (see encodePxBinary), which the viewer decodes into a JPEG Blob.
   */
  | { t: "px"; tab: TabId; data: string | Blob; w: number; h: number; sharp?: boolean }
  /**
   * One agent -> viewer WebRTC signaling lane. `lane` identifies a single Replayer generation;
   * the gateway delivers it only to the authenticated viewer that opened that lane.
   */
  | { t: "rtc-sig"; tab: TabId; lane: string; from: "agent"; payload: unknown }
  /** What the remote page is playing; see encodeVoiceSamples. */
  | { t: "audio"; tab: TabId; pcm: string }
  /** The remote page has started or stopped using its microphone. */
  | { t: "mic"; tab: TabId; on: boolean }
  | {
      t: "download";
      id: string;
      name: string;
      recv: number;
      total: number;
      state: "active" | "done" | "canceled";
      href?: string;
    }
  /** Authorizes one bounded HTTP upload batch for the intercepted remote file input. */
  | {
      t: "filepick";
      tab: TabId;
      key: string;
      multiple: boolean;
      maxFiles: number;
      maxFileBytes: number;
      maxTotalBytes: number;
    }
  /** Announces the current driver's viewerId. */
  | { t: "driver"; viewerId: string }
  | { t: "clip"; text: string }
  | { t: "presence"; viewers: PresenceEntry[] }
  /**
   * A notification from a page of the session (see notify.ts). It travels on the notification
   * feed, which stays open while the workbench is in the background, not on the WebSocket.
   * `id` is the gateway's; text is already cut to the caps; `icon` is a same-origin asset path
   * or a data URL.
   */
  | ({ t: "notify"; id: string; tab: TabId; origin: string; body: string } & NotifyContent)
  /** This viewer's input up to `iseq` was handled (see InputAckMsg). */
  | InputAckMsg
  /** The page closed the notification, or it was replaced. */
  | { t: "notify-close"; id: string }
  /** A page asks to send notifications; the viewer asks the person (`id` names the request). */
  | { t: "notify-ask"; id: string; tab: TabId; origin: string }
  /** The request was answered elsewhere or gave up: its prompt goes away. */
  | { t: "notify-ask-end"; id: string }
  /**
   * The page in `tab` waits for the person (see asks.ts). Only to the viewer that drives it; one
   * that connects while it is open gets it again, with the same id.
   */
  | ({ t: "page-ask"; tab: TabId; id: string } & PageAsk)
  /** It was answered, withdrawn or out of time: its card goes away. */
  | { t: "page-ask-end"; id: string };

/** A node a press may fall back to, with the press's position within it ([0,1]). */
export interface PointerAnchor {
  nodeId: number;
  rx: number;
  ry: number;
}

/** Viewer -> gateway. */
export type Up =
  /** Application-level RTT probe echoed immediately by the gateway. */
  | { t: "ping"; id: number; sentTs: number }
  /**
   * The page was hidden (another browser tab or app, a minimised window), or is shown again. While
   * it is hidden the gateway sends it nothing that needs to be seen (ViewerConn's UNSEEN); shown,
   * it gets what the tab in front lacks, as after a tab switch. Hidden counts as offline.
   */
  | { t: "visibility"; hidden: boolean }
  /** Driver viewport in CSS px + DPR -> Emulation.setDeviceMetricsOverride (viewport agreement). */
  | { t: "view"; tab: TabId; w: number; h: number; dpr: number }
  /** Ack of the snapshot epoch produced by a viewport change; unlocks this viewer's input. */
  | { t: "view-ack"; tab: TabId; epoch: number }
  | {
      t: "ptr";
      tab: TabId;
      kind: "move" | "down" | "up" | "wheel";
      /** Omitted for mouse input; touch gestures retain native touch events remotely. */
      pointerType?: "touch";
      nodeId: number;
      /** Position within the node, [0,1]. */
      rx: number;
      ry: number;
      /**
       * Viewport px: the coordinates of node-less (px mode) input. For a node, only a wheel may
       * use them when the node cannot be found; a press, release or hover is dropped instead,
       * since the replay's layout and scroll are not the page's.
       */
      vx: number;
      vy: number;
      /**
       * A press's nearest small ancestors, innermost first, each with the press's position
       * within it: where the press goes when the page has replaced the node itself (a toolbar
       * rendered anew while the replay is a moment behind).
       */
      anchors?: PointerAnchor[];
      /** With anchors: the name of the control pressed (controls.ts), empty if it is none. */
      name?: string;
      /** A finger's press beside which nothing else can be pressed (FINGER_PX). */
      clear?: true;
      button?: 0 | 1 | 2;
      buttons: number;
      mods: Mods;
      /** Wheel deltas. */
      dx?: number;
      dy?: number;
      /** A picture view numbers its wheels, and hears which the page has taken (`px-scrolled`). */
      n?: number;
      clicks?: 1 | 2 | 3;
      /**
       * Input sequence number, per tab from 1. It goes on across a page's connections when they
       * carry `input` cursors; an older viewer's starts again with each.
       */
      iseq?: number;
      /**
       * The epoch of the page this was made on, here and in `value` and `scroll`: `nodeId` is that
       * document's, and names something else in the one the tab may show by now. The gateway then
       * drops it. A `key` or `text` says it when it goes out late, after a lost connection.
       */
      epoch?: number;
    }
  | {
      t: "key";
      tab: TabId;
      kind: "down" | "up";
      key: string;
      code: string;
      mods: Mods;
      iseq?: number;
      /**
       * Enter only: the field it was pressed in, so that a control's value the page refused holds
       * back its own Enter and no other field's.
       */
      expect?: { node: number };
      caret?: CaretPlace;
      epoch?: number;
      /**
       * keyDown only: the text this key typed here (at most MAX_KEY_TEXT code units), typed as
       * is instead of through the US layout. Older gateways ignore it.
       */
      text?: string;
    }
  /** Text inserted in one piece (an IME commit, a paste, a keyboard's word) -> Input.insertText. */
  | {
      t: "text";
      tab: TabId;
      insert: string;
      iseq?: number;
      caret?: CaretPlace;
      epoch?: number;
    }
  /** The value of a control the browser edits itself (a select, a number, a date, a slider). */
  | {
      t: "value";
      tab: TabId;
      nodeId: number;
      value: string;
      /** False while the control is still being edited: no `change` event yet. */
      commit?: boolean;
      /** Checkbox/radio committed state; when present, `value` is not applied. */
      checked?: boolean;
      /** Multiple-select committed option values; when present, `value` is not applied. */
      values?: string[];
      iseq?: number;
      epoch?: number;
    }
  /** <=10Hz per node; nodeId 0 = window scroll. */
  | { t: "scroll"; tab: TabId; nodeId: number; x: number; y: number; iseq?: number; epoch?: number }
  | {
      t: "nav";
      tab: TabId;
      /**
       * `claude`: open the panel of the Claude extension for this tab. `ungroup`: all tabs of its tab
       * group leave it.
       */
      action:
        "go" | "back" | "fwd" | "reload" | "newtab" | "close" | "activate" | "claude" | "ungroup";
      url?: string;
      /** With `newtab`: open it in the session's temporary browser context (see TabMeta.temp). */
      temp?: boolean;
      /** With `activate`: grows with each, across pages and connections (see `tabs`). */
      number?: number;
    }
  | {
      t: "mode";
      tab: TabId;
      mode: "dom";
      quality?: undefined;
      video?: undefined;
      fullColour?: undefined;
    }
  /**
   * `video` says this browser can decode H.264 frames, which replace JPEG frames, and `fullColour`
   * those with a colour for each pixel (4:4:4) as well.
   */
  | {
      t: "mode";
      tab: TabId;
      mode: "px";
      quality?: PxQuality;
      video?: boolean;
      fullColour?: boolean;
    }
  /** The video decoder lost its place and needs a new stream from a keyframe. */
  | { t: "vid-key"; tab: TabId }
  /**
   * The viewer received one `px` frame, or the `vid` frame `seq`. The gateway keeps at most a couple
   * of `px` frames in flight per viewer and replaces any newer waiting frame, and it stops the video
   * while its frames wait on their way, so slow links show the latest picture instead of a growing
   * queue hidden in proxy and TCP buffers.
   */
  | { t: "px-ack"; tab: TabId; seq?: number }
  | {
      t: "resync-req";
      tab: TabId;
      reason: string;
      /** With `tree1`: the node that went apart; answered with its subtree when the gateway can. */
      node?: number;
    }
  /**
   * With `tree1`: every replay this viewer still holds, shown or parked, as [tab, epoch,
   * nextSeq]; it replaces the previous set. At most MAX_HELD_TABS.
   */
  | { t: "held"; tabs: [TabId, number, number][] }
  | { t: "driver-transfer"; to: string }
  /**
   * Viewer -> agent WebRTC signaling. The gateway attaches the authenticated viewer identity;
   * clients must never put a viewer id on this envelope.
   */
  | { t: "rtc-sig"; tab: TabId; lane: string; payload: unknown }
  /**
   * This device's microphone, for the remote page; see encodeVoiceSamples. With `report` it is no more than
   * that, for the gateway's log.
   */
  | { t: "mic-pcm"; tab: TabId; pcm: string; report?: MicReport }
  /** Whether this device could open its microphone when the remote page asked. */
  | { t: "mic-state"; tab: TabId; ok: boolean }
  /**
   * This device's notification settings for the session's profile (NotifyPolicy). Sent on the
   * notification feed's POST route, like the two below, never on the WebSocket.
   */
  | ({
      t: "notify-permission";
      /** The page's own random id, also on its feed (`?device=`): one say per open workbench. */
      device?: string;
    } & NotifyPolicy)
  /** What happened to a notification this device was given. */
  | { t: "notify-event"; id: string; type: NotifyEventType }
  /** The person's answer to a `notify-ask`; "default" when they closed it unanswered. */
  | { t: "notify-answer"; id: string; state: NotifyPermission }
  /** The person's answer to a `page-ask`; with `mute`, this page's next dialogs are not shown. */
  | { t: "page-answer"; id: string; answer: PageAnswer; mute?: true };

/** What travels on the notification feed (see notify.ts), never on the WebSocket. */
export type NotifyDown = Extract<
  Down,
  { t: "notify" } | { t: "notify-close" } | { t: "notify-ask" } | { t: "notify-ask-end" }
>;
/** What a viewer posts on the feed's route, never on the WebSocket. */
export type NotifyUp = Extract<
  Up,
  { t: "notify-permission" } | { t: "notify-event" } | { t: "notify-answer" }
>;
/** What travels on the WebSocket. */
export type SocketDown = Exclude<Down, NotifyDown>;
export type SocketUp = Exclude<Up, NotifyUp>;

/** The tags of `M`: one missing from the table, or one too many, does not compile. */
const tagsOf = <M extends { t: string }>(table: Record<M["t"], true>): ReadonlySet<string> =>
  new Set(Object.keys(table));

const NOTIFY_DOWN_TAGS = tagsOf<NotifyDown>({
  notify: true,
  "notify-close": true,
  "notify-ask": true,
  "notify-ask-end": true,
});

/** `vid` is missing: it only travels as a binary frame (encodeVidBinary). */
const SOCKET_DOWN_TAGS = tagsOf<Exclude<SocketDown, { t: "vid" }>>({
  hello: true,
  pong: true,
  tabs: true,
  chrome: true,
  "tab-state": true,
  snapshot: true,
  delta: true,
  resync: true,
  "input-status": true,
  "cpa-oauth": true,
  "claude-panel": true,
  mode: true,
  "px-capacity": true,
  "server-status": true,
  "view-ok": true,
  css: true,
  "vid-cfg": true,
  "px-areas": true,
  "px-asked": true,
  "px-scrolled": true,
  "px-stats": true,
  px: true,
  "rtc-sig": true,
  audio: true,
  mic: true,
  download: true,
  filepick: true,
  driver: true,
  clip: true,
  presence: true,
  "input-ack": true,
  "caught-up": true,
  subtree: true,
  "page-ask": true,
  "page-ask-end": true,
});

const DOWN_TAGS: ReadonlySet<string> = new Set([...SOCKET_DOWN_TAGS, ...NOTIFY_DOWN_TAGS]);

const UP_TAGS = tagsOf<Up>({
  ping: true,
  visibility: true,
  view: true,
  "view-ack": true,
  ptr: true,
  key: true,
  text: true,
  value: true,
  scroll: true,
  nav: true,
  mode: true,
  "px-ack": true,
  "vid-key": true,
  "resync-req": true,
  held: true,
  "driver-transfer": true,
  "rtc-sig": true,
  "mic-pcm": true,
  "mic-state": true,
  "notify-permission": true,
  "notify-event": true,
  "notify-answer": true,
  "page-answer": true,
});

/** The viewer messages that are input: they carry `iseq` and are acknowledged. */
export type InputUp = Extract<
  Up,
  { t: "ptr" } | { t: "key" } | { t: "text" } | { t: "value" } | { t: "scroll" }
>;

const INPUT_TAGS = tagsOf<InputUp>({ ptr: true, key: true, text: true, value: true, scroll: true });

export function isInputUp(msg: Up): msg is InputUp {
  return INPUT_TAGS.has(msg.t);
}

/**
 * The input a viewer stamps with `iseq` and the gateway acknowledges with a fence: what can change
 * a field's text, selection or focus (keys, text, values, and pointer presses and releases).
 * Hover moves, drags, wheel and scroll are not: they come many times a second, and a fence for
 * each would hold the tab's input queue and keep a burst's final ack from ever coming.
 */
export function isAckedInput(msg: Up): msg is InputUp {
  if (msg.t === "ptr") return msg.kind === "down" || msg.kind === "up";
  return msg.t === "key" || msg.t === "text" || msg.t === "value";
}

/** What the person made and would miss: text, a value, a key pressed; not a key let go, or a press. */
export function isTyping(msg: InputUp): boolean {
  return msg.t === "text" || msg.t === "value" || (msg.t === "key" && msg.kind === "down");
}

/** A well-formed input sequence number: a positive safe integer. */
export function isIseq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Single serialization choke point (future CBOR switch lives here). */
export function encodeMsg(msg: Down | Up): string {
  switch (msg.t) {
    case "delta":
    case "snapshot":
    case "subtree":
      return JSON.stringify({ ...msg, data: msg.data.map(withSteps) });
    default:
      return JSON.stringify(msg);
  }
}

/** The envelope of a message, whatever its tag. Throws on anything that is not one. */
function envelope(raw: string, dir: string): { t: string } {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error(`${dir}: not JSON`);
  }
  if (typeof obj !== "object" || obj === null || typeof (obj as { t?: unknown }).t !== "string") {
    throw new Error(`${dir}: missing tag`);
  }
  return obj as { t: string };
}

function decode(raw: string, tags: ReadonlySet<string>, dir: string): unknown {
  const obj = envelope(raw, dir);
  if (!tags.has(obj.t)) throw new Error(`${dir}: unknown tag "${obj.t}"`);
  return obj;
}

/**
 * A well-formed message of a type this build does not know is null: during a deploy, a newer
 * gateway may already send what an open page cannot use, and the other way round. Garbage throws.
 */
function decodeKnown(raw: string, tags: ReadonlySet<string>, dir: string): unknown {
  const obj = envelope(raw, dir);
  return tags.has(obj.t) ? obj : null;
}

/** The page's events in a message as encodeMsg was given them. */
function withEvents<T extends Down | null>(message: T): T {
  if (message !== null && "data" in message && Array.isArray(message.data))
    message.data = message.data.map(withoutSteps);
  return message;
}

/** Decodes any gateway message. Throws on an unknown one. */
export function decodeDown(raw: string): Down {
  return withEvents(decode(raw, DOWN_TAGS, "Down") as Down);
}

/** Decodes any viewer message. Throws on an unknown one. */
export function decodeUp(raw: string): Up {
  return decode(raw, UP_TAGS, "Up") as Up;
}

/** Viewer side: a WebSocket text frame, or null for a type unknown here. */
export function tryDecodeDown(raw: string): SocketDown | null {
  return withEvents(decodeKnown(raw, SOCKET_DOWN_TAGS, "Down") as SocketDown | null);
}

/** Viewer side: a message of the notification feed, or null for a type unknown here. */
export function tryDecodeNotify(raw: string): NotifyDown | null {
  return decodeKnown(raw, NOTIFY_DOWN_TAGS, "Notify") as NotifyDown | null;
}

/** Gateway side: a viewer message, or null for a type unknown here. */
export function tryDecodeUp(raw: string): Up | null {
  return decodeKnown(raw, UP_TAGS, "Up") as Up | null;
}

/**
 * Where a viewer stands for one tab: the next sequence number its replay expects or, in the
 * connection's `input` parameter, the first of its own input not acknowledged yet, made on `epoch`.
 */
export interface ResumeCursor {
  tab: TabId;
  epoch: number;
  nextSeq: number;
}

const MAX_RESUME_PARAM_LENGTH = 2048;

/** WebSocket URL parameter carrying cursors across a reconnect. */
export function encodeResumeCursors(cursors: readonly ResumeCursor[]): string {
  return JSON.stringify(
    cursors.slice(0, MAX_HELD_TABS).map((cursor) => [cursor.tab, cursor.epoch, cursor.nextSeq]),
  );
}

/** Untrusted input: anything malformed simply means "no resume". */
export function decodeResumeCursors(raw: string | null | undefined): ResumeCursor[] {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RESUME_PARAM_LENGTH)
    return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return decodeCursorTriples(parsed);
}

/**
 * [tab, epoch, nextSeq] triples from untrusted input (a resume parameter, a `held` message):
 * well-formed entries only, at most MAX_HELD_TABS of them.
 */
export function decodeCursorTriples(value: unknown): ResumeCursor[] {
  if (!Array.isArray(value)) return [];
  const cursors: ResumeCursor[] = [];
  for (const entry of value.slice(0, MAX_HELD_TABS)) {
    if (!Array.isArray(entry) || entry.length !== 3) continue;
    const [tab, epoch, nextSeq] = entry as unknown[];
    if (
      typeof tab === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(tab) &&
      Number.isSafeInteger(epoch) &&
      Number.isSafeInteger(nextSeq) &&
      (epoch as number) >= 0 &&
      (nextSeq as number) >= 0
    )
      cursors.push({ tab, epoch: epoch as number, nextSeq: nextSeq as number });
  }
  return cursors;
}

/** A `resync-req` node: a positive safe integer, or nothing. */
export function resyncNode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Binary video frames, for the same reason as pixel frames below:
 * [0x56 'V'][version 1][tab length u16][tab UTF-8][width u16][height u16][seq u32]
 * [flags u8: 1 keyframe][encoded bytes].
 */
const VID_BINARY_MAGIC = 0x56;
const VID_BINARY_VERSION = 1;

export function encodeVidBinary(message: Extract<Down, { t: "vid" }>): Uint8Array {
  const tabBytes = new TextEncoder().encode(message.tab);
  if (tabBytes.length > 0xffff) throw new RangeError("tab id too long");
  const frame = new Uint8Array(4 + tabBytes.length + 9 + message.data.length);
  const view = new DataView(frame.buffer);
  frame[0] = VID_BINARY_MAGIC;
  frame[1] = VID_BINARY_VERSION;
  view.setUint16(2, tabBytes.length);
  frame.set(tabBytes, 4);
  const at = 4 + tabBytes.length;
  view.setUint16(at, Math.max(0, Math.min(0xffff, Math.round(message.w))));
  view.setUint16(at + 2, Math.max(0, Math.min(0xffff, Math.round(message.h))));
  view.setUint32(at + 4, message.seq);
  frame[at + 8] = message.key ? 1 : 0;
  frame.set(message.data, at + 9);
  return frame;
}

/** Returns null for anything that is not a well-formed binary video frame. */
export function decodeVidBinary(
  buffer: ArrayBuffer | Uint8Array,
): Extract<Down, { t: "vid" }> | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== VID_BINARY_MAGIC || bytes[1] !== VID_BINARY_VERSION)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tabLength = view.getUint16(2);
  const at = 4 + tabLength;
  if (bytes.length < at + 9) return null;
  return {
    t: "vid",
    tab: new TextDecoder().decode(bytes.subarray(4, at)),
    w: view.getUint16(at),
    h: view.getUint16(at + 2),
    seq: view.getUint32(at + 4),
    key: (bytes[at + 8]! & 1) === 1,
    data: bytes.subarray(at + 9),
  };
}

/**
 * Binary pixel frames skip base64 (+33 %) and a pointless deflate pass over JPEG bytes:
 * [0x50 'P'][version 1][tab length u16][tab UTF-8][width u16][height u16][JPEG bytes].
 */
const PX_BINARY_MAGIC = 0x50;
const PX_BINARY_VERSION = 1;

export function encodePxBinary(tab: TabId, w: number, h: number, jpeg: Uint8Array): Uint8Array {
  const tabBytes = new TextEncoder().encode(tab);
  if (tabBytes.length > 0xffff) throw new RangeError("tab id too long");
  const frame = new Uint8Array(2 + 2 + tabBytes.length + 4 + jpeg.length);
  const view = new DataView(frame.buffer);
  frame[0] = PX_BINARY_MAGIC;
  frame[1] = PX_BINARY_VERSION;
  view.setUint16(2, tabBytes.length);
  frame.set(tabBytes, 4);
  const at = 4 + tabBytes.length;
  view.setUint16(at, Math.max(0, Math.min(0xffff, Math.round(w))));
  view.setUint16(at + 2, Math.max(0, Math.min(0xffff, Math.round(h))));
  frame.set(jpeg, at + 4);
  return frame;
}

/** Returns null for anything that is not a well-formed binary pixel frame. */
export function decodePxBinary(
  buffer: ArrayBuffer | Uint8Array,
): { tab: TabId; w: number; h: number; jpeg: Uint8Array } | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 8 || bytes[0] !== PX_BINARY_MAGIC || bytes[1] !== PX_BINARY_VERSION)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tabLength = view.getUint16(2);
  const at = 4 + tabLength;
  if (bytes.length < at + 4) return null;
  const tab = new TextDecoder().decode(bytes.subarray(4, at));
  return { tab, w: view.getUint16(at), h: view.getUint16(at + 2), jpeg: bytes.subarray(at + 4) };
}
