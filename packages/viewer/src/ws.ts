/**
 * Reconnecting typed WebSocket client.
 *
 * Reconnects offer the current replay cursor; the gateway resumes it or supplies a fresh snapshot.
 * Nothing is queued here: what cannot be sent is refused, and input waits in input/input-seq.ts,
 * whose cursors every connection carries.
 */
import {
  CAP_LINK,
  MAX_KNOWN_SHEETS,
  tryDecodeDown,
  decodePxBinary,
  decodeVidBinary,
  encodeMsg,
  GATEWAY_STOPPING_CODE,
  hiddenKeepMs,
  IDS_AS_STEPS,
  isInputUp,
  joinPieces,
  PIECE_SIZE,
  resolveSheetRefs,
  SESSION_ASLEEP_CODE,
  SESSION_ENDED_CODE,
  SESSION_UNAVAILABLE_CODE,
  VIEWER_REPLACED_CODE,
  type SocketDown,
  type SocketUp,
} from "@mirror/protocol";
import { forgetAllSheets, forgetSheet, loadStoredSheets, storeSheet } from "./sheet-store";

/** Stylesheets received on this page, kept across reconnects and view switches. */
const knownSheets = new Map<string, string>();
/**
 * Read once per page, before its first connection offers what it holds. Asked for as the session is,
 * a phone's slow disk is done with it by the time there is one.
 */
let storedSheets: Promise<void> | null | undefined;
export function readStoredSheets(): Promise<void> | null {
  if (storedSheets !== undefined) return storedSheets;
  storedSheets =
    loadStoredSheets()?.then((sheets) => {
      for (const [hash, text] of sheets) {
        if (knownSheets.size < MAX_KNOWN_SHEETS && !knownSheets.has(hash))
          knownSheets.set(hash, text);
        else if (!knownSheets.has(hash)) forgetSheet(hash);
      }
    }) ?? null;
  return storedSheets;
}
function rememberSheet(hash: string, text: string): void {
  knownSheets.delete(hash);
  knownSheets.set(hash, text);
}
/** The text of a stylesheet a snapshot refers to; what is used stays the longest. */
function useSheet(hash: string): string | undefined {
  const text = knownSheets.get(hash);
  if (text !== undefined) rememberSheet(hash, text);
  return text;
}
/**
 * Before a connection, which is told what this page holds. While there is one nothing goes: the
 * gateway does not send again what it has sent, however much that is.
 */
function trimSheets(): void {
  for (const hash of [...knownSheets.keys()].slice(0, -MAX_KNOWN_SHEETS)) {
    knownSheets.delete(hash);
    forgetSheet(hash);
  }
}

/** What the socket passes on: everything but stylesheets, which it keeps and resolves itself. */
export type GatewayMessage = Exclude<SocketDown, { t: "css" }>;

export interface GatewaySocket {
  /** False when the message could not be sent: the socket is connecting, closed or gone. */
  send(msg: SocketUp): boolean;
  close(): void;
  /** The page is on screen again: find out now whether the connection is still alive. */
  probe(): void;
  /**
   * Gives up any attempt in progress or wait before the next one and connects now, for the
   * 「重新连接」 button. Does nothing while connected or in the background.
   */
  reconnect(): void;
  /**
   * A hidden page keeps an open connection for a while (hiddenKeepMs), and says that it is hidden.
   * Without one it does not connect until it is shown.
   */
  setVisible(visible: boolean): void;
  /** A large message is on its way, or has come and is not read yet: some of it is here. */
  readonly receiving: boolean;
  /** Reads what waits for that (GatewaySocketOptions.readLater). */
  read(): void;
}

export type GatewayConnectionState =
  "connecting" | "open" | "closed" | "replaced" | "ended" | "unavailable";
/** The last word on a connection: there is no other after it. */
const OVER: Partial<Record<number, GatewayConnectionState>> = {
  [VIEWER_REPLACED_CODE]: "replaced",
  [SESSION_ENDED_CODE]: "ended",
  [SESSION_UNAVAILABLE_CODE]: "unavailable",
};
/** What the gateway said it closed the connection for, until there is one again. */
export type GatewayAway = "restarting" | "asleep";
const AWAY: Partial<Record<number, GatewayAway>> = {
  [GATEWAY_STOPPING_CODE]: "restarting",
  [SESSION_ASLEEP_CODE]: "asleep",
};

