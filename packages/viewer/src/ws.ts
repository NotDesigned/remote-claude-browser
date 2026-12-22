/**
 * Reconnecting typed WebSocket client.
 *
 * Reconnects offer the current replay cursor; the gateway resumes it or supplies a fresh snapshot.
 * Input and acknowledgements belong to the connection that produced them and are never queued.
 */
import {
  MAX_KNOWN_SHEETS,
  tryDecodeDown,
  decodePxBinary,
  decodeVidBinary,
  encodeMsg,
  resolveSheetRefs,
  SESSION_ENDED_CODE,
  VIEWER_REPLACED_CODE,
  type SocketDown,
  type SocketUp,
} from "@mirror/protocol";
import { forgetAllSheets, forgetSheet, loadStoredSheets, storeSheet } from "./sheet-store";

/** Stylesheets received on this page, kept across reconnects and view switches. */
const knownSheets = new Map<string, string>();
/** Read once per page, before its first connection offers what it holds. */
let storedSheets: Promise<void> | null | undefined;
function readStoredSheets(): Promise<void> | null {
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
  storeSheet(hash, text);
  if (knownSheets.size > MAX_KNOWN_SHEETS) {
    const oldest = knownSheets.keys().next().value!;
    knownSheets.delete(oldest);
    forgetSheet(oldest);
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
  /** A background page disconnects until it is visible again. */
  setVisible(visible: boolean): void;
}

export type GatewayConnectionState = "connecting" | "open" | "closed" | "replaced" | "ended";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: { code?: number }) => void) | null;
  binaryType?: string;
  send(data: string): void;
  close(): void;
}

export interface GatewaySocketOptions {
  /** Called for every state transition. `reconnected` is true after the first successful open. */
  onStateChange?(state: GatewayConnectionState, reconnected: boolean): void;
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
  rttIntervalMs?: number;
  now?: () => number;
  /** Identifies this page instance across reconnects; it grants no access permissions. */
  connectionKey?: string;
  /** Encoded resume cursors for the next (re)connect, or null to request a full rebuild. */
  resumeParam?: () => string | null;
  visible?: boolean;
  /**
   * The message as it goes on the wire, called only for a message that is sent: input sequence
   * numbers (input/input-seq.ts) must have no gaps.
   */
  stamp?(msg: SocketUp): SocketUp;
}

const OPEN = 1;
const CONNECTING = 0;
export const CONNECT_MS = 20_000;
export const RTT_INTERVAL_MS = 5_000;
/**
 * A connection the network dropped without a word, as a phone's does in the background or a
 * tunnel's after a quiet spell, still reads as open and takes what is sent to nowhere. Nothing
 * heard this long after a ping means it is gone. A large snapshot on a slow link also arrives
 * all at once, so each such reconnect soon after another waits twice as long.
 */
export const STALL_MS = 20_000;
/** Back on screen, an answer to a ping this soon says the connection survived. */
export const PROBE_MS = 4_000;
const STALL_MEMORY_MS = 120_000;
/** Reconnects in a row back off to at most this. */
export const RECONNECT_MAX_MS = 10_000;
/** A connection open this long counts as a success, and the next reconnect is quick again. */
export const STABLE_MS = 10_000;

