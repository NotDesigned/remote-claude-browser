/**
 * Per-viewer connection and backpressure handling.
 *
 * Backpressure rule (unit-test with a mock socket): if ws.bufferedAmount > STALL_BYTES, mark
 * the viewer stalled (stop deltas/px); when it drains below RESUME_BYTES, send what it lacks:
 * the deltas it missed when its hubs still have them (live tree), otherwise `resync` + current
 * snapshot. Check bufferedAmount BEFORE send, not after. Slow viewers cost O(1) memory and never
 * affect other viewers. The rule applies to pixel frames too: drop, never queue.
 *
 * Sound is only worth hearing now: it is dropped as soon as the socket has a backlog, long before
 * the stall threshold. A viewer's own catch-up snapshots (typing echo recovery) are rate-limited
 * per tab and wait for the socket to drain instead of piling more snapshots onto it. Messages that
 * cannot be dropped still queue, so a viewer that stays stalled, or whose backlog passes a hard
 * cap, is closed; it reconnects and starts again from a snapshot.
 *
 * A hidden page keeps its connection but gets nothing that has to be seen (UNSEEN). Its place in
 * each tab's stream stays where it was, and the viewer hub catches it up from there once it shows.
 *
 * A viewer that shows the page's picture keeps the page behind it. A whole page is large, and the
 * picture's frames would wait for it on a slow link: it goes piece by piece between them (`waiting`),
 * and no further once another tab is in front. No more waits there than a stalled socket holds: what
 * the page changes beyond that is left out (`missed`), and made up for once the rest has gone.
 */
import { encodeWithInlineSheets, sheetsOf } from "../hub/snapshot-sheets";
import { serializedDown } from "../hub/tabhub";
import {
  decodeDown,
  encodeMsg,
  GIVEN_UP,
  PIECE_SIZE,
  piecesOf,
  type Down,
  type ResumeCursor,
  type TabId,
} from "@mirror/protocol";
import { createVideoFlow } from "./video-flow";

export const STALL_BYTES = 8 * 1024 * 1024;
export const RESUME_BYTES = 1 * 1024 * 1024;
/** Sound waiting behind this much is already late: drop it. */
export const AUDIO_DROP_BYTES = 256 * 1024;
/** Backlog beyond which a viewer is closed at once. */
export const HARD_CAP_BYTES = 64 * 1024 * 1024;
/** A viewer stalled this long without draining is closed. */
export const STALL_CLOSE_MS = 30_000;
/** The shortest time between two of one viewer's own catch-ups for a tab. */
export const CATCH_UP_INTERVAL_MS = 1_000;
/** And between two of an editor alone, which is small: the page has made something else of what is typed. */
export const EDITOR_CATCH_UP_INTERVAL_MS = 100;
/** Close code for a viewer too slow to keep: "try again later". */
export const SLOW_VIEWER_CLOSE_CODE = 1013;
/** Unacknowledged pixel frames allowed per tab; newer frames replace a single waiting one. */
export const PX_MAX_IN_FLIGHT = 2;
/** Without acknowledgements (lost ack, old viewer) resume sending after this long. */
export const PX_ACK_TIMEOUT_MS = 2_000;
/** Of what goes behind a picture, so much is on its way at a time. */
const BEHIND_ON_THE_WAY = 2 * PIECE_SIZE;
/** The first picture, which the page is not to hold up, may not come. */
const FIRST_PICTURE_MS = 3_000;
const WS_OPEN = 1;

export interface ViewerSocket {
  readonly readyState: number;
  bufferedAmount: number;
  /** Binary frames (pixels) are already compressed JPEG; `compress: false` skips deflate. */
  send(data: string | Uint8Array, options?: { compress?: boolean; binary?: boolean }): void;
  close?(code?: number, reason?: string): void;
}

