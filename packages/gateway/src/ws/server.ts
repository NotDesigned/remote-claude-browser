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
  MAX_KNOWN_SHEETS,
  SHEET_HASH,
  type Down,
  type ResumeCursor,
  type Up,
} from "@mirror/protocol";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { serializedDown, type TabHub } from "../hub/tabhub";
import {
  ViewerConn,
  type ReplayCursor,
  type ViewerConnOpts,
  type ViewerSocket,
} from "./viewerconn";

export const DEFAULT_BATCH_MS = 16;
export const VIEWER_REPLACED_CODE = 4009;
/** How often each viewer connection is pinged, which also keeps a tunnel from idling it out. */
export const KEEPALIVE_MS = 30_000;
const KEEPALIVE_MISSES = 2;
/** Retired connection keys remembered per session. */
export const MAX_RETIRED_KEYS_PER_SESSION = 256;
/**
 * The largest viewer message the gateway reads, after decompression (ws checks the inflated size
 * as it inflates). Viewer messages are input: the largest are a pasted text or a whole field value
 * (`text`, `value`, `clip`), and microphone frames of a few kilobytes. Files go over HTTP.
 */
export const VIEWER_MAX_PAYLOAD = 8 * 1024 * 1024;
/** Past this many delta send times, the ones old enough to make no difference are dropped. */
const DELTA_SEND_TIMES_SWEEP = 256;

export interface DeltaChaosOptions {
  /** Probability per (delta message, viewer). Production never supplies this option. */
  dropRate: number;
  random?: () => number;
}

export interface DeltaChaosStats {
  deltaMessagesConsidered: number;
  deltaMessagesDropped: number;
  droppedByTab: Readonly<Record<string, number>>;
}

interface PendingDelta {
  sessionId: string;
  msg: Extract<Down, { t: "delta" }>;
  timer: NodeJS.Timeout;
}

export class Fanout {
  private readonly viewers = new Map<ViewerConn, string>();
  private readonly pending = new Map<string, PendingDelta>();
  private readonly lastDeltaSentAt = new Map<string, number>();

  private readonly chaosRandom: () => number;
  private readonly chaosDropRate: number;
  private chaosConsidered = 0;
  /** Sees each snapshot broadcast with its size on the wire, for the operator's log. */
  onSnapshot?: (sessionId: string, msg: Extract<Down, { t: "snapshot" }>, bytes: number) => void;
  private chaosDropped = 0;
  private readonly chaosDroppedByTab = new Map<string, number>();

