// A slow, jittery link between an in-process gateway and its viewers, for the input smokes.
//
// Each frame in each direction is held for RTT/2 ± jitter, never overtaking an earlier one (a
// WebSocket is ordered), and now and then the whole direction stalls for 200–600 ms, as a phone's
// link does (head-of-line blocking). With everything 0 (the default), frames pass at once, as
// without it.
//
//   SMOKE_RTT_MS      round trip added, split evenly between the directions
//   SMOKE_JITTER_MS   ± this much on each frame's one-way delay (RTT/5 when SMOKE_LOSS_RATE is
//                     set and this is not)
//   SMOKE_STALL_RATE  chance per frame of a 200–600 ms stall
//   SMOKE_LOSS_RATE   chance per frame that a packet of it is lost. TCP delivers in order, so a
//                     loss is not a missing frame but a head-of-line stall of its direction until
//                     the retransmission, one RTO of max(200 ms, 2 RTT) plus jitter later.
import { connect, createServer, type Socket } from "node:net";

export interface SlowLinkConfig {
  rttMs: number;
  jitterMs: number;
  stallRate: number;
  lossRate: number;
  /** Every so many pieces of a direction stall for so long: the same each time, unlike stallRate's. */
  stalls?: { every: number; ms: number };
  /** Round trips of a new connection before its first byte: TCP's and TLS 1.3's are 2. */
  handshakes?: number;
  /** What slowProxy's link carries towards the viewer in a millisecond; unset or 0 for no limit. */
  bytesPerMs?: number;
}

