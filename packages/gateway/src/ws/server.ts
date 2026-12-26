/**
 * WebSocket fan-out server.
 *
 * `ws` with perMessageDeflate, on the upgrade event of Fastify's HTTP server; a viewer joins
 * through TabHub.joinPayload(). A burst's deltas are batched for up to DEFAULT_BATCH_MS; one after
 * a quiet moment goes at once. NEVER JSON.stringify per viewer: serialize once per broadcast
 * (serializeDown) and fan out the result. Authorization runs at upgrade time, never on a first
 * message: `authorizeUpgrade` (viewer-hub.ts checks the login and device cookies, the Origin and
 * the session grant), then `sessionForRequest`, which binds the connection to one session for good.
 */
import {
  decodeResumeCursors,
  tryDecodeUp,
  encodeMsg,
  encodePxBinary,
  encodeVidBinary,
  GATEWAY_STOPPING_CODE,
  IDS_AS_STEPS,
  isPhoneAgent,
  MAX_KNOWN_SHEETS,
  SESSION_ENDED_CODE,
  SHEET_HASH,
  VIEWER_HIDDEN_CODE,
  VIEWER_REPLACED_CODE,
  type Down,
  type ResumeCursor,
  type Up,
} from "@mirror/protocol";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { serializedDown, type TabHub } from "../hub/tabhub";
import { closedBy, viewerLog, type ViewerSpan } from "./viewer-log";
import { ViewerConn, type ReplayCursor, type ViewerConnOpts } from "./viewerconn";

export const DEFAULT_BATCH_MS = 16;
/**
 * How long the first change after a quiet moment waits for those of the same moment. One pointer
 * move changes what it leaves and what it enters: sent at once, the first alone would hold the
 * second back for a whole batch.
 */
const FIRST_BATCH_MS = 1;
/** From this many characters on, a change neither waits for others nor is written out with them. */
const LARGE_DELTA_CHARS = 32 * 1024;
/** How often each viewer connection is pinged, which also keeps a tunnel from idling it out. */
export const KEEPALIVE_MS = 30_000;
const KEEPALIVE_MISSES = 2;
/** How long a viewer has to answer a close before its socket goes. */
const CLOSE_MS = 1_000;
/** Retired connection keys remembered per session. */
export const MAX_RETIRED_KEYS_PER_SESSION = 256;
/**
 * The largest viewer message the gateway reads, after decompression (ws checks the inflated size
 * as it inflates). Viewer messages are input: the largest are a pasted text (`text`) and microphone
 * frames of a few kilobytes. Files go over HTTP.
 */
export const VIEWER_MAX_PAYLOAD = 8 * 1024 * 1024;
/** Past this many delta send times, the ones old enough to make no difference are dropped. */
const DELTA_SEND_TIMES_SWEEP = 256;

interface PendingDelta {
  sessionId: string;
  msg: Extract<Down, { t: "delta" }>;
  alone: boolean;
  timer: NodeJS.Timeout;
}

export class Fanout {
  private readonly viewers = new Map<ViewerConn, string>();
  private readonly pending = new Map<string, PendingDelta>();
  private readonly lastDeltaSentAt = new Map<string, number>();
  /** Sees each snapshot broadcast with its size on the wire, for the operator's log. */
  onSnapshot?: (sessionId: string, msg: Extract<Down, { t: "snapshot" }>, bytes: number) => void;