  constructor(
    private readonly batchMs = DEFAULT_BATCH_MS,
    chaos?: DeltaChaosOptions,
    private readonly sendFirstAtOnce = true,
  ) {
    if (!Number.isSafeInteger(batchMs) || batchMs < 1) {
      throw new RangeError("batchMs must be a positive safe integer");
    }
    this.chaosDropRate = chaos?.dropRate ?? 0;
    if (!Number.isFinite(this.chaosDropRate) || this.chaosDropRate < 0 || this.chaosDropRate > 1) {
      throw new RangeError("delta chaos dropRate must be between 0 and 1");
    }
    this.chaosRandom = chaos?.random ?? Math.random;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  get chaosStats(): DeltaChaosStats {
    return {
      deltaMessagesConsidered: this.chaosConsidered,
      deltaMessagesDropped: this.chaosDropped,
      droppedByTab: Object.fromEntries(this.chaosDroppedByTab),
    };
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
    if (msg.t !== "delta" || msg.data.length === 0) {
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
      pending.msg.data.push(...msg.data);
      return;
    }

    this.flushTab(sessionId, msg.tab);
    // A change after a quiet moment goes out at once; only a burst waits to travel together.
    const sinceLastSend = Date.now() - (this.lastDeltaSentAt.get(key) ?? 0);
    if (this.sendFirstAtOnce && sinceLastSend >= this.batchMs) {
      this.noteDeltaSent(key);
      this.broadcastNow(sessionId, msg);
      return;
    }
    const batched: Extract<Down, { t: "delta" }> = { ...msg, data: [...msg.data] };
    const timer = setTimeout(
      () => this.flushTab(sessionId, msg.tab),
      sinceLastSend >= this.batchMs ? this.batchMs : this.batchMs - sinceLastSend,
    );
    timer.unref();
    this.pending.set(key, { sessionId, msg: batched, timer });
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
      if ((JSON.parse(key) as [string, string])[0] === sessionId) this.lastDeltaSentAt.delete(key);
  }

  /** How many tabs have a remembered delta send time (diagnostics and tests). */
  get trackedDeltaTabs(): number {
    return this.lastDeltaSentAt.size;
  }

  private broadcastNow(sessionId: string, msg: Down): void {
    const serialized = serializeDown(msg);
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
    for (const [viewer, viewerSessionId] of this.viewers) {
      if (viewerSessionId !== sessionId) continue;
      if (msg.t === "delta" && this.chaosDropRate > 0) {
        this.chaosConsidered += 1;
        if (this.chaosRandom() < this.chaosDropRate) {
          this.chaosDropped += 1;
          const key = deltaKey(sessionId, msg.tab);
          this.chaosDroppedByTab.set(key, (this.chaosDroppedByTab.get(key) ?? 0) + 1);
          continue;
        }
      }
      viewer.send(msg, serialized);
    }
  }
}

export type UpgradeGuard = (request: IncomingMessage) => boolean | Promise<boolean>;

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
  /** Test-only application-frame RTT shim; half is applied in each WS direction. */
  simulatedRttMs?: number;
  /** Test-only per-viewer delta loss. Omitted in every production composition. */
  deltaChaos?: DeltaChaosOptions;
  authorizeUpgrade?: UpgradeGuard;
  /** A newer authorized page replaces the prior connection in its SID; legacy defaults false. */
  replaceSessionOnConnect?: boolean;
  /** Reject old keyless viewers before they can replace a newer page; opt-in migration guard. */
  requireConnectionKey?: boolean;
  onUp?: (viewer: ViewerConn, msg: Up, sessionId: string) => void | Promise<void>;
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
}