export function connectGateway(
  url: string,
  onDown: (msg: GatewayMessage) => void,
  options: GatewaySocketOptions = {},
): GatewaySocket {
  const makeSocket: (socketUrl: string) => WebSocketLike =
    options.socketFactory ??
    ((socketUrl: string) => new WebSocket(socketUrl) as unknown as WebSocketLike);
  const reconnectDelayMs = options.reconnectDelayMs ?? 500;
  const rttIntervalMs = options.rttIntervalMs ?? RTT_INTERVAL_MS;
  if (!Number.isSafeInteger(rttIntervalMs) || rttIntervalMs < 1) {
    throw new RangeError("rttIntervalMs must be a positive safe integer");
  }
  const now = options.now ?? Date.now;
  const socketUrl = new URL(url);
  socketUrl.searchParams.set(
    "connectionKey",
    options.connectionKey ?? globalThis.crypto.randomUUID(),
  );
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

  const dropSocket = () => {
    const dead = socket;
    socket = null;
    stopMonitoring();
    if (dead === null) return;
    dead.onopen = null;
    dead.onmessage = null;
    dead.onclose = null;
    try {
      dead.close();
    } catch {
      // Recovery must not wait for a dead connection's closing handshake.
    }
  };

  /** Whether the connection has been silent too long, in which case it is given up. */
  const stalled = (ms: number): boolean => {
    if (quietSince === null || now() - quietSince < patience(ms) || socket === null) return false;
    stalls = now() - lastStallAt < STALL_MEMORY_MS ? stalls + 1 : 1;
    lastStallAt = now();
    lost();
    return true;
  };

  const ping = () => {
    if (socket === null) return;
    if (socket.readyState !== OPEN) {
      lost();
      return;
    }
    if (stalled(STALL_MS)) return;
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
    if (at - lastTickAt > 2 * rttIntervalMs) quietSince = null;
    lastTickAt = at;
    ping();
  };

  const notify = (state: GatewayConnectionState) => {
    options.onStateChange?.(state, hasOpened);
  };

  const open = () => {
    if (disposed || !visible || socket !== null) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    notify("connecting");
    const resume = hasOpened ? (options.resumeParam?.() ?? null) : null;
    if (resume === null) socketUrl.searchParams.delete("resume");
    else socketUrl.searchParams.set("resume", resume);
    socketUrl.searchParams.set("sheets", [...knownSheets.keys()].join(","));
    lastSent = null;
    const current = makeSocket(socketUrl.href);
    // Pixel frames arrive as binary JPEG frames; read them as ArrayBuffers, not Blobs.
    current.binaryType = "arraybuffer";
    socket = current;
    connectTimer = setTimeout(() => {
      if (current === socket) lost();
    }, CONNECT_MS);

    current.onopen = () => {
      if (disposed || current !== socket) return;
      const reconnected = hasOpened;
      hasOpened = true;
      openedAt = now();
      stopMonitoring();
      lastTickAt = now();
      rttTimer = setInterval(tick, rttIntervalMs);
      options.onStateChange?.("open", reconnected);
    };

    current.onmessage = (event) => {
      if (disposed || current !== socket) return;
      quietSince = null;
      try {
        const message =
          event.data instanceof ArrayBuffer
            ? pixelFrame(event.data)
            : tryDecodeDown(String(event.data));
        // A newer gateway's new message type: this page has no use for it, and nothing is wrong.
        if (message === null) return;
        if (message.t === "css") {
          rememberSheet(message.hash, message.text);
          return;
        }
        if (message.t === "snapshot") {
          const data = resolveSheetRefs(message.data, (hash) => knownSheets.get(hash));
          if (data === null) {
            // This page lost a sheet the gateway believes it has; start over without any.
            knownSheets.clear();
            forgetAllSheets();
            lost();
            return;
          }
          message.data = data;
        }
        if (message.t === "pong") {
          const sentTs = pendingPings.get(message.id);
          if (sentTs !== undefined && sentTs === message.sentTs) {
            pendingPings.delete(message.id);
            options.onRttSample?.(Math.max(0, now() - message.sentTs));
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

    current.onclose = (event) => {
      if (current !== socket) return;
      if (
        (event?.code === VIEWER_REPLACED_CODE || event?.code === SESSION_ENDED_CODE) &&
        !disposed
      ) {
        dropSocket();
        disposed = true;
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        notify(event.code === SESSION_ENDED_CODE ? "ended" : "replaced");
        return;
      }
      lost();
    };
  };

  /**
   * The connection is gone; try again shortly. Each failure in a row waits twice as long, up to
   * RECONNECT_MAX_MS, with jitter so that a restarted gateway is not met by every page at once.
   * A connection that held for STABLE_MS starts the count over.
   */
  function lost() {
    if (openedAt !== null && now() - openedAt >= STABLE_MS) failures = 0;
    openedAt = null;
    dropSocket();
    if (disposed) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    notify("closed");
    if (!visible) return;
    const ceiling = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2 ** Math.min(failures, 16));
    failures += 1;
    reconnectTimer = setTimeout(open, ceiling / 2 + random() * (ceiling / 2));
  }

  const stored = readStoredSheets();
  if (stored === null) open();
  else void stored.then(open, open);

  return {
    send(msg) {
      if (disposed || socket?.readyState !== OPEN) return false;
      socket.send(encodeMsg(options.stamp?.(msg) ?? msg));
      return true;
    },
    probe() {
      if (disposed || !visible || socket?.readyState === CONNECTING) return;
      // Waiting out a backoff: the page coming back, or the network, is reason to try now.
      if (socket === null) {
        open();
        return;
      }
      if (socket.readyState !== OPEN) {
        lost();
        return;
      }
      if (probeTimer !== null) return;
      ping();
      if (socket === null) return;
      probeTimer = setTimeout(() => {
        probeTimer = null;
        stalled(PROBE_MS);
      }, patience(PROBE_MS));
    },
    reconnect() {
      if (disposed || !visible || socket?.readyState === OPEN) return;
      dropSocket();
      open();
    },
    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      if (visible) {
        open();
      } else {
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        dropSocket();
        notify("closed");
      }
    },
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