export interface ViewerConnOpts {
  drainPollMs?: number;
  pxAckTimeoutMs?: number;
  now?: () => number;
  /** Stylesheet hashes this client already holds; undefined when it wants them inline. */
  knownSheets?: Iterable<string>;
  /**
   * A page opened before the upgrade (0.9.1 and earlier) reads no ids as steps (node-ids.ts). Until
   * it is reloaded, what has some is read and written again for it.
   */
  plainIds?: boolean;
  /** It takes a large message in pieces (protocol's pieces.ts). */
  pieces?: boolean;
  /**
   * It keeps the page behind its picture, and asks for that at once (`first`) or not yet. A page
   * opened before the upgrade (0.19.0 and earlier) does not: until it is reloaded, the whole page
   * comes when its picture ends. Nor can it put a text together that comes with pieces of a picture in
   * between, so nothing it is sent waits.
   */
  picture?: "first" | "later";
  /** Calls back once what was sent so far has come. */
  whenHere?: (callback: () => void) => void;
  catchUpIntervalMs?: number;
  stallCloseMs?: number;
  /** It is closed for being too slow: what was the matter. */
  onSlow?: (reason: string) => void;
}

/**
 * What a hidden page is not sent: the page, its picture and the numbers beside them, and what was
 * copied, as a browser lets only the page in view write to the clipboard.
 */
const UNSEEN: ReadonlySet<Down["t"]> = new Set([
  "snapshot",
  "delta",
  "resync",
  "caught-up",
  "subtree",
  "px",
  "vid",
  "vid-cfg",
  "px-stats",
  "server-status",
  "clip",
] satisfies Down["t"][]);

/** The page itself, whose messages have to come in order. */
const PAGE: ReadonlySet<Down["t"] | "css"> = new Set([
  "css",
  "snapshot",
  "delta",
  "resync",
  "caught-up",
  "subtree",
] satisfies (Down["t"] | "css")[]);

type PxMsg = Extract<Down, { t: "px" }>;
type SnapshotDown = Extract<Down, { t: "snapshot" }>;
/** JSON text, or a binary pixel frame. */
export type Serialized = string | Uint8Array;

interface PxFlow {
  inFlight: number;
  lastSentAt: number;
  waiting?: { msg: PxMsg; serialized: Serialized };
  timer?: NodeJS.Timeout;
}

export interface ReplayCursor {
  epoch: number;
  nextSeq: number;
}

export class ViewerConn {
  private readonly cursors = new Map<TabId, ReplayCursor>();
  /** The replays this viewer says it still holds (`held`, with the live tree). */
  private readonly held = new Map<TabId, ReplayCursor>();
  private readonly drainPollMs: number;
  private drainTimer: NodeJS.Timeout | null = null;
  private readonly knownSheets: Set<string> | undefined;
  private readonly plainIds: boolean;
  private readonly pieces: boolean;
  private stalled = false;
  private hiddenNow = false;
  private disposed = false;
  private beforeResync: (() => void) | undefined;
  private readonly pxFlows = new Map<TabId, PxFlow>();
  private readonly videoFlows = new Map<TabId, ReturnType<typeof createVideoFlow>>();
  private readonly pxAckTimeoutMs: number;
  private readonly now: () => number;
  private readonly catchUpIntervalMs: number;
  private readonly editorIntervalMs: number;
  private readonly stallCloseMs: number;
  private readonly onSlow: ViewerConnOpts["onSlow"];
  private readonly keepsPage: boolean;
  private readonly whenHere: ViewerConnOpts["whenHere"];
  /** It shows a picture, or is about to. */
  private pictured: boolean;
  private picturedTab: TabId | undefined;
  /** Until its first picture is on its way, the page waits for that. */
  private firstPicture: NodeJS.Timeout | undefined;
  /** What goes behind the picture, in pieces, and whose page it is: a text begun is not to be cut by another. */
  private waiting: { piece: Serialized; tab: TabId | undefined; more: boolean }[] = [];
  /** Some of the text whose rest is next in there has gone. */
  private begun = false;
  /** The tab whose changes were left out, as too much waits. */
  private missed: TabId | undefined;
  private onTheWay = 0;
  private stalledAt = 0;
  /** When the last one of a tab was sent, and whether it had all of the page. */
  private readonly lastCatchUp = new Map<TabId, { at: number; isWhole: boolean }>();
  private readonly pendingCatchUps = new Map<
    TabId,
    { payload: () => readonly Down[]; timer: NodeJS.Timeout; holds: boolean }
  >();