  constructor(
    private readonly batchMs = DEFAULT_BATCH_MS,
    private readonly sendFirstSoon = true,
  ) {
    if (!Number.isSafeInteger(batchMs) || batchMs < 1) {
      throw new RangeError("batchMs must be a positive safe integer");
    }
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  addViewer(viewer: ViewerConn, sessionId: string): void {
    assertSessionId(sessionId);
    if (this.viewers.has(viewer) && this.viewers.get(viewer) !== sessionId) {
      throw new Error("a viewer cannot change sessions without a new connection");
    }
    // A join payload already includes every event currently buffered by its hubs. Flushing first
    // prevents the new viewer from receiving those same events again when a pending batch fires.
    this.flushScope(sessionId);
    viewer.setBeforeResync(() => this.flushScope(sessionId));
    this.viewers.set(viewer, sessionId);
    viewer.sendJoinPayload();
  }

  removeViewer(viewer: ViewerConn): void {
    if (this.viewers.delete(viewer)) {
      viewer.setBeforeResync(undefined);
      viewer.dispose();
    }
  }

  sessionForViewer(viewer: ViewerConn): string | undefined {
    return this.viewers.get(viewer);
  }

  /** Every message type, including clipboard/download/presence, stays inside this session. */
  publishToSession(sessionId: string, msg: Down): void {
    assertSessionId(sessionId);
    this.publishScoped(sessionId, msg);
  }

  flushSession(sessionId: string): void {
    assertSessionId(sessionId);
    this.flushScope(sessionId);
  }

  private publishScoped(sessionId: string, msg: Down): void {
    const waits =
      msg.t === "delta" &&
      msg.data.length > 0 &&
      (serializedDown(msg)?.length ?? 0) < LARGE_DELTA_CHARS;
    if (!waits) {
      if ("tab" in msg) this.flushTab(sessionId, msg.tab);
      this.broadcastNow(sessionId, msg);
      return;
    }

    const key = deltaKey(sessionId, msg.tab);
    const pending = this.pending.get(key);
    if (
      pending !== undefined &&
      pending.msg.epoch === msg.epoch &&
      msg.seq === pending.msg.seq + pending.msg.data.length
    ) {
      // A lone delta stays the hub's own object, which is already serialized.
      if (pending.alone) pending.msg = { ...pending.msg, data: [...pending.msg.data] };
      pending.alone = false;
      pending.msg.data.push(...msg.data);
      return;
    }

    this.flushTab(sessionId, msg.tab);
    const sinceLastSend = Date.now() - (this.lastDeltaSentAt.get(key) ?? 0);
    const quietWait = this.sendFirstSoon ? FIRST_BATCH_MS : this.batchMs;
    const timer = setTimeout(
      () => this.flushTab(sessionId, msg.tab),
      sinceLastSend >= this.batchMs ? quietWait : this.batchMs - sinceLastSend,
    );
    timer.unref();
    this.pending.set(key, { sessionId, msg, alone: true, timer });
  }

  flushAll(): void {
    for (const key of [...this.pending.keys()]) this.flushPending(key);
  }

  close(): void {
    this.flushAll();
    for (const viewer of this.viewers.keys()) {
      viewer.setBeforeResync(undefined);
      viewer.dispose();
    }
    this.viewers.clear();
  }

  private flushScope(sessionId: string): void {
    for (const [key, pending] of [...this.pending]) {
      if (pending.sessionId === sessionId) this.flushPending(key);
    }
  }

  private flushTab(sessionId: string, tabId: string): void {
    this.flushPending(deltaKey(sessionId, tabId));
  }

  private flushPending(key: string): void {
    const pending = this.pending.get(key);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pending.delete(key);
    this.noteDeltaSent(key);
    this.broadcastNow(pending.sessionId, pending.msg);
  }

  /**
   * A send time older than the batch window means the same as none, so those are dropped once
   * there are many: the map then holds only tabs that sent within the last window.
   */
  private noteDeltaSent(key: string): void {
    const now = Date.now();
    this.lastDeltaSentAt.delete(key);
    this.lastDeltaSentAt.set(key, now);
    if (this.lastDeltaSentAt.size <= DELTA_SEND_TIMES_SWEEP) return;
    for (const [other, at] of this.lastDeltaSentAt) {
      if (now - at < this.batchMs) break;
      this.lastDeltaSentAt.delete(other);
    }
  }

  /** Forget a session's batching state (its pending deltas are sent first). */
  forgetSession(sessionId: string): void {
    this.flushScope(sessionId);
    for (const key of this.lastDeltaSentAt.keys())
      if (key.startsWith(deltaKey(sessionId, ""))) this.lastDeltaSentAt.delete(key);
  }

  /** How many tabs have a remembered delta send time (diagnostics and tests). */
  get trackedDeltaTabs(): number {
    return this.lastDeltaSentAt.size;
  }

  private broadcastNow(sessionId: string, msg: Down): void {
    const serialized = msg.t === "delta" ? serializeLiveDelta(msg) : serializeDown(msg);
    if (msg.t === "snapshot" && this.onSnapshot !== undefined) {
      try {
        this.onSnapshot(
          sessionId,
          msg,
          typeof serialized === "string" ? Buffer.byteLength(serialized) : serialized.byteLength,
        );
      } catch {
        // Logging never stops a broadcast.
      }
    }
    for (const [viewer, viewerSessionId] of this.viewers)
      if (viewerSessionId === sessionId) viewer.send(msg, serialized);
  }
}

/** The viewer messages a session handles; the others are the connection's own. */
export type ViewerUp = Exclude<Up, { t: "ping" | "px-ack" | "visibility" }>;

/** Whether to let it in, or what to tell the page as it is closed. */
type UpgradeAnswer = boolean | { code: number; reason: string };
export type UpgradeGuard = (request: IncomingMessage) => UpgradeAnswer | Promise<UpgradeAnswer>;

export interface WsServerOpts {
  /** Pass Fastify's `fastify.server`; integration retains ownership of the composition root. */
  server: HttpServer;
  /** Resolve the authorized request's immutable SID. Missing SID rejects the upgrade. */
  sessionForRequest: (request: IncomingMessage) => string | undefined;
  /** The hubs a viewer of the session joins; never any other session's. */
  hubsForSession: (sessionId: string) => Iterable<TabHub>;
  path?: string;
  batchMs?: number;
  /** Off to make every delta wait out the batch window. */
  sendFirstDeltaAtOnce?: boolean;
  viewerConn?: ViewerConnOpts;
  /** The hubs keep live trees: a drained viewer gets the tail it lacks, not a whole snapshot. */
  liveTree?: boolean;
  authorizeUpgrade?: UpgradeGuard;
  /** A newer authorized page replaces the prior connection in its SID; legacy defaults false. */
  replaceSessionOnConnect?: boolean;
  /** Reject old keyless viewers before they can replace a newer page; opt-in migration guard. */
  requireConnectionKey?: boolean;
  /** Each viewer message but those the connection itself answers. */
  onUp?: (viewer: ViewerConn, msg: ViewerUp, sessionId: string) => void | Promise<void>;
  /**
   * `resumable` lists the viewer's resume cursors that its hubs can continue from. The join
   * payload resumes exactly the cursors returned here (all of `resumable` when nothing is
   * returned), so whatever this tells the viewer about resumed tabs matches what it receives.
   */
  onConnection?: (
    viewer: ViewerConn,
    request: IncomingMessage,
    sessionId: string,
    resumable: readonly ResumeCursor[],
  ) => readonly ResumeCursor[] | void;
  onDisconnection?: (viewer: ViewerConn, sessionId: string) => void;
  /** The viewer's page was hidden, or is shown again and has to be caught up (`viewer.hidden`). */
  onVisibility?: (viewer: ViewerConn, sessionId: string) => void;
  /**
   * How much longer the connection of a page hidden for `hiddenMs` is kept, asked when it is hidden
   * and again when that time is over: 0 or less closes it.
   */
  keepHiddenFor?: (sessionId: string, phone: boolean, hiddenMs: number) => number;
  /** Where the lines about connections go (viewer-log.ts); the gateway's log. */
  log?: (line: string) => void;
}

export interface WsServer {
  readonly fanout: Fanout;
  readonly webSocketServer: WebSocketServer;
  /** Available during onConnection and cleared on revocation or disconnect. */
  sessionForViewer(viewer: ViewerConn): string | undefined;
  /**
   * Close subscriptions; the page may connect again after any code but SESSION_ENDED_CODE, and
   * hears nothing without one. `why` is for the log.
   */
  closeSession(sessionId: string, code?: number, why?: string): void;
  /** Revoke input/fanout and notify disconnection synchronously before closing the transport. */
  closeViewer(viewer: ViewerConn, code?: number, reason?: string): boolean;
  /** Keep this viewer and revoke the others of its session. Other SIDs are never affected. */
  replaceSession(sessionId: string, keepViewer: ViewerConn): void;
  /**
   * Drop the connection-ordering state of a session that has ended for good (its identifier
   * released), once no viewer of it remains. Returns whether it was forgotten.
   */
  forgetSession(sessionId: string): boolean;
  close(): Promise<void>;
}

/** One connected viewer of a session. */
interface ViewerLink extends ViewerSpan {
  socket: WebSocket;
  /** The page's own key, which it keeps across reconnects. */
  key: string | undefined;
  /** Why the gateway ends it, for the log; absent while it does not. */
  end?: string;
  /** When the hidden page is looked at again, and closed or kept. */
  hiddenTimer?: NodeJS.Timeout;
}

/** Which page a session belongs to when a newer one replaces the last. */
interface SessionOrder {
  /** The newest upgrade that owns the session; an older one that arrives later does not. */
  latestUpgrade: number;
  activeKey?: string | undefined;
  /** Keys of replaced pages, oldest first: a late reconnect of one must not take the session. */
  retiredKeys: Set<string>;
}

export function createWsServer(opts: WsServerOpts): WsServer {
  // Every viewer belongs to one session; there is no broadcast to all hubs.
  if (typeof opts.sessionForRequest !== "function" || typeof opts.hubsForSession !== "function")
    throw new TypeError("sessionForRequest and hubsForSession are required");
  const path = opts.path ?? "/ws";
  const fanout = new Fanout(opts.batchMs, opts.sendFirstDeltaAtOnce ?? true);
  const webSocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: true,
    maxPayload: VIEWER_MAX_PAYLOAD,
  });
  const links = new Map<ViewerConn, ViewerLink>();
  const orders = new Map<string, SessionOrder>();
  const log = viewerLog(opts.log);
  let nextUpgrade = 0;
  const orderOf = (sid: string): SessionOrder => {
    let order = orders.get(sid);
    if (order === undefined)
      orders.set(sid, (order = { latestUpgrade: 0, retiredKeys: new Set() }));
    return order;
  };
  const retireKey = ({ retiredKeys }: SessionOrder, key: string | undefined) => {
    if (key === undefined) return;
    retiredKeys.delete(key);
    retiredKeys.add(key);
    // Every reload retires a key. Replaced pages stop on their terminal close code, so only
    // the most recent ones can still be racing a reconnect; the oldest are dropped first.
    for (const oldest of retiredKeys) {
      if (retiredKeys.size <= MAX_RETIRED_KEYS_PER_SESSION) break;
      retiredKeys.delete(oldest);
    }
  };
  /**
   * Revokes a viewer's subscription and input, at once and only once; its socket is the caller's
   * to close. Undefined when it already was.
   */
  const drop = (viewer: ViewerConn): ViewerLink | undefined => {
    const link = links.get(viewer);
    if (link === undefined) return undefined;
    links.delete(viewer);
    clearTimeout(link.hiddenTimer);
    fanout.removeViewer(viewer);
    viewer.dispose();
    opts.onDisconnection?.(viewer, link.sessionId);
    return link;
  };
  /** Says goodbye, and waits only so long for the other side to say it too. */
  const closeSoon = (socket: WebSocket, code: number, reason: string): void => {
    socket.close(code, reason);
    const deadline = setTimeout(() => socket.terminate(), CLOSE_MS);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
  };
  const closeViewer = (
    viewer: ViewerConn,
    code = VIEWER_REPLACED_CODE,
    reason = "replaced",
    retire = true,
  ): boolean => {
    if (!links.has(viewer)) return false;
    if (
      !Number.isInteger(code) ||
      !(
        (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
        (code >= 3000 && code <= 4999)
      ) ||
      Buffer.byteLength(reason) > 123
    )
      throw new RangeError("Invalid viewer close code or reason");
    // Roles/input ownership must be gone before the replacement's onConnection runs.
    const link = drop(viewer)!;
    if (code !== VIEWER_REPLACED_CODE) link.end ??= reason;
    else link.end ??= retire ? "another page took over" : "the page connected again";
    if (retire && code === VIEWER_REPLACED_CODE) retireKey(orderOf(link.sessionId), link.key);
    closeSoon(link.socket, code, reason);
    return true;
  };
  const setHidden = (viewer: ViewerConn, link: ViewerLink, hidden: boolean): void => {
    if (viewer.hidden === hidden) return;
    // What waits to be sent belongs to the time before: a page shown again is caught up on it.
    fanout.flushSession(link.sessionId);
    viewer.hidden = hidden;
    clearTimeout(link.hiddenTimer);
    link.hiddenAt = hidden ? Date.now() : undefined;
    opts.onVisibility?.(viewer, link.sessionId);
    if (hidden) keepHidden(viewer, link);
  };
  const keepHidden = (viewer: ViewerConn, link: ViewerLink): void => {
    const hiddenMs = Date.now() - link.hiddenAt!;
    const keepMs = opts.keepHiddenFor?.(link.sessionId, link.phone, hiddenMs) ?? 0;
    if (keepMs <= 0) {
      closeViewer(viewer, VIEWER_HIDDEN_CODE, "hidden too long");
      return;
    }
    link.hiddenTimer = setTimeout(() => keepHidden(viewer, link), keepMs);
    link.hiddenTimer.unref();
  };
  const replaceSession = (sid: string, keepViewer: ViewerConn) => {
    assertSessionId(sid);
    const kept = links.get(keepViewer);
    if (kept?.sessionId !== sid)
      throw new Error("replacement viewer does not belong to this session");
    for (const [viewer, link] of [...links])
      if (viewer !== keepViewer && link.sessionId === sid)
        closeViewer(viewer, VIEWER_REPLACED_CODE, "replaced", link.key !== kept.key);
  };

  /** Whether this upgrade owns the session from now on; a replaced page's late one does not. */
  const takesSession = (sessionId: string, upgrade: number, key: string | undefined): boolean => {
    // Old bundles retry even after 4009. They must never advance ownership or join a SID.
    if (opts.requireConnectionKey && key === undefined) return false;
    const order = orderOf(sessionId);
    if (upgrade < order.latestUpgrade || (key !== undefined && order.retiredKeys.has(key))) {
      if (key !== order.activeKey) retireKey(order, key);
      return false;
    }
    order.latestUpgrade = upgrade;
    if (order.activeKey !== key) retireKey(order, order.activeKey);
    order.activeKey = key;
    return true;
  };

  const connect = (
    socket: WebSocket,
    request: IncomingMessage,
    sessionId: string,
    upgrade: number,
  ): void => {
    // A protocol error (an oversized or malformed frame) closes the socket with its own code; an
    // "error" nobody listens to would instead throw and take the whole gateway down.
    socket.on("error", () => undefined);
    const params = new URL(request.url ?? "/", "http://gateway.invalid").searchParams;
    const key = connectionKeyFor(params);
    if (opts.replaceSessionOnConnect && !takesSession(sessionId, upgrade, key)) {
      // Complete the WS handshake so the browser receives a terminal code, not retrying 1006.
      socket.close(VIEWER_REPLACED_CODE, "replaced");
      return;
    }
    const sessionHubs = (): TabHub[] => [...opts.hubsForSession(sessionId)];
    // A reconnecting viewer may continue from its resume cursors, but only on its first join:
    // drain recovery after a stall continues from this connection's own cursors (live tree) or
    // rebuilds from a fresh snapshot (always, without the live tree). Whether it resumes is
    // decided once, here and in onConnection, and nothing between that and the join can change it.
    let resumeCursors: readonly ResumeCursor[] = decodeResumeCursors(params.get("resume")).filter(
      (cursor) =>
        sessionHubs().some(
          (hub) => hub.tabId === cursor.tab && hub.canResume(cursor.epoch, cursor.nextSeq),
        ),
    );
    // Later (drain recovery) with this connection's own cursors when the live tree serves tails:
    // only what the viewer lacks. Every tab is in it, as old viewers expect.
    const joinPayload = (own?: ReadonlyMap<string, ReplayCursor>): Down[] => {
      const cursors = resumeCursors;
      resumeCursors = [];
      return sessionHubs().flatMap((hub) =>
        hub.joinPayload(
          cursors.find((cursor) => cursor.tab === hub.tabId) ??
            (opts.liveTree ? own?.get(hub.tabId) : undefined),
        ),
      );
    };
    /** What waits for a ping's answer, which comes after all that was sent before it. */
    const awaited: { ping: number; then: () => void }[] = [];
    let pings = 0;
    const link: ViewerLink = {
      socket,
      sessionId,
      key,
      phone: isPhoneAgent(request.headers["user-agent"] ?? ""),
      startedAt: Date.now(),
    };
    log.back(sessionId, params.get("lost"));
    const viewer = new ViewerConn(socket, joinPayload, {
      ...opts.viewerConn,
      plainIds: params.get("ids") !== IDS_AS_STEPS,
      knownSheets: knownSheetsFor(params),
      pieces: params.has("pieces"),
      picture: pictureParam(params),
      whenHere(then) {
        awaited.push({ ping: ++pings, then });
        socket.ping(String(pings));
      },
      onSlow: (reason) => (link.end ??= reason),
    });
    links.set(viewer, link);
    /** Ends it for what it sent. */
    const refuse = (code: number, reason: string) => {
      link.end ??= reason;
      socket.close(code, reason);
    };

    socket.on("message", (data, isBinary) => {
      if (!links.has(viewer) || socket.readyState !== socket.OPEN) return;
      if (isBinary) {
        refuse(1003, "text messages only");
        return;
      }
      let msg: Up | null;
      try {
        msg = tryDecodeUp(data.toString());
      } catch {
        refuse(1003, "invalid message");
        return;
      }
      // A page of a newer build may send what this gateway does not know yet. Closing would
      // only make it reconnect and send it again.
      if (msg === null) return;
      if (msg.t === "ping") {
        const pong: Extract<Down, { t: "pong" }> = {
          t: "pong",
          id: msg.id,
          sentTs: msg.sentTs,
          serverTs: Date.now(),
          sent: (socket as unknown as { _socket?: { bytesWritten?: number } })._socket
            ?.bytesWritten,
        };
        viewer.send(pong, encodeMsg(pong));
        return;
      }
      if (msg.t === "visibility") {
        setHidden(viewer, link, msg.hidden === true);
        return;
      }
      if (msg.t === "px-ack") {
        viewer.ackPx(msg.tab, msg.seq);
        return;
      }
      Promise.resolve(opts.onUp?.(viewer, msg, sessionId)).catch(() =>
        refuse(1011, "handler failed"),
      );
    });
    // A tunnel closes a connection that stays quiet for a few minutes, as one to a phone in the
    // background does, and the browser answers protocol pings without the page. One that leaves
    // two unanswered is gone; ending it lets the page hear so and reconnect.
    let unanswered = 0;
    socket.on("pong", (answered) => {
      unanswered = 0;
      // A browser may answer only the newest.
      while (awaited.length > 0 && awaited[0]!.ping <= Number(answered)) awaited.shift()!.then();
    });
    const keepalive = setInterval(() => {
      if (unanswered >= KEEPALIVE_MISSES) {
        link.end ??= "no answer to pings";
        socket.terminate();
        return;
      }
      unanswered += 1;
      if (socket.readyState === socket.OPEN) socket.ping();
    }, KEEPALIVE_MS);
    keepalive.unref();
    socket.once("close", (code, reason) => {
      clearInterval(keepalive);
      drop(viewer);
      log.ended(link, link.end ?? closedBy(code, reason.toString()));
    });
    if (opts.replaceSessionOnConnect) replaceSession(sessionId, viewer);
    const accepted = opts.onConnection?.(viewer, request, sessionId, resumeCursors);
    if (accepted !== undefined) {
      resumeCursors = resumeCursors.filter((cursor) => accepted.includes(cursor));
    }
    // Synchronously after the decision: the hubs cannot have moved on in between.
    if (links.has(viewer)) fanout.addViewer(viewer, sessionId);
  };

  const upgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // The HTTP server no longer watches an upgraded socket, and authorization below is
    // asynchronous: a client that resets meanwhile must not throw out of the process.
    socket.on("error", () => socket.destroy());
    // Null for a target that is no URL ("//"), which anyone can send.
    if (URL.parse(request.url ?? "/", "http://gateway.invalid")?.pathname !== path) {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }
    const order = ++nextUpgrade;
    let sessionId: string | undefined;
    try {
      const allowed = (await opts.authorizeUpgrade?.(request)) ?? true;
      if (typeof allowed === "object") {
        // Complete the handshake first: of one that fails, a browser tells the page nothing.
        webSocketServer.handleUpgrade(request, socket, head, (ws) => {
          ws.on("error", () => undefined);
          ws.close(allowed.code, allowed.reason);
        });
        return;
      }
      if (allowed) {
        sessionId = opts.sessionForRequest(request);
        if (sessionId !== undefined) assertSessionId(sessionId);
      }
    } catch {
      sessionId = undefined;
    }
    if (sessionId === undefined) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }
    const sid = sessionId;
    webSocketServer.handleUpgrade(request, socket, head, (ws) => connect(ws, request, sid, order));
  };

  // Nobody awaits it: what it throws ends this connection, never the process.
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) =>
    void upgrade(request, socket, head).catch(() => socket.destroy());
  opts.server.on("upgrade", onUpgrade);

  return {
    fanout,
    webSocketServer,
    sessionForViewer: (viewer) => links.get(viewer)?.sessionId,
    closeViewer,
    replaceSession,
    closeSession(sessionId, code, why = "session ended") {
      assertSessionId(sessionId);
      if (opts.replaceSessionOnConnect && code === SESSION_ENDED_CODE) {
        const order = orderOf(sessionId);
        order.latestUpgrade = ++nextUpgrade;
        retireKey(order, order.activeKey);
        order.activeKey = undefined;
      }
      const closing = [...links].filter(([, link]) => link.sessionId === sessionId);
      // Remove every old subscription before terminating any transport. Socket close events are
      // asynchronous; the session may have new viewers when those callbacks finally run.
      for (const [viewer] of closing) drop(viewer);
      // No subscriber remains in this SID, so old pending deltas can be discarded immediately.
      fanout.flushSession(sessionId);
      for (const [, link] of closing) {
        link.end ??= why;
        if (code === undefined) link.socket.terminate();
        else closeSoon(link.socket, code, why);
      }
    },
    forgetSession(sessionId) {
      for (const link of links.values()) if (link.sessionId === sessionId) return false;
      orders.delete(sessionId);
      log.forget(sessionId);
      fanout.forgetSession(sessionId);
      return true;
    },
    close: async () => {
      opts.server.off("upgrade", onUpgrade);
      fanout.close();
      for (const viewer of [...links.keys()])
        closeViewer(viewer, GATEWAY_STOPPING_CODE, "the gateway stops");
      for (const client of webSocketServer.clients)
        if (client.readyState === client.OPEN) client.terminate();
      await new Promise<void>((resolve, reject) => {
        webSocketServer.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      orders.clear();
    },
  };
}

/** Pixel frames travel as raw JPEG in a binary frame; every other message as JSON text. */
export function serializeDown(msg: Down): string | Uint8Array {
  if (msg.t === "vid") return encodeVidBinary(msg);
  if (msg.t === "px" && typeof msg.data === "string")
    return encodePxBinary(msg.tab, msg.w, msg.h, Buffer.from(msg.data, "base64"));
  return serializedDown(msg) ?? encodeMsg(msg);
}

/**
 * A live delta, with when it left here: the viewer splits its latency at that point. Added to the
 * text the hub already wrote to count its bytes, rather than writing the whole delta again.
 */
export function serializeLiveDelta(msg: Extract<Down, { t: "delta" }>): string {
  const text = serializedDown(msg) ?? encodeMsg(msg);
  return `${text.slice(0, -1)},"sentAt":${Date.now()}}`;
}

/** Hashes a client holds; a client that omits the parameter gets stylesheets inline. */
function knownSheetsFor(params: URLSearchParams): string[] | undefined {
  const value = params.get("sheets");
  if (value === null) return undefined;
  return value
    .split(",")
    .filter((hash) => SHEET_HASH.test(hash))
    .slice(0, MAX_KNOWN_SHEETS);
}

function pictureParam(params: URLSearchParams): ViewerConnOpts["picture"] {
  const value = params.get("picture");
  return value === "first" || value === "later" ? value : undefined;
}

function connectionKeyFor(params: URLSearchParams): string | undefined {
  const key = params.get("connectionKey");
  return key !== null && /^[A-Za-z0-9_-]{1,128}$/.test(key) ? key : undefined;
}

function assertSessionId(sessionId: string): void {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string");
  }
}

function deltaKey(sessionId: string, tabId: string): string {
  // Neither holds a line break.
  return `${sessionId}\n${tabId}`;
}

function rejectUpgrade(socket: Duplex, status: "401 Unauthorized" | "404 Not Found"): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