export function slowLinkConfig(env: Record<string, string | undefined> = process.env) {
  const number = (name: string) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return 0;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number >= 0`);
    return value;
  };
  const rttMs = number("SMOKE_RTT_MS");
  const lossRate = number("SMOKE_LOSS_RATE");
  if (lossRate > 1) throw new Error("SMOKE_LOSS_RATE must be at most 1");
  const jitterSet = env.SMOKE_JITTER_MS !== undefined && env.SMOKE_JITTER_MS !== "";
  return {
    rttMs,
    jitterMs: jitterSet || lossRate === 0 ? number("SMOKE_JITTER_MS") : rttMs / 5,
    stallRate: number("SMOKE_STALL_RATE"),
    lossRate,
  } satisfies SlowLinkConfig;
}

/**
 * One direction: frames come out in order, each no sooner than its own delay. One queue and one
 * timer, so that frames due at the same moment cannot change places (separate timers can), on the
 * monotonic clock (the wall clock can step).
 */
function lane(config: SlowLinkConfig, random: () => number, readyAt = 0) {
  let last = readyAt;
  /** When the link has carried what was given to it before. */
  let free = 0;
  const queue: Array<{ at: number; deliver: () => void }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let passed = 0;
  const passThrough =
    config.stalls === undefined &&
    config.rttMs === 0 &&
    config.jitterMs === 0 &&
    config.stallRate === 0 &&
    (config.lossRate ?? 0) === 0 &&
    !config.bytesPerMs;
  /** A lost packet is resent after one retransmission timeout. */
  const rto = Math.max(200, 2 * config.rttMs);
  const flush = () => {
    timer = null;
    while (queue.length > 0 && queue[0]!.at <= performance.now()) queue.shift()!.deliver();
    if (queue.length > 0) timer = setTimeout(flush, Math.max(0, queue[0]!.at - performance.now()));
  };
  return {
    pass(deliver: () => void, bytes = 0) {
      if (passThrough) return deliver();
      const oneWay = config.rttMs / 2 + (random() * 2 - 1) * config.jitterMs;
      let stall = random() < config.stallRate ? 200 + random() * 400 : 0;
      passed += 1;
      if (config.stalls && passed % config.stalls.every === 0) stall += config.stalls.ms;
      if (random() < (config.lossRate ?? 0)) stall += rto + random() * config.jitterMs;
      const now = performance.now();
      free = Math.max(free, now) + (config.bytesPerMs ? bytes / config.bytesPerMs : 0);
      last = Math.max(last, free + Math.max(0, oneWay) + stall);
      queue.push({ at: last, deliver });
      if (timer === null) timer = setTimeout(flush, Math.max(0, queue[0]!.at - now));
    },
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      queue.length = 0;
    },
  };
}

export interface SlowSocket {
  send(data: string): void;
  onMessage(listener: (raw: string) => void): void;
  /** Frames still on their way are dropped. */
  close(): void;
}

/** The gateway's end of one viewer connection, through the slow link. */
export function slowSocket(
  socket: {
    readyState: number;
    send(data: string): void;
    on(event: "message", listener: (raw: unknown) => void): void;
  },
  config: SlowLinkConfig = slowLinkConfig(),
  random: () => number = Math.random,
): SlowSocket {
  const down = lane(config, random);
  const up = lane(config, random);
  const listeners: Array<(raw: string) => void> = [];
  socket.on("message", (raw) => {
    const text = String(raw);
    up.pass(() => {
      for (const listener of listeners) listener(text);
    });
  });
  return {
    send(data) {
      down.pass(() => {
        if (socket.readyState === 1) socket.send(data);
      });
    },
    onMessage(listener) {
      listeners.push(listener);
    },
    close() {
      down.stop();
      up.stop();
    },
  };
}

/** A link with a limit carries this much at a time, and the sender waits once it holds so much. */
const PACKET_BYTES = 4 * 1024;
const HELD_BYTES = 64 * 1024;

/** One WebSocket message on its way through slowProxy, as it is on the wire (compressed). */
export interface WireMessage {
  /** Its frames with their headers. */
  bytes: number;
  /** When its last byte came in, and when that went out again, on performance's clock. */
  arrived: number;
  left: number;
}

/** Counts the messages of one direction of a WebSocket, whose control frames it leaves out. */
function messageMeter(onMessage: (bytes: number) => void) {
  let header: number[] = [];
  let payload = 0;
  let message = 0;
  const headerLength = () => {
    const [, second = 0] = header;
    const extended = (second & 0x7f) === 126 ? 2 : (second & 0x7f) === 127 ? 8 : 0;
    return 2 + extended + (second & 0x80 ? 4 : 0);
  };
  const payloadLength = () => {
    const short = header[1]! & 0x7f;
    if (short < 126) return short;
    const digits = header.slice(2, short === 126 ? 4 : 10);
    return digits.reduce((sum, digit) => sum * 256 + digit, 0);
  };
  const frameEnded = () => {
    const [first = 0] = header;
    header = [];
    if ((first & 0x0f) >= 8) return;
    if ((first & 0x80) === 0) return;
    onMessage(message);
    message = 0;
  };
  return (chunk: Buffer) => {
    for (let at = 0; at < chunk.length;) {
      if (payload > 0) {
        const taken = Math.min(payload, chunk.length - at);
        payload -= taken;
        at += taken;
        if (payload === 0) frameEnded();
        continue;
      }
      header.push(chunk[at++]!);
      if (header.length < 2 || header.length < headerLength()) continue;
      payload = payloadLength();
      if ((header[0]! & 0x0f) < 8) message += header.length + payload;
      if (payload === 0) frameEnded();
    }
  };
}

export interface SlowProxy {
  port: number;
  /** The link of connections made from now on. */
  config: SlowLinkConfig;
  /** The messages of the newest WebSocket, from the viewer and to it. */
  up: WireMessage[];
  down: WireMessage[];
  /** Cuts every connection, with what is on its way, and takes no new one for `ms`. */
  drop(ms?: number): void;
  /** Every open connection goes silent for good, as when a phone changes networks; new ones work. */
  mute(): void;
  stop(): Promise<void>;
}

/**
 * The slow link as a TCP proxy in front of a whole gateway process, which keeps the gateway's own
 * compression and tells what each WebSocket message costs on the wire.
 */
export async function slowProxy(
  target: number,
  config: SlowLinkConfig,
  random: () => number = Math.random,
): Promise<SlowProxy> {
  const open = new Set<Socket>();
  const muted = new WeakSet<Socket>();
  const proxy = { config, up: [], down: [] } as unknown as SlowProxy;
  const relay = (
    from: Socket,
    to: Socket,
    down: boolean,
    /** After the request, or its answer, that opens a WebSocket: where its messages go. */
    upgraded: (head: string) => WireMessage[] | undefined,
    readyAt = 0,
  ) => {
    const { config } = proxy;
    const limited = down && config.bytesPerMs;
    const link = lane(config, random, readyAt);
    let held = 0;
    let head: Buffer | undefined = Buffer.alloc(0);
    let finished: number[] = [];
    let messages: WireMessage[] = [];
    let measure: ((chunk: Buffer) => void) | undefined;
    from.on("data", (chunk: Buffer) => {
      if (muted.has(from)) return;
      const arrived = performance.now();
      let rest: Buffer = chunk;
      if (head !== undefined) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end >= 0) {
          const found = upgraded(head.toString("latin1", 0, end));
          if (found !== undefined) {
            messages = found;
            measure = messageMeter((bytes) => finished.push(bytes));
          }
          rest = head.subarray(end + 4);
          head = undefined;
        }
      }
      if (head === undefined) measure?.(rest);
      const ended = finished;
      finished = [];
      const size = limited ? PACKET_BYTES : chunk.length;
      held += chunk.length;
      if (limited && held > HELD_BYTES) from.pause();
      for (let at = 0; at < chunk.length; at += size) {
        const packet = chunk.subarray(at, at + size);
        link.pass(
          () => {
            if (to.writable) to.write(packet);
            held -= packet.length;
            if (held <= HELD_BYTES) from.resume();
            if (at + size < chunk.length) return;
            const left = performance.now();
            for (const bytes of ended) messages.push({ bytes, arrived, left });
          },
          limited ? packet.length : 0,
        );
      }
    });
    from.on("end", () => link.pass(() => to.end()));
    from.on("close", () => {
      open.delete(from);
      if (!from.readableEnded) {
        link.stop();
        to.destroy();
      }
    });
    from.on("error", () => to.destroy());
  };
  let deadUntil = 0;
  const server = createServer((viewer) => {
    if (performance.now() < deadUntil) return void viewer.destroy();
    const gateway = connect(target, "127.0.0.1");
    let websocket = false;
    for (const socket of [viewer, gateway]) {
      socket.setNoDelay(true);
      open.add(socket);
    }
    const { rttMs, handshakes = 0 } = proxy.config;
    relay(
      viewer,
      gateway,
      false,
      (head) => {
        websocket = /^upgrade: *websocket/im.test(head);
        return websocket ? (proxy.up = []) : undefined;
      },
      performance.now() + handshakes * rttMs,
    );
    relay(gateway, viewer, true, () => (websocket ? (proxy.down = []) : undefined));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  proxy.port = (server.address() as { port: number }).port;
  proxy.drop = (ms = 0) => {
    deadUntil = performance.now() + ms;
    for (const socket of open) socket.destroy();
  };
  proxy.mute = () => {
    for (const socket of open) muted.add(socket);
  };
  proxy.stop = async () => {
    proxy.drop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return proxy;
}

export function describeLink(config: SlowLinkConfig): string {
  const loss = config.lossRate ?? 0;
  return config.rttMs === 0 && config.jitterMs === 0 && config.stallRate === 0 && loss === 0
    ? "direct link"
    : `RTT ${config.rttMs} ms ±${config.jitterMs} ms, ${config.stallRate * 100}% stalls` +
        (loss > 0 ? `, ${Number((loss * 100).toFixed(2))}% loss` : "");
}