  constructor(
    readonly socket: ViewerSocket,
    /** Every tab's catch-up; with cursors, a tab this connection is in step with gets its tail. */
    private readonly getJoinPayload: (cursors?: ReadonlyMap<TabId, ReplayCursor>) => Down[],
    opts: ViewerConnOpts = {},
  ) {
    this.drainPollMs = opts.drainPollMs ?? 30;
    if (!Number.isSafeInteger(this.drainPollMs) || this.drainPollMs < 1) {
      throw new RangeError("drainPollMs must be a positive safe integer");
    }
    this.pxAckTimeoutMs = opts.pxAckTimeoutMs ?? PX_ACK_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    this.catchUpIntervalMs = opts.catchUpIntervalMs ?? CATCH_UP_INTERVAL_MS;
    this.editorIntervalMs = Math.min(this.catchUpIntervalMs, EDITOR_CATCH_UP_INTERVAL_MS);
    this.stallCloseMs = opts.stallCloseMs ?? STALL_CLOSE_MS;
    this.plainIds = opts.plainIds ?? false;
    this.onSlow = opts.onSlow;
    this.knownSheets = opts.knownSheets ? new Set(opts.knownSheets) : undefined;
    this.pieces = opts.pieces ?? false;
    this.whenHere = opts.whenHere;
    this.keepsPage = opts.picture !== undefined;
    this.pictured = opts.picture === "first";
    if (this.pictured)
      this.firstPicture = setTimeout(() => {
        this.pictured = false;
        this.pictureCame();
      }, FIRST_PICTURE_MS).unref();
  }

  get isStalled(): boolean {
    return this.stalled;
  }

  /** The page is hidden (`visibility`). */
  get hidden(): boolean {
    return this.hiddenNow;
  }

  set hidden(hidden: boolean) {
    this.hiddenNow = hidden;
    if (!hidden) return;
    for (const tab of [...this.pxFlows.keys()]) this.resetPx(tab);
    for (const tab of [...this.pendingCatchUps.keys()]) this.missesTab(tab);
  }

  /** A catch-up that a hidden page asked for: its copy of the tab is not one to continue. */
  private missesTab(tab: TabId): void {
    this.cancelCatchUp(tab);
    this.cursors.set(tab, { epoch: -1, nextSeq: 0 });
  }

  /** Fanout installs this to end any in-flight batch before a drain recovery snapshots state. */
  setBeforeResync(cb: (() => void) | undefined): void {
    this.beforeResync = cb;
  }

  /** Send a message already serialized once by the fan-out broadcaster. */
  send(msg: Down, serialized: Serialized): boolean {
    if (!this.isOpen()) return false;
    if (this.hidden && UNSEEN.has(msg.t)) return false;
    if (this.missesPage(msg)) return false;
    if (msg.t === "delta" && this.wasAlreadyReplayed(msg)) return false;
    // The catch-up waiting for this tab is built when it is sent and covers these; sent now, they
    // would reach the viewer before it, and the catch-up would then go back in time. An editor's
    // catch-up is built from what was sent, and the viewer keeps applying them meanwhile.
    if (msg.t === "delta" && this.pendingCatchUps.get(msg.tab)?.holds === true) return false;
    if (this.overHardCap()) return false;
    if (msg.t === "audio" && (this.stalled || this.socket.bufferedAmount > AUDIO_DROP_BYTES))
      return false;

    if (isDroppable(msg) && this.socket.bufferedAmount > STALL_BYTES) {
      this.markStalled();
      return false;
    }
    if (this.stalled && isDroppable(msg)) return false;
    if (msg.t === "delta" && (this.missed === msg.tab || this.waitingSize() > STALL_BYTES)) {
      this.missed = msg.tab;
      return false;
    }
    if (msg.t === "px") return this.sendPx(msg, serialized);
    if (msg.t === "mode" || msg.t === "resync") this.resetPx(msg.tab);
    if (msg.t === "vid") this.videoFlow(msg.tab).sent(msg.seq);

    if (msg.t === "tabs") this.leaveOthers(msg.tabs.find(({ active }) => active)?.id);
    this.write(
      msg.t === "snapshot" ? this.snapshotFrame(msg, serialized) : serialized,
      msg.t,
      "tab" in msg ? msg.tab : undefined,
    );
    this.advanceCursor(msg);
    if (msg.t === "vid") this.pictureCame();
    if (msg.t === "mode") this.modeSaid(msg);
    return true;
  }