export interface WebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: { code?: number }) => void) | null;
  binaryType?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface GatewaySocketOptions {
  /** Called for every state transition. `reconnected` is true after the first successful open. */
  onStateChange?(state: GatewayConnectionState, reconnected: boolean, away?: GatewayAway): void;
  onProtocolError?(error: Error): void;
  /** The first reconnect's delay; later ones in a row back off from it (see RECONNECT_MAX_MS). */
  reconnectDelayMs?: number;
  /** Jitter source for reconnect delays; tests pin it. */
  random?: () => number;
  socketFactory?(url: string): WebSocketLike;
  /** Recurring application-level WebSocket ping/pong RTT. */
  onRttSample?(rttMs: number): void;
  /** Download speed since the previous ping, measured on the wire by the gateway. */
  onSpeedSample?(bytesPerSecond: number): void;
  now?: () => number;
  /** Identifies this page instance across reconnects; it grants no access permissions. */
  connectionKey?: string;
  /** Encoded resume cursors for the next (re)connect, or null to request a full rebuild. */
  resumeParam?: () => string | null;
  /** The page's picture is what is wanted first: the page itself goes behind it. */
  pictureFirst?: () => boolean;
  /** Encoded cursors of the page's own input, for every connection. */
  inputParam?: () => string;
  visible?: boolean;
  /** A phone keeps a hidden page's connection for a shorter time. */
  phone?: boolean;
  /** The page is hidden, or shown again, on a connection it kept, and is about to say so. */
  onHidden?(hidden: boolean): void;
  /**
   * A whole page has come, which takes this browser a while to read: true for `read` to be called
   * once nobody waits for it. What comes for the page after it waits with it.
   */
  readLater?(): boolean;
}

