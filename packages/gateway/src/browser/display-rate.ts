/**
 * How often Chromium draws what moves in the pages on a display, open in front or merely left open:
 * as often as the display says it is refreshed, and 60 times a second when the display does not say.
 * For a page that animates, that is most of what its profile costs.
 */
import { once } from "node:events";
import { connect, type Socket } from "node:net";

/** A picture is read off the display, and the person's input waits for its next frame. */
export const PICTURE_HZ = 60;
/** The viewer draws page mode itself. It needs what the page changes from one frame to the next. */
export const PAGE_HZ = 30;
/**
 * Nobody looks. Chrome gives a tab in the background no frame at all, and tells it so; most pages
 * here are not told, and what they do from frame to frame still has to come to its end.
 */
export const UNSEEN_HZ = 10;
export type DisplayHz = typeof PICTURE_HZ | typeof PAGE_HZ | typeof UNSEEN_HZ;

/** What a profile's display needs for its sessions, by who looks at each and how. */
export function neededHz(sessions: { seen: boolean; picture: boolean }[]): DisplayHz {
  const seen = sessions.filter((session) => session.seen);
  if (seen.some((session) => session.picture)) return PICTURE_HZ;
  return seen.length > 0 ? PAGE_HZ : UNSEEN_HZ;
}

const SETTLE_MS = 10_000;
const ANSWER_MS = 10_000;

/** An X server, and the cookie it asks for, if it asks for one. */
export interface XServer {
  display: string;
  cookie?: Buffer;
}

const u16 = (...values: number[]) => Buffer.from(Uint16Array.from(values).buffer);
const u32 = (...values: number[]) => Buffer.from(Uint32Array.from(values).buffer);
const padded = (content: Buffer | string) => {
  const bytes = Buffer.from(content);
  return Buffer.concat([bytes, Buffer.alloc(-bytes.length & 3)]);
};

/** Under WSL the directory is read-only, and only the abstract socket of the same name is there. */
async function reach(display: string): Promise<Socket> {
  const path = `/tmp/.X11-unix/X${display.slice(1)}`;
  const connected = async (address: string) => {
    const socket = connect(address);
    await once(socket, "connect");
    return socket;
  };
  return connected(path).catch(() => connected(`\0${path}`));
}

/** A connection to an X server: its one screen, and a way to ask for something. */
async function enter(socket: Socket, cookie: Buffer = Buffer.alloc(0)) {
  // One that breaks while nobody reads is noticed by whoever reads next.
  socket.on("error", () => {});
  const signal = AbortSignal.timeout(ANSWER_MS);
  const read = async (size: number): Promise<Buffer> => {
    if (size === 0) return Buffer.alloc(0);
    for (;;) {
      const bytes = socket.read(size) as Buffer | null;
      if (bytes !== null) return bytes;
      if (socket.destroyed) throw new Error("the X server hung up");
      await once(socket, "readable", { signal });
    }
  };
  const method = cookie.length > 0 ? "MIT-MAGIC-COOKIE-1" : "";
  const hello = u16("l".charCodeAt(0), 11, 0, method.length, cookie.length, 0);
  socket.write(Buffer.concat([hello, padded(method), padded(cookie)]));
  const greeting = await read(8);
  const setup = await read(greeting.readUInt16LE(6) * 4);
  if (greeting[0] !== 1) throw new Error("the X server let nobody in");
  const vendor = padded(setup.subarray(0, setup.readUInt16LE(16)));
  const screen = setup.subarray(32 + vendor.length + setup[21]! * 8);
  return {
    root: screen.readUInt32LE(0),
    width: screen.readUInt16LE(20),
    height: screen.readUInt16LE(22),
    send(opcode: number, detail: number, ...content: Buffer[]) {
      const body = Buffer.concat(content);
      const head = Buffer.concat([Buffer.from([opcode, detail]), u16(1 + body.length / 4)]);
      socket.write(Buffer.concat([head, body]));
    },
    /** The next answer; what the server tells every client in between is not one. */
    async answer(): Promise<Buffer> {
      for (;;) {
        const head = await read(32);
        if (head[0] === 0) throw new Error(`the X server refused a request (error ${head[1]})`);
        if (head[0] === 1) return Buffer.concat([head, await read(head.readUInt32LE(4) * 4)]);
      }
    },
  };
}