  /**
   * Whether it is something of the page whose picture is shown, for a viewer that does not keep that
   * behind it. A new size is not: the viewer answers for it.
   */
  private missesPage(msg: Down): boolean {
    if (this.keepsPage || !PAGE.has(msg.t) || !("tab" in msg) || msg.tab !== this.picturedTab)
      return false;
    return msg.t !== "snapshot" || msg.reason !== "viewport";
  }

  private modeSaid({ tab, mode }: Extract<Down, { t: "mode" }>): void {
    // One that asks for its picture first is told of the mode before that.
    if (this.firstPicture !== undefined && mode === "dom") return;
    const ends = this.pictured && mode === "dom";
    this.pictured = mode === "px";
    this.picturedTab = this.pictured ? tab : undefined;
    this.sendWaiting();
    if (ends && !this.keepsPage) this.sendCatchUp(this.getJoinPayload());
  }

  /** A viewer takes nothing in of the page of a tab that it does not show, however much is on its way. */
  private leaveOthers(active: TabId | undefined): void {
    if (this.missed !== active) this.missed = undefined;
    const isLeft = ({ tab }: { tab: TabId | undefined }) => tab !== undefined && tab !== active;
    const [next] = this.waiting;
    if (next === undefined) return;
    if (this.begun && isLeft(next)) {
      this.put(GIVEN_UP);
      this.begun = false;
    }
    this.waiting = this.waiting.filter((one) => !isLeft(one));
  }

  private pictureCame(): void {
    if (this.firstPicture === undefined) return;
    clearTimeout(this.firstPicture);
    this.firstPicture = undefined;
    this.sendWaiting();
  }

  /** Sends the stylesheets this client lacks, then returns the snapshot frame that refers to them. */
  private snapshotFrame(msg: SnapshotDown, serialized?: Serialized): Serialized {
    const sheets = sheetsOf(msg);
    if (!sheets) return serialized ?? encodeMsg(msg);
    if (!this.knownSheets) return encodeWithInlineSheets(msg);
    for (const [hash, text] of sheets) {
      if (this.knownSheets.has(hash)) continue;
      this.knownSheets.add(hash);
      this.write(encodeMsg({ t: "css", hash, text }), "css");
    }
    return serialized ?? encodeMsg(msg);
  }

  /** Initial join and drain recovery share the hub's canonical resync path. */
  sendJoinPayload(): void {
    if (!this.isOpen()) return;
    this.sendCatchUp(this.getJoinPayload());
  }

  /**
   * One tab's join payload for this viewer alone, which rebuilds it from the hub's cached state.
   * The fan-out must have flushed its pending batch first, as for a join.
   */
  sendCatchUp(payload: readonly Down[]): void {
    if (!this.isOpen()) return;
    for (const msg of payload) {
      if (this.missesPage(msg)) continue;
      this.write(
        msg.t === "snapshot"
          ? this.snapshotFrame(msg, serializedDown(msg))
          : (serializedDown(msg) ?? encodeMsg(msg)),
        msg.t,
        "tab" in msg ? msg.tab : undefined,
      );
      this.advanceCursor(msg);
    }
  }

  /** What this connection has sent of `tab`: the next seq of its epoch, if any. */
  cursorFor(tab: TabId): ReplayCursor | undefined {
    return this.cursors.get(tab);
  }

  /** The viewer's `held` replays; they replace what it said before. */
  setHeld(cursors: readonly ResumeCursor[]): void {
    this.held.clear();
    for (const cursor of cursors)
      this.held.set(cursor.tab, { epoch: cursor.epoch, nextSeq: cursor.nextSeq });
  }