/** What is said of the page itself, whose messages have to stay in order. */
const isOfPage = (text: string) =>
  /^\{"t":"(?:snapshot|delta|resync|caught-up|subtree)"/.test(text);
/** The page in a new size, which is answered at once. */
const isAnswered = (text: string) =>
  /"reason":"viewport"/.test(text.slice(0, 200) + text.slice(-60));

const OPEN = 1;
const CONNECTING = 0;
export const CONNECT_MS = 20_000;
export const RTT_INTERVAL_MS = 5_000;
/**
 * A connection the network dropped without a word, as a phone's does in the background or a
 * tunnel's after a quiet spell, still reads as open and takes what is sent to nowhere. Nothing
 * heard this long after a ping means it is gone: the gateway says something every 3 s, and a large
 * message comes in pieces (CAP_LINK). Should a link be so slow that this is wrong, the next
 * connection begins the same message anew and is silent from the start: each one given up like that,
 * soon after another, makes the next wait twice as long.
 */
export const STALL_MS = 8_000;
/** From a gateway without CAP_LINK a large message arrives all at once, after a silence. */
export const EARLIER_STALL_MS = 20_000;
/** Someone acts, and the gateway has not been heard for this long: the connection is checked now. */
export const QUIET_MS = 4_000;
/**
 * A check of the connection (the page is back on screen, the network changed, input on a quiet
 * link) wants its answer within four round trips, which allows for one lost packet, or this at
 * least; before any round trip was measured, within PROBE_MAX_MS.
 */
export const PROBE_MIN_MS = 1_000;
export const PROBE_MAX_MS = 4_000;
const STALL_MEMORY_MS = 120_000;
/** Reconnects in a row back off to at most this. */
export const RECONNECT_MAX_MS = 10_000;
/**
 * But for so long the page tries at least this often when it is refused at the door, as while the
 * gateway restarts, or the link breaks again: neither costs anything, unlike a gateway or a page
 * that ends each connection for what it was sent.
 */
export const CHEAP_RETRY_MS = 2_000;
export const CHEAP_RETRY_FOR_MS = 120_000;
/** The first try after a connection that held is made at once, spread over this. */
export const FIRST_RETRY_MS = 100;
/**
 * A connection open this long counts as a success, and the next reconnect is quick again: a page
 * that fails on what it is sent does so before.
 */
export const STABLE_MS = 3_000;

export function connectGateway(
  url: string,
  onDown: (msg: GatewayMessage) => void,
  options: GatewaySocketOptions = {},
): GatewaySocket {
  const makeSocket: (socketUrl: string) => WebSocketLike =
    options.socketFactory ??
    ((socketUrl: string) => new WebSocket(socketUrl) as unknown as WebSocketLike);
  const reconnectDelayMs = options.reconnectDelayMs ?? 500;
  const now = options.now ?? Date.now;
  const socketUrl = new URL(url);
  socketUrl.searchParams.set(
    "connectionKey",
    options.connectionKey ?? globalThis.crypto.randomUUID(),
  );
  socketUrl.searchParams.set("ids", IDS_AS_STEPS);
  socketUrl.searchParams.set("pieces", "1");
  let socket: WebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let rttTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let visible = options.visible ?? true;
  let hasOpened = false;
  let nextPingId = 1;
  const pendingPings = new Map<number, number>();
  let lastSent: { bytes: number; at: number } | null = null;
  /** When the oldest ping not yet followed by anything from the gateway was sent. */
  let quietSince: number | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTickAt = 0;
  let stalls = 0;
  let lastStallAt = Number.NEGATIVE_INFINITY;
  /** Reconnect attempts since the last connection that held. */
  let failures = 0;
  let openedAt: number | null = null;
  /** Since when no connection has held. */
  let troubledSince: number | null = null;
  /** What ended the last connection while the page was in view, and the tries since: for the log. */
  let loss: { why: string; at: number; tries: number } | null = null;
  let hiddenAt: number | null = null;
  let away: GatewayAway | undefined;
  let heardAt = 0;
  let rtt: number | null = null;
  let pieces = joinPieces();
  /** Texts of the page that have come and are not read yet. */
  let unread: string[] = [];
  /** The gateway has CAP_LINK. */
  let silenceIsLoss = false;
  const random = options.random ?? Math.random;
  const patience = (ms: number) =>
    ms * 2 ** Math.min(now() - lastStallAt < STALL_MEMORY_MS ? stalls : 0, 3);

  const stopMonitoring = () => {
    if (connectTimer !== null) clearTimeout(connectTimer);
    connectTimer = null;
    if (rttTimer !== null) clearInterval(rttTimer);
    rttTimer = null;
    if (probeTimer !== null) clearTimeout(probeTimer);
    probeTimer = null;
    pendingPings.clear();
    quietSince = null;
  };

  const dropSocket = (why?: string) => {
    const dead = socket;
    socket = null;
    pieces = joinPieces();
    unread = [];
    silenceIsLoss = false;
    stopMonitoring();
    if (dead === null) return;
    dead.onopen = null;
    dead.onmessage = null;
    dead.onclose = null;
    try {
      dead.close(1000, why);
    } catch {
      // Recovery must not wait for a dead connection's closing handshake.
    }
  };

  /** Whether the connection has been silent too long, in which case it is given up. */
  const stalled = (ms: number, why: string): boolean => {
    if (quietSince === null || now() - quietSince < patience(ms) || socket === null) return false;
    const worked = openedAt !== null && heardAt - openedAt >= STABLE_MS;
    if (worked) stalls = 0;
    else stalls = now() - lastStallAt < STALL_MEMORY_MS ? stalls + 1 : 1;
    lastStallAt = now();
    lost(why);
    return true;
  };

  const ping = () => {
    if (socket === null) return;
    if (socket.readyState !== OPEN) {
      lost("closing");
      return;
    }
    if (stalled(silenceIsLoss ? STALL_MS : EARLIER_STALL_MS, "silent")) return;
    const id = nextPingId++;
    const sentTs = now();
    pendingPings.clear();
    pendingPings.set(id, sentTs);
    quietSince ??= sentTs;
    socket.send(encodeMsg({ t: "ping", id, sentTs }));
  };

  const tick = () => {
    const at = now();
    // A page frozen in the background runs this before the messages that came meanwhile.
    if (at - lastTickAt > 2 * RTT_INTERVAL_MS) quietSince = null;
    lastTickAt = at;
    ping();
  };

  const startTicking = () => {
    lastTickAt = now();
    rttTimer = setInterval(tick, RTT_INTERVAL_MS);
  };

  /** Finds out soon whether the connection is still alive. */
  const check = () => {
    if (probeTimer !== null) return;
    ping();
    if (socket === null) return;
    const answerMs =
      rtt === null ? PROBE_MAX_MS : Math.min(PROBE_MAX_MS, Math.max(PROBE_MIN_MS, 4 * rtt));
    probeTimer = setTimeout(() => {
      probeTimer = null;
      stalled(answerMs, "unanswered");
    }, patience(answerMs));
  };

  const notify = (state: GatewayConnectionState) => {
    options.onStateChange?.(state, hasOpened, away);
  };

  const read = (data: string | ArrayBuffer) => {
    try {
      const message = typeof data === "string" ? tryDecodeDown(data) : pixelFrame(data);
      // A newer gateway's new message type: this page has no use for it, and nothing is wrong.
      if (message === null) return;
      if (message.t === "css") {
        rememberSheet(message.hash, message.text);
        storeSheet(message.hash, message.text);
        return;
      }
      if (message.t === "snapshot") {
        const events = resolveSheetRefs(message.data, useSheet);
        if (events === null) {
          // This page lost a sheet the gateway believes it has; start over without any.
          knownSheets.clear();
          forgetAllSheets();
          lost("sheets");
          return;
        }
        message.data = events;
      }
      if (message.t === "hello") silenceIsLoss = message.caps?.includes(CAP_LINK) ?? false;
      if (message.t === "pong") {
        const sentTs = pendingPings.get(message.id);
        if (sentTs !== undefined && sentTs === message.sentTs) {
          pendingPings.delete(message.id);
          rtt = Math.max(0, now() - message.sentTs);
          options.onRttSample?.(rtt);
          if (typeof message.sent === "number") {
            const previous = lastSent;
            lastSent = { bytes: message.sent, at: message.serverTs };
            const elapsedMs = previous ? message.serverTs - previous.at : 0;
            if (previous && elapsedMs > 0 && message.sent >= previous.bytes)
              options.onSpeedSample?.(((message.sent - previous.bytes) * 1000) / elapsedMs);
          }
        }
      }
      onDown(message);
    } catch (cause) {
      options.onProtocolError?.(
        cause instanceof Error ? cause : new Error("Down message decode failed", { cause }),
      );
    }
  };
  const readAll = () => unread.splice(0).forEach(read);

  const open = () => {
    if (disposed || !visible || socket !== null) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    notify("connecting");
    const resume = hasOpened ? (options.resumeParam?.() ?? null) : null;
    if (resume === null) socketUrl.searchParams.delete("resume");
    else socketUrl.searchParams.set("resume", resume);
    socketUrl.searchParams.set("picture", options.pictureFirst?.() ? "first" : "later");
    if (options.inputParam) socketUrl.searchParams.set("input", options.inputParam());
    trimSheets();
    socketUrl.searchParams.set("sheets", [...knownSheets.keys()].join(","));
    if (loss === null) socketUrl.searchParams.delete("lost");
    else {
      loss.tries += 1;
      socketUrl.searchParams.set("lost", `${loss.why}.${now() - loss.at}.${loss.tries}`);
    }
    lastSent = null;
    const current = makeSocket(socketUrl.href);
    // Pixel frames arrive as binary JPEG frames; read them as ArrayBuffers, not Blobs.
    current.binaryType = "arraybuffer";
    socket = current;
    connectTimer = setTimeout(() => {
      if (current === socket) lost("timeout");
    }, CONNECT_MS);

    current.onopen = () => {
      if (disposed || current !== socket) return;
      const reconnected = hasOpened;
      hasOpened = true;
      openedAt = heardAt = now();
      loss = null;
      away = undefined;
      stopMonitoring();
      startTicking();
      options.onStateChange?.("open", reconnected);
    };

    current.onmessage = (event) => {
      if (disposed || current !== socket) return;
      heardAt = now();
      quietSince = null;
      if (probeTimer !== null) clearTimeout(probeTimer);
      probeTimer = null;
      const data = pieces.add(event.data instanceof ArrayBuffer ? event.data : String(event.data));
      if (data === null) return;
      if (typeof data === "string" && isOfPage(data)) {
        if (unread.length > 0 && isAnswered(data)) readAll();
        const isLater = data.length > PIECE_SIZE && !isAnswered(data) && options.readLater?.();
        if (unread.length > 0 || isLater) return void unread.push(data);
      }
      read(data);
    };

    current.onclose = (event) => {
      if (current !== socket) return;
      const over = OVER[event?.code ?? 0];
      if (over !== undefined && !disposed) {
        dropSocket();
        disposed = true;
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        notify(over);
        return;
      }
      away = AWAY[event?.code ?? 0] ?? away;
      lost(`code-${event?.code ?? 1006}`);
    };
  };

  /**
   * The connection is gone; try again shortly: at once after one that held for STABLE_MS. Each
   * failure in a row waits twice as long, up to RECONNECT_MAX_MS or CHEAP_RETRY_MS, with jitter so
   * that a restarted gateway is not met by every page at once.
   */
  function lost(why: string) {
    const held = openedAt !== null && now() - openedAt >= STABLE_MS;
    const cheap = openedAt === null || why === "code-1006";
    if (openedAt !== null) loss = visible ? { why, at: now(), tries: 0 } : null;
    if (held) troubledSince = null;
    troubledSince ??= now();
    openedAt = null;
    dropSocket(why);
    if (disposed) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    notify("closed");
    if (!visible) return;
    const most =
      cheap && now() - troubledSince < CHEAP_RETRY_FOR_MS ? CHEAP_RETRY_MS : RECONNECT_MAX_MS;
    const ceiling = Math.min(most, reconnectDelayMs * 2 ** Math.min(failures, 16));
    failures = held ? 0 : failures + 1;
    reconnectTimer = setTimeout(
      open,
      held
        ? random() * Math.min(FIRST_RETRY_MS, reconnectDelayMs)
        : ceiling / 2 + random() * (ceiling / 2),
    );
  }

  const stored = readStoredSheets();
  if (stored === null) open();
  else void stored.then(open, open);

  return {
    send(msg) {
      if (disposed || socket?.readyState !== OPEN) return false;
      socket.send(encodeMsg(msg));
      if (visible && silenceIsLoss && isInputUp(msg) && now() - heardAt > QUIET_MS) check();
      return true;
    },
    probe() {
      if (disposed || !visible || socket?.readyState === CONNECTING) return;
      // Waiting out a backoff: the page coming back, or the network, is reason to try now.
      if (socket === null) {
        open();
        return;
      }
      check();
    },
    reconnect() {
      if (disposed || !visible || socket?.readyState === OPEN) return;
      dropSocket();
      open();
    },
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      if (!visible && socket?.readyState === OPEN && silenceIsLoss) {
        stopMonitoring();
        hiddenAt = now();
        options.onHidden?.(true);
        socket.send(encodeMsg({ t: "visibility", hidden: true }));
        return;
      }
      if (!visible) {
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        dropSocket();
        notify("closed");
        return;
      }
      const hiddenMs = hiddenAt === null ? 0 : now() - hiddenAt;
      hiddenAt = troubledSince = null;
      // A page the browser had stopped hears of a connection closed meanwhile only later.
      if (socket !== null && hiddenMs >= hiddenKeepMs(options.phone === true)) {
        dropSocket("hidden");
        notify("closed");
      }
      if (socket === null) {
        open();
        return;
      }
      startTicking();
      // Before the rest: what the page lacks can be large, and its answer comes after it.
      check();
      if (socket === null) return;
      options.onHidden?.(false);
      socket.send(encodeMsg({ t: "visibility", hidden: false }));
    },
    get receiving() {
      return pieces.joining || unread.length > 0;
    },
    read: readAll,
    close() {
      if (disposed) return;
      disposed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      dropSocket();
    },
  };
}

function pixelFrame(buffer: ArrayBuffer): GatewayMessage {
  const video = decodeVidBinary(buffer);
  if (video !== null) return video;
  const frame = decodePxBinary(buffer);
  if (frame === null) throw new Error("Down: unknown binary frame");
  // Moving pictures are JPEG; a still page gets a PNG or WebP that is sharper for text.
  const sharp = frame.jpeg[0] !== 0xff;
  const type = !sharp ? "image/jpeg" : frame.jpeg[0] === 0x89 ? "image/png" : "image/webp";
  return {
    t: "px",
    tab: frame.tab,
    w: frame.w,
    h: frame.h,
    sharp,
    data: new Blob([frame.jpeg as Uint8Array<ArrayBuffer>], { type }),
  };
}