const QUERY_EXTENSION = 98;
/** Requests of RandR 1.2 and 1.3. */
const CREATE_MODE = 16;
const ADD_OUTPUT_MODE = 18;
const SET_CRTC_CONFIG = 21;
const GET_SCREEN_RESOURCES = 25;

/**
 * Gives the display's one screen a mode with this refresh rate, or takes its mode away. `xrandr`
 * does the same, but its Debian package needs a C preprocessor, 38 MB that the image has no other
 * use for.
 */
export async function setRefreshRate({ display, cookie }: XServer, hz: number | null) {
  const socket = await reach(display);
  try {
    const { root, width, height, send, answer } = await enter(socket, cookie);
    send(QUERY_EXTENSION, 0, u16("RANDR".length, 0), padded("RANDR"));
    const randr = (await answer())[9]!;
    send(randr, GET_SCREEN_RESOURCES, u32(root));
    const resources = await answer();
    const [crtcs = 0, outputs = 0, modes = 0] = [16, 18, 20].map((at) =>
      resources.readUInt16LE(at),
    );
    const crtc = resources.readUInt32LE(32);
    const output = resources.readUInt32LE(32 + crtcs * 4);
    /** The one there with this many pixels a second, or a new one. */
    const modeFor = async (clock: number) => {
      const first = 32 + (crtcs + outputs) * 4;
      for (let at = first; at < first + modes * 32; at += 32)
        if (resources.readUInt32LE(at + 8) === clock) return resources.readUInt32LE(at);
      const name = String(hz);
      const across = u16(width, width, width, 0);
      const down = u16(height, height, height, name.length);
      const mode = [u32(0), u16(width, height), u32(clock), across, down, u32(0), padded(name)];
      send(randr, CREATE_MODE, u32(root), ...mode);
      const made = (await answer()).readUInt32LE(8);
      send(randr, ADD_OUTPUT_MODE, u32(output, made));
      return made;
    };
    const mode = hz === null ? 0 : await modeFor(width * height * hz);
    const shown = hz === null ? [] : [output];
    // At once, by the resources read above, at the screen's corner, upright.
    send(randr, SET_CRTC_CONFIG, u32(crtc, 0, resources.readUInt32LE(12), 0, mode, 1, ...shown));
    const status = (await answer())[1];
    if (status !== 0) throw new Error(`the X server did not take it (status ${status})`);
  } finally {
    socket.destroy();
  }
}

export interface DisplayRate {
  set(hz: DisplayHz): void;
  close(): void;
}

/**
 * Keeps a display at the rate it was last told. Chromium goes by a mode that comes or goes at once,
 * but by one that takes another's place only a hundred frames later. So each change first takes the
 * mode away, which is 60 frames a second and why nobody who comes back waits, and gives the display
 * the next one after a while: Chromium has seen both by then, and a rate asked for in passing is
 * never set.
 */
export function createDisplayRate(
  name: string,
  server: XServer,
  { apply = setRefreshRate, settleMs = SETTLE_MS } = {},
): DisplayRate {
  let rate: DisplayHz = PICTURE_HZ;
  let settling: NodeJS.Timeout | undefined;
  let closed = false;
  let turn = Promise.resolve();
  const inTurn = (step: () => Promise<void>) => {
    turn = turn.then(step).catch((error: Error) => {
      if (!closed) console.error(`display: ${name} keeps its rate:`, error.message);
    });
  };
  return {
    set(hz) {
      if (hz === rate) return;
      rate = hz;
      clearTimeout(settling);
      inTurn(() => apply(server, null));
      settling = setTimeout(() => {
        inTurn(async () => {
          await apply(server, hz === PICTURE_HZ ? null : hz);
          console.log(`display: ${name} is drawn ${hz} times a second`);
        });
      }, settleMs);
      settling.unref();
    },
    close() {
      closed = true;
      clearTimeout(settling);
    },
  };
}