  /**
   * A replay of `tab` that the viewer holds, also from before this connection: whether the hub can
   * continue it, the hub says. One further along than what was sent here is a mistake.
   */
  heldCursor(tab: TabId): ReplayCursor | undefined {
    const held = this.held.get(tab);
    const sent = this.cursors.get(tab);
    if (held === undefined || sent === undefined) return held;
    if (held.epoch !== sent.epoch || held.nextSeq > sent.nextSeq) return undefined;
    return held;
  }

  /** Whether a catch-up can be sent now (not stalled, not closed). */
  get canCatchUp(): boolean {
    return this.isOpen() && !this.stalled && !this.hidden;
  }

  /** Forgets a coalesced catch-up for `tab`: one that covers it is being sent now. */
  cancelCatchUp(tab: TabId): void {
    const pending = this.pendingCatchUps.get(tab);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pendingCatchUps.delete(tab);
  }

  /**
   * This viewer's own catch-up for one tab, built when it is sent. Catch-ups closer together than
   * the interval, or asked for while the socket still has a backlog, are coalesced into one that
   * goes once both allow; a stalled viewer gets its whole join payload when it drains instead.
   * While one waits, the tab's deltas wait with it, unless it is an editor's (`editor`: built
   * from what this connection has sent, for a viewer that keeps applying the stream; the person
   * is typing, and the page in view must not stand still for the interval).
   */
  requestCatchUp(tab: TabId, payload: () => readonly Down[], editor = false): void {
    if (!this.isOpen() || this.stalled) return;
    if (this.hidden) {
      this.missesTab(tab);
      return;
    }
    if (this.socket.bufferedAmount > STALL_BYTES) {
      this.markStalled();
      return;
    }
    const pending = this.pendingCatchUps.get(tab);
    if (pending !== undefined) {
      pending.payload = payload;
      pending.holds ||= !editor;
      return;
    }
    const last = this.lastCatchUp.get(tab);
    const interval =
      editor && last?.isWhole === false ? this.editorIntervalMs : this.catchUpIntervalMs;
    const wait = (last?.at ?? Number.NEGATIVE_INFINITY) + interval;
    const delay = Math.max(
      wait - this.now(),
      this.socket.bufferedAmount >= RESUME_BYTES ? this.drainPollMs : 0,
    );
    if (delay <= 0) {
      this.sendOwnCatchUp(tab, payload());
      return;
    }
    const timer = setTimeout(() => {
      const current = this.pendingCatchUps.get(tab);
      if (current?.timer !== timer) return;
      if (!this.isOpen() || this.stalled) {
        this.pendingCatchUps.delete(tab);
        return;
      }
      if (this.socket.bufferedAmount >= RESUME_BYTES || this.now() < wait) {
        this.pendingCatchUps.delete(tab);
        this.requestCatchUp(tab, current.payload, !current.holds);
        return;
      }
      // As for a join: the fan-out's pending batch goes first, so it is not sent twice. The tab's
      // deltas in it are still held back when the catch-up covers them: sent now, they would reach
      // the viewer ahead of it, past the ones held back before (a gap it can only rebuild from).
      this.beforeResync?.();
      if (this.pendingCatchUps.get(tab)?.timer !== timer) return;
      this.pendingCatchUps.delete(tab);
      this.sendOwnCatchUp(tab, current.payload());
    }, delay);
    timer.unref?.();
    this.pendingCatchUps.set(tab, { payload, timer, holds: !editor });
  }

  private sendOwnCatchUp(tab: TabId, payload: readonly Down[]): void {
    const isWhole = payload.some(({ t }) => t === "snapshot");
    this.lastCatchUp.set(tab, { at: this.now(), isWhole });
    this.sendCatchUp(payload);
  }

  /** Whether the viewer is behind with the video it is sent, for frames that wait on their way. */
  get videoBehind(): boolean {
    return [...this.videoFlows.values()].some((flow) => flow.behind());
  }