export interface WsServer {
  readonly fanout: Fanout;
  readonly webSocketServer: WebSocketServer;
  /** Available during onConnection and cleared on revocation or disconnect. */
  sessionForViewer(viewer: ViewerConn): string | undefined;
  /** Close subscriptions; omitting the terminal code keeps this page eligible to reconnect. */
  closeSession(sessionId: string, code?: number): void;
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

export function createWsServer(opts: WsServerOpts): WsServer {
  // Every viewer belongs to one session; there is no broadcast to all hubs.
  if (typeof opts.sessionForRequest !== "function" || typeof opts.hubsForSession !== "function")
    throw new TypeError("sessionForRequest and hubsForSession are required");
  const path = opts.path ?? "/ws";
  const simulatedRttMs = opts.simulatedRttMs ?? 0;
  if (!Number.isSafeInteger(simulatedRttMs) || simulatedRttMs < 0) {
    throw new RangeError("simulatedRttMs must be a non-negative safe integer");
  }
  const oneWayDelayMs = simulatedRttMs / 2;
  const fanout = new Fanout(opts.batchMs, opts.deltaChaos, opts.sendFirstDeltaAtOnce ?? true);
  const webSocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: true,
    maxPayload: VIEWER_MAX_PAYLOAD,
  });
  const authorizedSessions = new WeakMap<IncomingMessage, string>();
  const viewerSessions = new WeakMap<ViewerConn, string>();
  const viewerSockets = new Map<ViewerConn, WebSocket>();
  const viewerKeys = new WeakMap<ViewerConn, string>();
  const disconnected = new WeakSet<ViewerConn>();
  const upgradeOrders = new WeakMap<IncomingMessage, number>();
  const latestUpgrade = new Map<string, number>();
  const activeKeys = new Map<string, string>();
  const retiredKeys = new Map<string, Set<string>>();
  let nextUpgrade = 0;
  function* liveViewerSessions(): Iterable<string | undefined> {
    for (const viewer of viewerSockets.keys()) yield viewerSessions.get(viewer);
  }
  const retireKey = (sid: string, key: string | undefined) => {
    if (!key) return;
    const keys = retiredKeys.get(sid) ?? new Set<string>();
    keys.delete(key);
    keys.add(key);
    // Every reload retires a key. Replaced pages stop on their terminal close code, so only
    // the most recent ones can still be racing a reconnect; the oldest are dropped first.
    for (const oldest of keys) {
      if (keys.size <= MAX_RETIRED_KEYS_PER_SESSION) break;
      keys.delete(oldest);
    }
    retiredKeys.set(sid, keys);
  };
  const notifyDisconnection = (viewer: ViewerConn, sid: string) => {
    if (disconnected.has(viewer)) return;
    disconnected.add(viewer);
    opts.onDisconnection?.(viewer, sid);
  };
  const closeViewer = (
    viewer: ViewerConn,
    code = VIEWER_REPLACED_CODE,
    reason = "replaced",
    retire = true,
  ): boolean => {
    const socket = viewerSockets.get(viewer);
    if (!socket) return false;
    if (
      !Number.isInteger(code) ||
      !(
        (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
        (code >= 3000 && code <= 4999)
      ) ||
      Buffer.byteLength(reason) > 123
    )
      throw new RangeError("Invalid viewer close code or reason");
    const sid = viewerSessions.get(viewer)!;
    viewerSockets.delete(viewer);
    viewerSessions.delete(viewer);
    fanout.removeViewer(viewer);
    viewer.dispose();
    if (retire && code === VIEWER_REPLACED_CODE) retireKey(sid, viewerKeys.get(viewer));
    // Roles/input ownership must be gone before the replacement's onConnection runs.
    notifyDisconnection(viewer, sid);
    socket.close(code, reason);
    const deadline = setTimeout(() => socket.terminate(), 1000);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
    return true;
  };
  const replaceSession = (sid: string, keepViewer: ViewerConn) => {
    assertSessionId(sid);
    if (viewerSessions.get(keepViewer) !== sid || !viewerSockets.has(keepViewer))
      throw new Error("replacement viewer does not belong to this session");
    for (const [viewer] of [...viewerSockets]) {
      if (viewer === keepViewer || viewerSessions.get(viewer) !== sid) continue;
      closeViewer(
        viewer,
        VIEWER_REPLACED_CODE,
        "replaced",
        viewerKeys.get(viewer) !== viewerKeys.get(keepViewer),
      );
    }
  };

  webSocketServer.on("connection", (socket: WebSocket, request: IncomingMessage) => {
    // A protocol error (an oversized or malformed frame) closes the socket with its own code; an
    // "error" nobody listens to would instead throw and take the whole gateway down.
    socket.on("error", () => undefined);
    const sessionId = authorizedSessions.get(request);
    if (sessionId === undefined) {
      socket.close(1008, "session required");
      return;
    }
    const connectionKey = connectionKeyFor(request);
    if (opts.replaceSessionOnConnect) {
      if (opts.requireConnectionKey && connectionKey === undefined) {
        // Old bundles retry even after 4009. They must never advance ownership or join a SID.
        socket.close(VIEWER_REPLACED_CODE, "replaced");
        return;
      }
      const order = upgradeOrders.get(request)!;
      if (
        order < (latestUpgrade.get(sessionId) ?? 0) ||
        (connectionKey !== undefined && retiredKeys.get(sessionId)?.has(connectionKey))
      ) {
        // Complete the WS handshake so the browser receives a terminal code, not retrying 1006.
        if (connectionKey !== activeKeys.get(sessionId)) retireKey(sessionId, connectionKey);
        socket.close(VIEWER_REPLACED_CODE, "replaced");
        return;
      }
      latestUpgrade.set(sessionId, order);
      const oldKey = activeKeys.get(sessionId);
      if (oldKey !== connectionKey) retireKey(sessionId, oldKey);
      if (connectionKey) activeKeys.set(sessionId, connectionKey);
      else activeKeys.delete(sessionId);
    }
    const sessionHubs = (): TabHub[] => [...opts.hubsForSession(sessionId)];
    // A reconnecting viewer may continue from its resume cursors, but only on its first join:
    // drain recovery after a stall continues from this connection's own cursors (live tree) or
    // rebuilds from a fresh snapshot (always, without the live tree). Whether it resumes is
    // decided once, here and in onConnection, and nothing between that and the join can change it.
    let resumeCursors: readonly ResumeCursor[] = resumeCursorsFor(request).filter((cursor) =>
      sessionHubs().some(
        (hub) => hub.tabId === cursor.tab && hub.canResume(cursor.epoch, cursor.nextSeq),
      ),
    );
    // Later (drain recovery) with this connection's own cursors when the live tree serves tails:
    // only what the viewer lacks. Every tab is in it, as old viewers expect.
    const joinPayload = (own?: ReadonlyMap<string, ReplayCursor>): Down[] => {
      const cursors = resumeCursors;
      resumeCursors = [];
      return sessionHubs().flatMap((hub) => {
        const resume =
          cursors.find((cursor) => cursor.tab === hub.tabId) ??
          (opts.liveTree && own?.has(hub.tabId) ? own.get(hub.tabId) : undefined);
        return hub.joinPayload(resume);
      });
    };
    const viewerSocket: ViewerSocket =
      oneWayDelayMs === 0 ? socket : new DelayedViewerSocket(socket, oneWayDelayMs);
    const viewer = new ViewerConn(viewerSocket, joinPayload, {
      ...opts.viewerConn,
      knownSheets: knownSheetsFor(request),
    });
    viewerSessions.set(viewer, sessionId);
    viewerSockets.set(viewer, socket);
    if (connectionKey) viewerKeys.set(viewer, connectionKey);

    socket.on("message", (data, isBinary) => {
      delay(oneWayDelayMs, () => {
        if (!viewerSockets.has(viewer) || socket.readyState !== socket.OPEN) return;
        if (isBinary) {
          socket.close(1003, "text messages only");
          return;
        }
        let msg: Up | null;
        try {
          msg = tryDecodeUp(data.toString());
        } catch {
          socket.close(1003, "invalid message");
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
        if (msg.t === "px-ack") {
          if (typeof msg.tab === "string") viewer.ackPx(msg.tab);
          return;
        }
        Promise.resolve(opts.onUp?.(viewer, msg, sessionId)).catch(() =>
          socket.close(1011, "handler failed"),
        );
      });
    });
    // A tunnel closes a connection that stays quiet for a few minutes, as one to a phone in the
    // background does, and the browser answers protocol pings without the page. One that leaves
    // two unanswered is gone; ending it lets the page hear so and reconnect.
    let unanswered = 0;
    socket.on("pong", () => {
      unanswered = 0;
    });
    const keepalive = setInterval(() => {
      if (unanswered >= KEEPALIVE_MISSES) {
        socket.terminate();
        return;
      }
      unanswered += 1;
      if (socket.readyState === socket.OPEN) socket.ping();
    }, KEEPALIVE_MS);
    keepalive.unref?.();
    socket.once("close", () => {
      clearInterval(keepalive);
      try {
        notifyDisconnection(viewer, sessionId);
      } finally {
        viewerSockets.delete(viewer);
        viewerSessions.delete(viewer);
        fanout.removeViewer(viewer);
      }
    });
    if (opts.replaceSessionOnConnect) replaceSession(sessionId, viewer);
    const accepted = opts.onConnection?.(viewer, request, sessionId, resumeCursors);
    if (accepted !== undefined) {
      resumeCursors = resumeCursors.filter((cursor) => accepted.includes(cursor));
    }
    // Synchronously after the decision: the hubs cannot have moved on in between.
    if (viewerSockets.has(viewer)) fanout.addViewer(viewer, sessionId);
  });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void handleUpgrade(request, socket, head);
  };

  const handleUpgrade = async (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    // The HTTP server no longer watches an upgraded socket, and authorization below is
    // asynchronous: a client that resets meanwhile must not throw out of the process.
    socket.on("error", () => socket.destroy());
    const requestPath = new URL(request.url ?? "/", "http://gateway.invalid").pathname;
    if (requestPath !== path) {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }
    upgradeOrders.set(request, ++nextUpgrade);

    let authorized = true;
    let sessionId: string | undefined;
    try {
      authorized = (await opts.authorizeUpgrade?.(request)) ?? true;
      if (authorized) {
        sessionId = opts.sessionForRequest(request);
        if (sessionId === undefined) authorized = false;
        else assertSessionId(sessionId);
      }
    } catch {
      authorized = false;
    }
    if (!authorized) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    authorizedSessions.set(request, sessionId!);
    webSocketServer.handleUpgrade(request, socket, head, (ws) => {
      webSocketServer.emit("connection", ws, request);
    });
  };

  opts.server.on("upgrade", onUpgrade);

  return {
    fanout,
    webSocketServer,
    sessionForViewer: (viewer) => viewerSessions.get(viewer),
    closeViewer,
    replaceSession,
    closeSession(sessionId, code) {
      assertSessionId(sessionId);
      if (opts.replaceSessionOnConnect && code !== undefined) {
        latestUpgrade.set(sessionId, ++nextUpgrade);
        retireKey(sessionId, activeKeys.get(sessionId));
        activeKeys.delete(sessionId);
      }
      const closing = [...viewerSockets].filter(
        ([viewer]) => viewerSessions.get(viewer) === sessionId,
      );
      // Remove every old subscription before terminating any transport. Socket close events are
      // asynchronous; the slot may already be reused when those callbacks finally run.
      for (const [viewer] of closing) {
        viewerSockets.delete(viewer);
        viewerSessions.delete(viewer);
        fanout.removeViewer(viewer);
        notifyDisconnection(viewer, sessionId);
      }
      // No subscriber remains in this SID, so old pending deltas can be discarded immediately.
      fanout.flushSession(sessionId);
      for (const [, socket] of closing) {
        if (code === undefined) socket.terminate();
        else socket.close(code, "session ended");
      }
    },
    forgetSession(sessionId) {
      for (const viewerSessionId of liveViewerSessions()) {
        if (viewerSessionId === sessionId) return false;
      }
      latestUpgrade.delete(sessionId);
      activeKeys.delete(sessionId);
      retiredKeys.delete(sessionId);
      fanout.forgetSession(sessionId);
      return true;
    },
    close: async () => {
      opts.server.off("upgrade", onUpgrade);
      fanout.close();
      for (const client of webSocketServer.clients) client.terminate();
      await new Promise<void>((resolve, reject) => {
        webSocketServer.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      latestUpgrade.clear();
      activeKeys.clear();
      retiredKeys.clear();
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

/** Resume cursors a reconnecting viewer reported in its WebSocket URL. */
export function resumeCursorsFor(request: IncomingMessage): ResumeCursor[] {
  try {
    return decodeResumeCursors(
      new URL(request.url ?? "/", "http://gateway.invalid").searchParams.get("resume"),
    );
  } catch {
    return [];
  }
}

/** Hashes a client holds; a client that omits the parameter gets stylesheets inline. */
function knownSheetsFor(request: IncomingMessage): string[] | undefined {
  const value = new URL(request.url ?? "/", "http://gateway.invalid").searchParams.get("sheets");
  if (value === null) return undefined;
  return value
    .split(",")
    .filter((hash) => SHEET_HASH.test(hash))
    .slice(0, MAX_KNOWN_SHEETS);
}

function connectionKeyFor(request: IncomingMessage): string | undefined {
  const key = new URL(request.url ?? "/", "http://gateway.invalid").searchParams.get(
    "connectionKey",
  );
  return key !== null && /^[A-Za-z0-9_-]{1,128}$/.test(key) ? key : undefined;
}

function assertSessionId(sessionId: string): void {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string");
  }
}

function deltaKey(sessionId: string, tabId: string): string {
  return JSON.stringify([sessionId, tabId]);
}

class DelayedViewerSocket implements ViewerSocket {
  constructor(
    private readonly socket: WebSocket,
    private readonly delayMs: number,
  ) {}

  get readyState(): number {
    return this.socket.readyState;
  }

  get bufferedAmount(): number {
    return this.socket.bufferedAmount;
  }

  set bufferedAmount(_value: number) {
    // `ws` owns this counter; ViewerSocket keeps it writable only for the fan-out test double.
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  send(data: string | Uint8Array, options?: { compress?: boolean; binary?: boolean }): void {
    delay(this.delayMs, () => {
      if (this.socket.readyState === this.socket.OPEN) this.socket.send(data, options ?? {});
    });
  }
}

function delay(delayMs: number, callback: () => void): void {
  if (delayMs === 0) {
    callback();
    return;
  }
  const timer = setTimeout(callback, delayMs);
  timer.unref();
}

function rejectUpgrade(socket: Duplex, status: "401 Unauthorized" | "404 Not Found"): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