  /**
   * The viewer received a pixel frame for `tab`; release one slot and send the newest waiting. With
   * `seq`, it was one of the video's.
   */
  ackPx(tab: TabId, seq?: number): void {
    if (seq !== undefined) {
      this.videoFlows.get(tab)?.came(seq);
      return;
    }
    const flow = this.pxFlows.get(tab);
    if (flow === undefined) return;
    flow.inFlight = Math.max(0, flow.inFlight - 1);
    this.flushPx(tab, flow);
  }

  dispose(): void {
    this.disposed = true;
    for (const tab of [...this.pxFlows.keys()]) this.resetPx(tab);
    for (const { timer } of this.pendingCatchUps.values()) clearTimeout(timer);
    this.pendingCatchUps.clear();
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    clearTimeout(this.firstPicture);
    this.waiting = [];
  }

  private videoFlow(tab: TabId): ReturnType<typeof createVideoFlow> {
    let flow = this.videoFlows.get(tab);
    if (flow === undefined) this.videoFlows.set(tab, (flow = createVideoFlow(this.now)));
    return flow;
  }

  private sendPx(msg: PxMsg, serialized: Serialized): boolean {
    let flow = this.pxFlows.get(msg.tab);
    if (flow === undefined) {
      flow = { inFlight: 0, lastSentAt: 0 };
      this.pxFlows.set(msg.tab, flow);
    }
    if (this.pxSlotAvailable(flow)) {
      this.writePx(flow, serialized);
      return true;
    }
    // Only the newest picture matters; replace any frame that is still waiting.
    flow.waiting = { msg, serialized };
    this.schedulePxTimeout(msg.tab, flow);
    return false;
  }

  private pxSlotAvailable(flow: PxFlow): boolean {
    if (flow.inFlight < PX_MAX_IN_FLIGHT) return true;
    if (this.now() - flow.lastSentAt < this.pxAckTimeoutMs) return false;
    flow.inFlight = 0;
    return true;
  }

  private writePx(flow: PxFlow, serialized: Serialized): void {
    flow.inFlight++;
    flow.lastSentAt = this.now();
    this.write(serialized, "px");
    this.pictureCame();
  }

  private flushPx(tab: TabId, flow: PxFlow): void {
    if (flow.waiting === undefined || !this.isOpen()) return;
    if (this.stalled) {
      flow.waiting = undefined;
      return;
    }
    if (!this.pxSlotAvailable(flow)) {
      this.schedulePxTimeout(tab, flow);
      return;
    }
    const { serialized } = flow.waiting;
    flow.waiting = undefined;
    if (flow.timer !== undefined) clearTimeout(flow.timer);
    flow.timer = undefined;
    this.writePx(flow, serialized);
  }

  /** A static page produces no further frames, so a waiting frame must not wait for one. */
  private schedulePxTimeout(tab: TabId, flow: PxFlow): void {
    if (flow.timer !== undefined || this.disposed) return;
    const delay = Math.max(1, flow.lastSentAt + this.pxAckTimeoutMs - this.now());
    flow.timer = setTimeout(() => {
      flow.timer = undefined;
      if (this.pxFlows.get(tab) === flow) this.flushPx(tab, flow);
    }, delay);
    flow.timer.unref?.();
  }

  private resetPx(tab: TabId): void {
    const flow = this.pxFlows.get(tab);
    if (flow?.timer !== undefined) clearTimeout(flow.timer);
    this.pxFlows.delete(tab);
    this.videoFlows.delete(tab);
  }

  private write(serialized: Serialized, kind: Down["t"] | "css", tab?: TabId): void {
    const whole =
      this.plainIds && typeof serialized === "string" && serialized.includes('"steps":1')
        ? JSON.stringify(decodeDown(serialized))
        : serialized;
    const pieces = this.pieces ? piecesOf(whole) : [whole];
    const large = pieces.length > 1;
    const waits =
      this.waiting.length > 0
        ? PAGE.has(kind) || (large && typeof whole === "string")
        : this.pictured && this.keepsPage && large && PAGE.has(kind) && this.whenHere !== undefined;
    if (!waits) return pieces.forEach((piece) => this.put(piece));
    const last = pieces.length - 1;
    this.waiting.push(...pieces.map((piece, at) => ({ piece, tab, more: at < last })));
    this.sendWaiting();
  }

  private put(message: Serialized): void {
    if (typeof message === "string") this.socket.send(message);
    else this.socket.send(message, { compress: false, binary: true });
  }

  private waitingSize(): number {
    return this.waiting.reduce((size, { piece }) => size + piece.length, 0);
  }

  /** What waits goes as there is room for it beside a picture, or at once without one. */
  private sendWaiting(): void {
    /** Sent, and not asked yet whether it has come. */
    let sent = 0;
    const askFor = () => {
      const size = sent;
      sent = 0;
      this.onTheWay += size;
      this.whenHere!(() => {
        this.onTheWay -= size;
        this.sendWaiting();
      });
    };
    const room = () =>
      !this.pictured ||
      (this.firstPicture === undefined && this.onTheWay + sent < BEHIND_ON_THE_WAY);
    while (this.waiting.length > 0 && this.isOpen() && room()) {
      const { piece, more } = this.waiting.shift()!;
      this.put(piece);
      this.begun = more;
      if (this.pictured) sent += piece.length;
      if (sent >= PIECE_SIZE) askFor();
    }
    if (sent > 0) askFor();
    if (this.missed === undefined || this.waiting.length > 0 || this.drainTimer !== null) return;
    this.stalledAt = this.now();
    this.scheduleDrainCheck();
  }

  private markStalled(): void {
    if (this.stalled) return;
    this.stalled = true;
    this.stalledAt = this.now();
    this.scheduleDrainCheck();
  }

  private scheduleDrainCheck(): void {
    if (this.disposed || this.drainTimer !== null) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      if (!this.isOpen()) return;
      if (this.socket.bufferedAmount >= RESUME_BYTES) {
        if (this.overHardCap()) return;
        if (this.now() - this.stalledAt >= this.stallCloseMs) {
          this.closeSlow("viewer stalled");
          return;
        }
        this.scheduleDrainCheck();
        return;
      }
      // What it missed was of a tab that it has left since.
      if (!this.stalled && this.missed === undefined) return;

      // Keep `stalled` (or `missed`) during the flush: this connection drops the pending tail while its
      // healthy peers receive it, then gets that same tail exactly once from joinPayload(). The
      // deltas it dropped never advanced its cursors, so a hub that still has them sends only
      // those (a short stall), and one that does not, its current state.
      this.beforeResync?.();
      this.stalled = false;
      this.missed = undefined;
      if (this.canCatchUp) this.sendCatchUp(this.getJoinPayload(this.cursors));
    }, this.drainPollMs);
    this.drainTimer.unref();
  }

  /** Closes a viewer whose backlog passed the hard cap; true when it did. */
  private overHardCap(): boolean {
    if (this.socket.bufferedAmount <= HARD_CAP_BYTES) return false;
    this.closeSlow("viewer backlog too large");
    return true;
  }

  private closeSlow(reason: string): void {
    if (this.disposed) return;
    this.dispose();
    this.onSlow?.(reason);
    try {
      this.socket.close?.(SLOW_VIEWER_CLOSE_CODE, reason);
    } catch {
      // Already closing.
    }
  }

  private wasAlreadyReplayed(msg: Extract<Down, { t: "delta" }>): boolean {
    const cursor = this.cursors.get(msg.tab);
    return (
      cursor !== undefined &&
      cursor.epoch === msg.epoch &&
      msg.seq + msg.data.length <= cursor.nextSeq
    );
  }

  private advanceCursor(msg: Down): void {
    if (msg.t === "snapshot" || msg.t === "caught-up") {
      this.cursors.set(msg.tab, { epoch: msg.epoch, nextSeq: msg.seq + 1 });
    } else if (msg.t === "delta") {
      this.cursors.set(msg.tab, { epoch: msg.epoch, nextSeq: msg.seq + msg.data.length });
    } else if (msg.t === "resync") {
      this.cursors.delete(msg.tab);
    }
  }

  private isOpen(): boolean {
    return !this.disposed && this.socket.readyState === WS_OPEN;
  }
}

function isDroppable(msg: Down): boolean {
  return msg.t === "delta" || msg.t === "px" || msg.t === "vid";
}
