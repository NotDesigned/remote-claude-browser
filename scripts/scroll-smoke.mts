// Whether what is in sight ever moves by itself on a phone: a real gateway, a real remote Chromium
// with the recorder, and the real viewer in an emulated phone, over a slow link.
//   pnpm test:scroll       (writes artifacts/scroll-smoke.json; about 15 s for each scene and round)
//   pnpm test:scroll --only fling,artifact-fling --rounds 10 --rtt 60,300 --trace
//
// A finger scrolls (touch events, and the browser's own momentum after them) while the blocks in
// sight are followed frame by frame, here and in the remote page. A fault is movement against the
// person's direction, a leap ahead of the finger, or movement after everything came to rest, that
// the page did not make itself.
//
//   --rtt          round trips to run each scene at; jitter is a fifth of it, and 3% of the frames
//                  stall their direction for 200 to 600 ms (scripts/lib/slow-link.mts)
//   --cpu          how many times slower the phone is than this computer
//   --anchoring    leave the browser's scroll anchoring on. Not every Safari has it: it is off here
//   --trace        for each fault, the scroll messages and scripted scrolls just before it
//   --keep         writes every frame too (artifacts/scroll-smoke-frames.json)
//   --logs         the gateway's log at the end
//   --webkit       the viewer in Playwright's WebKit (WEBKIT_PATH, or its own), scrolled by wheel
//                  events: it has no touch gestures
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, webkit, type Page } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { writeArtifact } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowProxy } from "./lib/slow-link.mts";
import { delay, watchdog } from "./lib/wait.mts";

const { values: args } = parseArgs({
  options: {
    only: { type: "string" },
    rounds: { type: "string", default: "2" },
    rtt: { type: "string", default: "300" },
    stalls: { type: "string", default: "0.03" },
    cpu: { type: "string", default: "1" },
    anchoring: { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    logs: { type: "boolean", default: false },
    webkit: { type: "boolean", default: false },
  },
});
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");

const OWNER = "scroll-smoke";
const PHONE = { width: 390, height: 844 };
const PHONE_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const now = () => performance.timeOrigin + performance.now();

// ------------------------------------------------------------------------------ what was seen

/**
 * [at, position, furthest position, moved, block in sight, its top, when it was read]
 * (fixtures/scroll/probe.js)
 */
type Frame = [number, number, number, number, string, number, number];
interface OwnScroll {
  at: number;
  name: string;
  from: number;
  to: number;
  /** What is in sight moves with it. */
  sees: boolean;
}
interface Wire {
  at: number;
  /** A position sent, a wheel sent, the page's position come in, a snapshot come in. */
  dir: "up" | "wheel" | "down" | "rebuild";
  node?: number;
  x?: number;
  y?: number;
}
interface Call {
  at: number;
  how: string;
  node: string;
  y: number;
}
interface Gesture {
  from: number;
  to: number;
  /** 1: what is in sight goes up (or left), as on scrolling down. */
  sign: 1 | -1;
  /** Pixels a millisecond. */
  speed: number;
}
interface Fault {
  /**
   * "sent": a position went to the page with nobody scrolling. "apart": at the end the two sides
   * show other places. "pressed": a finger that stopped the glide pressed what was under it.
   * "elsewhere": a conversation opened at another place than on the page. "cut short": a glide went
   * less far than it does with all of the conversation there.
   */
  kind:
    "against" | "leap" | "after rest" | "sent" | "apart" | "pressed" | "elsewhere" | "cut short";
  at: number;
  /** Since the finger was lifted. */
  since: number;
  /** Pixels, each way in turn: 1 as for a gesture. */
  path: number[];
}

/** Movement this small in one frame is rounding, and this small in all is nothing to see. */
const FRAME_PX = 1;
const SEEN_PX = 4;
/**
 * In the person's direction, what is in sight cannot get ahead of the finger, and momentum adds up
 * over a few swipes at most: a frame that moves more than this many times the finger's pace, and
 * this much further, is no scroll.
 */
const LEAP_TIMES = 4;
const LEAP_PX = 60;
/**
 * Frames come unevenly: one that is early still shows the pace of two, and one that was made late,
 * after other work, can show all that was scrolled until then.
 */
const LEAP_MS = 34;
/** Momentum is over once nothing has moved for this long. */
const REST_MS = 200;
/** What coasts from the gesture before stops this long after the finger is back. */
const CATCH_MS = 250;
/** A scroll the page made itself is seen here at most this much later. */
const OWN_MS = 3_000;
/** A glide is over this long after the finger, whatever the link did. */
const GLIDE_MS = 3_000;
/** The two sides may differ this much and still show the same: a line and its rounding. */
const APART_PX = 30;

/** Every movement in `frames` that neither the person's gestures nor the page account for. */
function findFaults(
  frames: Frame[],
  gestures: Gesture[],
  own: OwnScroll[],
  /** When a gesture was sent to the page as wheels, whose scroll comes back from there. */
  wheels: number[],
): Fault[] {
  const runs: { kind: Fault["kind"]; at: number; end: number; since: number; px: number }[] = [];
  let gesture: Gesture | undefined;
  let before: Gesture | undefined;
  let lastMoved = 0;
  let lastFrame = 0;
  let resting = true;
  let conversation = "";
  for (const [number, [at, , , moved, block]] of frames.entries()) {
    const elapsed = Math.max(LEAP_MS, (frames[number + 1]?.[0] ?? at) - lastFrame);
    // While nothing is painted nothing is seen to rest.
    lastMoved += Math.max(0, at - lastFrame - LEAP_MS);
    lastFrame = at;
    const next = gestures.findLast(({ from }) => from <= at);
    if (next !== gesture) [before, gesture, resting] = [gesture, next, false];
    if (gesture === undefined) continue;
    const held = at <= gesture.to;
    if (held) lastMoved = at;
    if (!held && at - lastMoved > REST_MS) resting = true;
    // Another conversation is in place of the one that was scrolled: nothing of it moved.
    const other = /^(open\d+)?/.exec(block)![0];
    if (block !== "" && other !== conversation) {
      conversation = other;
      continue;
    }
    if (Math.abs(moved) < FRAME_PX) continue;
    const { from, sign, speed } = gesture;
    const along = Math.sign(moved) === sign;
    if (!resting && along) {
      lastMoved = at;
      if (Math.abs(moved) < LEAP_TIMES * speed * elapsed + LEAP_PX) continue;
    }
    if (at - from < CATCH_MS && Math.sign(moved) === before?.sign) continue;
    const recent = (since: number) => at >= since && at - since <= OWN_MS;
    if (along && wheels.some(recent)) continue;
    if (
      own.some(
        (scroll) =>
          scroll.sees &&
          recent(scroll.at) &&
          Math.sign(scroll.to - scroll.from) === Math.sign(moved) &&
          // A page that saw the person scroll up no longer follows its end.
          (scroll.name !== "follow" || sign === 1),
      )
    )
      continue;
    const kind = resting ? "after rest" : along ? "leap" : "against";
    const last = runs.at(-1);
    if (last?.kind === kind && Math.sign(last.px) === Math.sign(moved) && at - last.end < REST_MS) {
      last.px += moved;
      last.end = at;
    } else runs.push({ kind, at, end: at, since: at - gesture.to, px: moved });
  }
  const faults: (Fault & { end: number })[] = [];
  for (const run of runs) {
    if (Math.abs(run.px) < SEEN_PX) continue;
    const last = faults.at(-1);
    if (last?.kind === run.kind && run.at - last.end < 1_000) {
      last.path.push(Math.round(run.px));
      last.end = run.end;
    } else faults.push({ ...run, path: [Math.round(run.px)] });
  }
  return faults.map(({ kind, at, since, path }) => ({ kind, at, since: Math.round(since), path }));
}

/** Positions sent to the page while nobody was scrolling. */
function sentByNobody(wire: Wire[], gestures: Gesture[]): Fault[] {
  const sent = wire.filter(
    ({ at, dir }) =>
      dir === "up" && !gestures.some(({ from, to }) => at >= from && at <= to + GLIDE_MS),
  );
  const [first] = sent;
  if (first === undefined) return [];
  return [
    {
      kind: "sent",
      at: first.at,
      since: Math.round(first.at - (gestures.at(-1)?.to ?? first.at)),
      path: sent.map(({ y }) => Math.round(y ?? 0)),
    },
  ];
}

/** Whether the person and the page are at the same place once everything came to rest. */
function endedApart(here: Frame[], there: Frame[]): Fault[] {
  const [mine, theirs] = [here.at(-1), there.at(-1)];
  if (mine === undefined || theirs === undefined) return [];
  const [at, position, furthest, , block, top] = mine;
  const [, pagePosition, pageFurthest, , pageBlock, pageTop] = theirs;
  if (furthest - position < 2 && pageFurthest - pagePosition < 2) return [];
  const px = block === pageBlock ? top - pageTop : position - pagePosition;
  return Math.abs(px) <= APART_PX ? [] : [{ kind: "apart", at, since: 0, path: [Math.round(px)] }];
}

/**
 * Whether each conversation opened shows what the page's first frame of it does, from the first
 * frame here on until somebody scrolls it.
 */
function openedElsewhere(
  here: Frame[],
  there: Frame[],
  opened: string[],
  gestures: Gesture[],
  own: OwnScroll[],
): Fault[] {
  return opened.flatMap((name) => {
    const [mine, theirs] = [here, there].map((frames) =>
      frames.filter(([, , , , block]) => block.startsWith(`${name}.`)),
    );
    const [first] = mine!;
    const [page] = theirs!;
    assert(first && page, `${name} was not seen`);
    const [, , , , pageBlock, pageTop] = page;
    const touched = Math.min(
      ...gestures.flatMap(({ from, to }) => (to > first[0] ? from : [])),
      ...own.flatMap(({ at, name }) => (name === "jump" && at > first[0] ? at : [])),
    );
    const wrong = mine!.filter((frame) => {
      const [, , , , block, top, read] = frame;
      if (frame !== first && read >= touched) return false;
      return block !== pageBlock || Math.abs(top - pageTop) > APART_PX;
    });
    if (wrong.length === 0) return [];
    // How far from the page's place, as far as a frame that was right tells.
    const right = mine!.find((frame) => !wrong.includes(frame) && frame[0] < touched);
    const path = wrong.map(([, position]) => Math.round(position - (right?.[1] ?? page[1])));
    return [{ kind: "elsewhere" as const, at: wrong[0]![0], since: 0, path }];
  });
}

/** How far what is in sight went from `from` on. */
const wentFrom = (frames: Frame[], from: number) =>
  Math.abs(frames.reduce((sum, [at, , , moved]) => (at < from ? sum : sum + moved), 0));

// ------------------------------------------------------------------------------ the two sides

const only = args.only?.split(",");
const links = args.rtt!.split(",").map(Number);
const rounds = Number(args.rounds);
const timer = watchdog(120_000 + links.length * rounds * (only?.length ?? 40) * 60_000);
const scratch = await ScratchDirectory.make("scroll-smoke");
const headers = { "x-mirror-e2e-owner": OWNER };
const files = new URL("./fixtures/scroll/", import.meta.url);
/** Pictures are held back for each side on its own: the gateway asks for them anew. */
const fixture = createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://fixture.test");
  if (pathname === "/image.svg") {
    await delay(Number(searchParams.get("hold")));
    const height = Number(searchParams.get("height"));
    return void response
      .writeHead(200, { "content-type": "image/svg+xml", "cache-control": "private, max-age=600" })
      .end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="${height}"><rect width="300" height="${height}" fill="#8ac"/></svg>`,
      );
  }
  const name = { "/chat": "chat.html", "/artifact": "artifact.html", "/probe.js": "probe.js" }[
    pathname
  ];
  if (name === undefined) return void response.writeHead(404).end();
  response
    .writeHead(200, {
      "content-type": name.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8",
    })
    .end(await readFile(new URL(name, files)));
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const { port: fixturePort } = fixture.address() as { port: number };
/** Two sites (lib/fixture-names.mjs): the artifact's frame is out of process, as a real one is. */
const fixtureOrigin = `http://chat.localhost:${fixturePort}`;
const artifactOrigin = `http://artifact.localhost:${fixturePort}`;

// The link stands in front of the gateway, whose own address nobody but this smoke uses.
const port = await freePort();
const link = await slowProxy(port, { rttMs: 0, jitterMs: 0, stallRate: 0, lossRate: 0 });
const viewerOrigin = `http://127.0.0.1:${link.port}`;
const gateway = await startE2EGateway({
  scratch,
  port,
  publicPort: link.port,
  password: "scroll-smoke-only",
  // A page that says it is a phone's: another is laid out wider than the phone.
  env: { MIRROR_START_URL: `${fixtureOrigin}/chat?turns=1` },
  command: [
    "exec",
    "tsx",
    "--import",
    resolve("scripts/lib/fixture-names.mjs"),
    "packages/gateway/src/main.ts",
  ],
  logLimit: 200_000,
});
await gateway.ready(90_000);
const browser = args.webkit
  ? await webkit.launch(
      process.env.WEBKIT_PATH ? { executablePath: process.env.WEBKIT_PATH } : undefined,
    )
  : await chromium.launch({ executablePath: chromePath(), headless: true });

interface ViewerProbe {
  frames: Record<string, Frame[]>;
  wire: Wire[];
  calls: Call[];
  socket: WebSocket;
  tab: string;
  usable(): boolean;
  replay(): Document | null;
  follow(watched: unknown): void;
  /** Rules for every document of the replay. */
  css: string;
  /** Milliseconds between the first part of a large change and all that comes after it. */
  partsLate: number;
  /** Has that come in now. */
  arrive(): void;
  place(path: string[], selector: string | null): { x: number; y: number; height: number } | null;
}
type ProbeWindow = Window & { scrollProbe: ViewerProbe };

const WATCHED = [
  ["page", { path: [], selector: null }],
  ["thread", { path: [], selector: "#scroller" }],
  ["code", { path: [], selector: ".code-scroll", axis: "x" }],
  ["artifact", { path: ["#artifact"], selector: null }],
  ["panel", { path: ["#artifact"], selector: "#panel" }],
];

/** One viewer of a session, and the remote page behind it. */
async function openViewer(rtt: number, viewport = PHONE, css = "") {
  link.config = {
    rttMs: rtt,
    jitterMs: rtt / 5,
    stallRate: rtt === 0 ? 0 : Number(args.stalls),
    lossRate: 0,
  };
  const phone = viewport === PHONE;
  const context = await browser.newContext({
    viewport,
    extraHTTPHeaders: headers,
    ...(phone
      ? { userAgent: PHONE_AGENT, hasTouch: true, ...(args.webkit ? {} : { isMobile: true }) }
      : {}),
  });
  for (const file of ["probe.js", "viewer-probe.js"])
    await context.addInitScript({ path: resolve("scripts/fixtures/scroll", file) });
  if (!args.anchoring) css += "* { overflow-anchor: none !important; }";
  await context.addInitScript(
    `if (window === window.top) scrollProbe.css = ${JSON.stringify(css)};`,
  );
  const session = await context.request.post(`${gateway.origin}/api/client/session`, {
    data: { clientKey: randomUUID() },
    headers: { ...headers, "user-agent": phone ? PHONE_AGENT : "desktop" },
  });
  assert(session.ok(), await session.text());
  const { sid } = (await session.json()) as { sid: string };
  const page = await context.newPage();
  if (args.cpu !== "1") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(args.cpu) });
  }
  page.on("pageerror", (error) => console.error("viewer:", error.message));
  await page.goto(`${viewerOrigin}/?sid=${sid}&e2e-owner=${OWNER}`);
  await page.waitForFunction(() => (window as unknown as ProbeWindow).scrollProbe.usable(), null, {
    timeout: 90_000,
    polling: 50,
  });
  return { context, page, sid };
}

type Remote = (expression: string) => Promise<unknown>;

/** Opens the fixture in the session's page and waits until the viewer shows it. */
async function openFixture(page: Page, sid: string, query: string): Promise<Remote> {
  const state = (await (
    await fetch(`${gateway.origin}/__e2e/state?sid=${sid}`, { headers })
  ).json()) as { tabs: { tab: string }[] };
  const { tab } = state.tabs[0]!;
  const remote: Remote = async (expression) => {
    const response = await fetch(`${gateway.origin}/__e2e/evaluate`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sid, tab, expression }),
    });
    assert(response.ok, `${expression}: ${await response.clone().text()}`);
    return ((await response.json()) as { value: unknown }).value;
  };
  const run = randomUUID().slice(0, 8);
  const url = `${fixtureOrigin}/chat?run=${run}&${query.replaceAll("RUN", run)}`;
  await page.evaluate(
    (message) =>
      (window as unknown as ProbeWindow).scrollProbe.socket.send(JSON.stringify(message)),
    { t: "nav", tab, action: "go", url },
  );
  const framed = query.includes("frame=");
  await page.waitForFunction(
    ([run, framed]) => {
      const { replay, usable } = (window as unknown as ProbeWindow).scrollProbe;
      const doc = replay();
      const inner = doc?.querySelector<HTMLIFrameElement>("#artifact")?.contentDocument;
      return (
        usable() &&
        doc?.documentElement.dataset.run === run &&
        doc.querySelector("#thread [data-m]") !== null &&
        (!framed || inner?.querySelector("[data-m='a23.0']") != null)
      );
    },
    [run, framed] as const,
    { timeout: 60_000, polling: 50 },
  );
  await delay(600);
  return remote;
}

// ------------------------------------------------------------------------------ the finger

const FRAME_MS = 1000 / 60;

/** A finger on the phone, or on a computer's wheel, and its scrolls, for judging what was seen. */
async function createFinger(page: Page, wheels: boolean) {
  const gestures: Gesture[] = [];
  const cdp = wheels ? undefined : await page.context().newCDPSession(page);
  /** Runs at about 60 Hz, each step at its own time whatever the ones before took. */
  const steps = async (ms: number, step: (share: number, at: number) => void) => {
    const started = now();
    for (let n = 1; n * FRAME_MS <= ms; n += 1) {
      const at = started + n * FRAME_MS;
      await delay(Math.max(0, at - now()));
      step(Math.min(1, (n * FRAME_MS) / ms), at);
    }
  };
  const place = async (path: string[], selector: string | null) => {
    const at = await page.evaluate(
      ([path, selector]) =>
        (window as unknown as ProbeWindow).scrollProbe.place(path as string[], selector as string),
      [path, selector] as const,
    );
    assert(
      at !== null && at.y > 0 && at.y < page.viewportSize()!.height,
      `${path.join(" ")} ${selector} is not on the screen`,
    );
    return at;
  };
  /**
   * Moves `by` pixels in `ms` (up scrolls down: by < 0 shows what is above). With `still`, the
   * finger rests that long before it is lifted, and nothing coasts on.
   */
  const swipe = async (
    where: { path?: string[]; on: string | null; axis?: "x" | "y" },
    by: number,
    ms: number,
    still = 0,
  ) => {
    const { path = [], on, axis = "y" } = where;
    const middle = await place(path, on);
    // From where the whole way fits on the screen.
    const start = {
      x: middle.x + (axis === "x" ? by / 2 : 0),
      y: middle.y + (axis === "y" ? by / 2 : 0),
    };
    const gesture: Gesture = {
      from: now(),
      to: Infinity,
      sign: by > 0 ? 1 : -1,
      speed: Math.abs(by) / ms,
    };
    gestures.push(gesture);
    const at = (share: number) => ({
      x: start.x - (axis === "x" ? by * share : 0),
      y: start.y - (axis === "y" ? by * share : 0),
    });
    if (cdp === undefined) {
      // Wheel events, and the momentum of a finger as more of them.
      await page.mouse.move(middle.x, middle.y);
      let went = 0;
      const wheel = (to: number) => {
        const delta = to - went;
        went = to;
        void page.mouse.wheel(axis === "x" ? delta : 0, axis === "y" ? delta : 0);
      };
      await steps(ms, (share) => wheel(by * share));
      if (still > 0) await delay(still);
      else {
        const speed = by / ms;
        const COAST_MS = 325;
        await steps(1_400, (_share, time) => {
          const since = time - gesture.from - ms;
          wheel(by + speed * COAST_MS * (1 - Math.exp(-since / COAST_MS)));
        });
      }
      gesture.to = now();
      return;
    }
    const touch = (
      type: "touchStart" | "touchMove" | "touchEnd",
      point: { x: number; y: number } | null,
      time: number,
    ) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: point === null ? [] : [point],
        timestamp: time / 1000,
      });
    const sent: Promise<unknown>[] = [touch("touchStart", at(0), now())];
    let last = now();
    await steps(ms, (share, time) => sent.push(touch("touchMove", at(share), (last = time))));
    if (still > 0) {
      await steps(still, (_share, time) => sent.push(touch("touchMove", at(1), (last = time))));
    }
    sent.push(touch("touchEnd", null, Math.max(last + 8, now() - 4)));
    gesture.to = now();
    await Promise.all(sent);
  };
  /** Down and up again at one place, as on a glide to stop it. */
  const tap = async ({ path = [], on }: { path?: string[]; on: string | null }) => {
    const at = await place(path, on);
    if (cdp === undefined) return page.mouse.click(at.x, at.y);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: at.x, y: at.y }],
    });
    await delay(60);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  return { gestures, swipe, tap };
}
type Finger = Awaited<ReturnType<typeof createFinger>>;

// ------------------------------------------------------------------------------ the scenes

interface Run {
  page: Page;
  remote: Remote;
  finger: Finger;
  rtt: number;
  /** What the scene itself finds wrong. */
  faults: Fault[];
}
interface Scene {
  /** What the fixture is opened with. */
  query: string;
  /** The scroller that is judged. */
  judged: "page" | "thread" | "code" | "artifact" | "panel";
  /** Rules only the replay gets, for a browser that lays the page out differently. */
  css?: string;
  /** Another screen than the phone's, scrolled by wheel. */
  viewport?: { width: number; height: number };
  /** The two sides cannot end at the same place, as the page scrolled away from a rebuilt view. */
  apart?: true;
  /** The conversations it opens (chat.open). */
  opened?: string[];
  /** Before anything is watched. */
  before?(run: Run): Promise<unknown>;
  act(run: Run): Promise<unknown>;
}

const LONGER = "p { letter-spacing: 0.5px !important; }";
const PAGE = { on: null };
const THREAD = { on: "#scroller" };
const ARTIFACT = { path: ["#artifact"], on: null };
/** Long enough for everything on its way to arrive, and for a reader to look at the page. */
const settle = () => delay(2_600);
const artifact = (query = "") =>
  `turns=4&frame=${encodeURIComponent(`${artifactOrigin}/artifact?run=RUN&${query}`)}`;
const middle = async ({ remote }: Run) => {
  await remote("chat.at(0.5)");
  await delay(1_500);
};
const fling = async ({ finger }: Run, where: Parameters<Finger["swipe"]>[0]) => {
  await finger.swipe(where, -260, 130);
  await delay(1_200);
  await finger.swipe(where, 260, 130);
  await delay(1_200);
  await finger.swipe(where, -200, 200);
};
const reads = async ({ finger }: Run, where: Parameters<Finger["swipe"]>[0]) => {
  for (const by of [-180, -220, -160]) {
    await finger.swipe(where, by, 700, 150);
    await delay(350);
  }
};

/** Has the page here built anew from a snapshot. */
const resync = (page: Page) =>
  page.evaluate(() => {
    const { socket, tab } = (window as unknown as ProbeWindow).scrollProbe;
    socket.send(JSON.stringify({ t: "resync-req", tab, reason: "scroll smoke" }));
  });

/** Waits for the first frame that shows something of the `count`th conversation opened. */
const seen = (page: Page, count: number) =>
  page.waitForFunction(
    (name) =>
      (window as unknown as ProbeWindow).scrollProbe
        .replay()
        ?.querySelector(`[data-m^="${name}."]`),
    `open${count}`,
    { polling: "raf" },
  );
const partsLate = (page: Page, ms: number) =>
  page.evaluate((ms) => ((window as unknown as ProbeWindow).scrollProbe.partsLate = ms), ms);

/**
 * Opens conversations scrolled to `share` of them, from one at its end. The person looks on, then
 * scrolls away in the next one at once.
 */
const opening = (
  share: number,
  { late = false, on = THREAD }: { late?: boolean; on?: Parameters<Finger["swipe"]>[0] } = {},
): Omit<Scene, "query" | "judged"> => ({
  opened: ["open1", "open2"],
  before: async ({ remote }) => {
    await remote("chat.toEnd()");
    await delay(1_500);
  },
  act: async ({ page, finger, remote }) => {
    await remote(`chat.open(700, ${share}, ${late})`);
    await settle();
    await remote(`chat.jump(1e6, "auto")`);
    await delay(1_000);
    await remote(`chat.open(700, ${share}, ${late})`);
    await seen(page, 2);
    for (const by of [240, 300, 240]) {
      await finger.swipe(on, share < 0.5 ? by : -by, 160);
      await delay(300);
    }
    await settle();
  },
});
/** Opens one, and has `leave` interrupt it while only its first part is there. */
const interrupted = (leave: (run: Run) => Promise<unknown>): Omit<Scene, "query" | "judged"> => ({
  opened: ["open1"],
  before: opening(1).before!,
  act: async (run) => {
    await partsLate(run.page, 5_000);
    await run.remote("chat.open(1500, 0.6)");
    await seen(run.page, 1);
    await leave(run);
    await partsLate(run.page, 0);
    await run.page.evaluate(() => (window as unknown as ProbeWindow).scrollProbe.arrive());
    await delay(3_000);
    await settle();
  },
});

const COMPUTER = { width: 1000, height: 760 };
const byWheel: Omit<Scene, "query"> = {
  judged: "thread",
  viewport: COMPUTER,
  before: middle,
  act: async (run) => {
    await reads(run, THREAD);
    await settle();
  },
};

const SCENES: Record<string, Scene> = {
  // A long conversation at rest.
  read: {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async (run) => {
      await reads(run, THREAD);
      await settle();
    },
  },
  fling: {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async (run) => {
      await fling(run, THREAD);
      await settle();
    },
  },
  // Again while the last one still runs, then the other way.
  "fling-again": {
    query: "turns=60",
    judged: "thread",
    before: middle,
    act: async ({ finger }) => {
      for (const by of [-240, -240, -240, 240, 240, -200]) {
        await finger.swipe(THREAD, by, 130);
        await delay(320);
      }
      await settle();
    },
  },
  // The same with a page that scrolls as a whole.
  "page-read": {
    query: "turns=40&whole=1",
    judged: "page",
    before: middle,
    act: async (run) => {
      await reads(run, PAGE);
      await settle();
    },
  },
  "page-fling": {
    query: "turns=40&whole=1",
    judged: "page",
    before: middle,
    act: async (run) => {
      await fling(run, PAGE);
      await settle();
    },
  },
  "virtual-read": {
    query: "turns=80&virtual=1",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd()");
      await delay(3_000);
    },
    act: async (run) => {
      await reads(run, THREAD);
      await reads(run, THREAD);
      await settle();
    },
  },
  "virtual-fling": {
    query: "turns=80&virtual=1",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd()");
      await delay(3_000);
    },
    act: async ({ finger }) => {
      for (const by of [-260, -260, -260]) {
        await finger.swipe(THREAD, by, 130);
        await delay(900);
      }
      await settle();
    },
  },
  // The browser itself keeps the page's place there.
  "virtual-flow": {
    query: "turns=80&virtual=flow",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd()");
      await delay(3_000);
    },
    act: async (run) => {
      await reads(run, THREAD);
      for (const by of [-260, -260]) {
        await run.finger.swipe(THREAD, by, 130);
        await delay(900);
      }
      await settle();
    },
  },
  // Up through a long conversation while its last reply is being written.
  "virtual-stream": {
    query: "turns=80&virtual=1",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true)");
      await delay(4_000);
    },
    act: async (run) => {
      await reads(run, THREAD);
      for (const by of [-260, -260]) {
        await run.finger.swipe(THREAD, by, 130);
        await delay(900);
      }
      await settle();
      await run.remote("chat.stream(false)");
    },
  },
  // Up to where the page loads what was said before.
  older: {
    query: "turns=16&older=24",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.at(0.3)");
      await delay(1_500);
    },
    act: async (run) => {
      for (const by of [-240, -300, -300, -240, -300]) {
        await run.finger.swipe(THREAD, by, 130);
        await delay(1_100);
      }
      await settle();
    },
  },
  // Another conversation, of thousands of nodes: what is in sight of it is there first and the rest
  // after it. The person looks on, then scrolls up in the next one at once.
  open: { ...opening(1), query: "turns=40", judged: "thread" },
  // The same with one the page opens where it was left, at its top, or not far below that.
  "open-middle": { ...opening(0.6), query: "turns=40", judged: "thread" },
  "open-top": { ...opening(0), query: "turns=40", judged: "thread" },
  "open-near-top": { ...opening(0.001), query: "turns=40", judged: "thread" },
  "open-page-top": { ...opening(0, { on: PAGE }), query: "turns=40&whole=1", judged: "page" },
  // The page scrolls to its end only right before it is shown.
  "open-late": { ...opening(1, { late: true }), query: "turns=40", judged: "thread" },
  // Two quick swipes, in a conversation that is there and in one that is only just seen: they go as
  // far in both.
  "open-fling": {
    query: "turns=40",
    judged: "thread",
    before: opening(1).before!,
    act: async ({ page, remote, finger, faults }) => {
      const flung = async () => {
        const from = now();
        for (let time = 0; time < 2; time += 1) await finger.swipe(THREAD, -400, 100);
        await settle();
        const { thread } = await page.evaluate(
          () => (window as unknown as ProbeWindow).scrollProbe.frames,
        );
        return wentFrom(thread!, from);
      };
      await remote("chat.open(4000)");
      await settle();
      const whole = await flung();
      await remote("chat.open(4000)");
      await seen(page, 2);
      const at = now();
      const part = await flung();
      if (part < 0.8 * whole)
        faults.push({ kind: "cut short", at, since: 0, path: [whole, part].map(Math.round) });
    },
  },
  // One opened in its middle is read on down past what came first, while the rest is late.
  "open-read-on": {
    query: "turns=40",
    judged: "thread",
    before: opening(1).before!,
    act: async ({ page, remote, finger }) => {
      await partsLate(page, 600);
      await remote("chat.open(1500, 0.5)");
      await seen(page, 1);
      for (let time = 0; time < 2; time += 1) await finger.swipe(THREAD, 400, 200);
      await partsLate(page, 0);
      await delay(1_500);
      await finger.swipe(THREAD, 200, 400, 100);
      await settle();
    },
  },
  // The connection is lost, or the person looks at another tab, while only some of it is there.
  "open-offline": {
    ...interrupted(async ({ page, remote }) => {
      await page.evaluate(() => (window as unknown as ProbeWindow).scrollProbe.socket.close());
      for (let time = 0; time < 5; time += 1) await remote("chat.think()");
    }),
    query: "turns=40",
    judged: "thread",
  },
  "open-tab": {
    ...interrupted(async ({ page }) => {
      await page.locator(".tab-activate").last().click();
      await delay(300);
      await page.locator(".tab-activate").first().click();
    }),
    query: "turns=40",
    judged: "thread",
    viewport: COMPUTER,
    before: async (run) => {
      await opening(1).before!(run);
      const { page } = run;
      if ((await page.locator(".tab-activate").count()) > 1) return;
      const tab = await page.evaluate(() => (window as unknown as ProbeWindow).scrollProbe.tab);
      await page.evaluate(
        (message) =>
          (window as unknown as ProbeWindow).scrollProbe.socket.send(JSON.stringify(message)),
        { t: "nav", tab, action: "newtab" },
      );
      await page.locator(".tab-activate").nth(1).click();
      await delay(1_500);
      await page.locator(".tab-activate").first().click();
      await delay(1_500);
    },
  },
  // Something above what is being read opens and closes, with the person at rest.
  "above-changes": {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async ({ finger, remote }) => {
      await finger.swipe(THREAD, -160, 500, 150);
      await delay(1_600);
      for (let time = 0; time < 4; time += 1) {
        await remote("chat.think()");
        await delay(900);
      }
      await settle();
    },
  },
  // Nobody touches the phone while a reply is written and what is under it goes.
  nobody: {
    query: "turns=20",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true)");
      await delay(2_000);
    },
    act: async ({ remote }) => {
      for (let time = 0; time < 5; time += 1) {
        await delay(900);
        await remote("chat.shorten()");
      }
      await remote("chat.stream(false)");
      await settle();
    },
  },
  // A finger put down to stop the glide.
  stop: {
    query: "turns=60",
    judged: "thread",
    before: middle,
    act: async ({ finger }) => {
      await finger.swipe(THREAD, -260, 130);
      await delay(260);
      await finger.tap(THREAD);
      await settle();
    },
  },
  // A reply is being written.
  "stream-above": {
    query: "turns=40",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true)");
      await delay(4_000);
    },
    act: async (run) => {
      await reads(run, THREAD);
      await delay(1_500);
      await run.finger.swipe(THREAD, -240, 130);
      await settle();
      await run.remote("chat.stream(false)");
    },
  },
  // The same with a page too busy to answer at once.
  "stream-busy": {
    query: "turns=40",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true); chat.busy(130)");
      await delay(4_000);
    },
    act: async (run) => {
      await reads(run, THREAD);
      await delay(1_500);
      await run.finger.swipe(THREAD, -240, 130);
      await settle();
      await run.remote("chat.stream(false); chat.busy(0)");
      await delay(800);
    },
  },
  "stream-end": {
    query: "turns=40",
    judged: "thread",
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true)");
      await delay(4_000);
    },
    act: async ({ finger, remote }) => {
      // To the end once more, where the person then stays.
      await finger.swipe(THREAD, 160, 400, 100);
      await delay(4_000);
      await remote("chat.stream(false)");
      await settle();
    },
  },
  // Pictures that say no size of their own, held back by their server for each side.
  images: {
    query: "turns=40&images=1200",
    judged: "thread",
    before: middle,
    act: async (run) => {
      await reads(run, THREAD);
      await fling(run, THREAD);
      await settle();
    },
  },
  // They come while nobody scrolls, above what is in sight of a page that lets it move for them.
  "images-unanchored": {
    query: "turns=40&images=3500&unanchored=1",
    judged: "thread",
    before: middle,
    act: () => delay(8_000),
  },
  "images-rebuild": {
    query: "turns=40&images=300",
    judged: "thread",
    before: async (run) => {
      await middle(run);
      await delay(1_500);
    },
    act: async (run) => {
      await run.finger.swipe(THREAD, -200, 700, 150);
      await delay(900);
      await resync(run.page);
      await settle();
      await run.finger.swipe(THREAD, -200, 700, 150);
      await settle();
    },
  },
  // Other fonts here, as Safari has: the lines wrap elsewhere, and the page is longer than there.
  "longer-here": {
    query: "turns=30",
    judged: "thread",
    css: LONGER,
    before: async ({ remote }) => {
      await remote("chat.at(0.9)");
      await delay(1_500);
    },
    act: async (run) => {
      await reads(run, THREAD);
      // To the end of it, as far as it goes here.
      for (let time = 0; time < 6; time += 1) {
        await run.finger.swipe(THREAD, 300, 100);
        await delay(500);
      }
      await settle();
    },
  },
  "stream-longer-here": {
    query: "turns=30",
    judged: "thread",
    css: LONGER,
    before: async ({ remote }) => {
      await remote("chat.toEnd(); chat.stream(true)");
      await delay(4_000);
    },
    act: async ({ finger, remote }) => {
      for (let time = 0; time < 3; time += 1) {
        await finger.swipe(THREAD, 240, 160);
        await delay(1_500);
      }
      await remote("chat.stream(false)");
      await settle();
    },
  },
  // The page's own script scrolls: with the person at rest, then as they scroll.
  "page-scrolls": {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async ({ finger, remote }) => {
      await finger.swipe(THREAD, 120, 500, 150);
      await delay(1_200);
      await remote("chat.jump(900, 'smooth')");
      await delay(2_500);
      await remote("chat.jump(-600, 'auto')");
      await delay(2_000);
      await finger.swipe(THREAD, 200, 500, 100);
      await remote("chat.jump(700, 'smooth')");
      await settle();
    },
  },
  // Up by wheel on a computer, in a page where not all goes as far as is scrolled.
  drift: { ...byWheel, query: "turns=40&drift=60" },
  "drift-back": { ...byWheel, query: "turns=40&drift=-60" },
  pinned: { ...byWheel, query: "turns=40&pinned=1" },
  // An artifact: another site's page in a frame.
  "artifact-read": {
    query: artifact(),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 1400 })");
      await delay(1_800);
    },
    act: async (run) => {
      await reads(run, ARTIFACT);
      await settle();
    },
  },
  "artifact-fling": {
    query: artifact(),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 1400 })");
      await delay(1_800);
    },
    act: async (run) => {
      await fling(run, ARTIFACT);
      await settle();
    },
  },
  // Its own script scrolls it, and the person goes on from there at once.
  "artifact-jump": {
    query: artifact(),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 800 })");
      await delay(1_800);
    },
    act: async ({ remote, finger, rtt }) => {
      for (let time = 0; time < 2; time += 1) {
        await remote("chat.tell({ jump: 300 })");
        await delay(rtt / 2 + 350);
        await finger.swipe(ARTIFACT, 240, 700, 100);
        await settle();
      }
    },
  },
  "artifact-smooth": {
    query: artifact("smooth=1"),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 1400 })");
      await delay(1_800);
    },
    act: async (run) => {
      await reads(run, ARTIFACT);
      await fling(run, ARTIFACT);
      await settle();
    },
  },
  // Its script adds a font, which is no reason to send the frame again.
  "artifact-font": {
    query: artifact(),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 1400 })");
      await delay(1_800);
    },
    act: async ({ remote, finger, rtt }) => {
      await remote("chat.tell('font')");
      await delay(Math.max(0, 420 - rtt / 2));
      await finger.swipe(ARTIFACT, -260, 130);
      await delay(1_600);
      await finger.swipe(ARTIFACT, 260, 130);
      await settle();
    },
  },
  "artifact-images-late": {
    query: artifact("images=1500"),
    judged: "artifact",
    act: async (run) => {
      await run.finger.swipe(ARTIFACT, 260, 130);
      await delay(900);
      await run.finger.swipe(ARTIFACT, 260, 130);
      await delay(1_200);
      await run.finger.swipe(ARTIFACT, -200, 200);
      await settle();
    },
  },
  "artifact-images-missing": {
    query: artifact("images=0&missing=1"),
    judged: "artifact",
    before: async ({ remote }) => {
      await remote("chat.tell({ jump: 1400 })");
      await delay(1_800);
    },
    act: async (run) => {
      await fling(run, ARTIFACT);
      // To the end, which is not where the page has it.
      for (let time = 0; time < 5; time += 1) {
        await run.finger.swipe(ARTIFACT, 300, 100);
        await delay(400);
      }
      await settle();
    },
  },
  "artifact-panel": {
    query: artifact(),
    judged: "panel",
    before: async ({ remote }) => {
      await remote("chat.tell({ show: '#panel' })");
      await delay(1_800);
    },
    act: async ({ finger }) => {
      const panel = { path: ["#artifact"], on: "#panel" };
      await finger.swipe(panel, 200, 130);
      await delay(1_200);
      await finger.swipe(panel, -120, 160);
      await settle();
    },
  },
  // A picture comes above a box that is scrolled, as the page around it is, and nobody touches either.
  "artifact-panel-picture": {
    query: artifact(),
    judged: "panel",
    before: async ({ remote }) => {
      await remote("chat.tell({ panel: 600 })");
      await delay(900);
      await remote("chat.tell({ show: '#panel' })");
      await delay(900);
    },
    act: async ({ remote }) => {
      await remote("chat.tell('picture')");
      await settle();
    },
  },
  // A block of code scrolled sideways.
  code: {
    query: "turns=12",
    judged: "code",
    before: async ({ remote }) => {
      await remote("document.querySelector('.code-scroll').scrollIntoView({ block: 'center' })");
      await delay(1_800);
    },
    act: async ({ finger }) => {
      const code = { on: ".code-scroll", axis: "x" as const };
      await finger.swipe(code, 180, 140);
      await delay(1_000);
      await finger.swipe(code, -120, 160);
      await delay(600);
      await finger.swipe(code, 140, 500, 120);
      await settle();
    },
  },
  // The address bar goes away as the page scrolls, and comes back.
  "address-bar": {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async ({ page, finger }) => {
      const swipe = finger.swipe(THREAD, 260, 130);
      await delay(200);
      await page.setViewportSize({ width: PHONE.width, height: PHONE.height + 80 });
      await swipe;
      await delay(1_600);
      const back = finger.swipe(THREAD, -260, 130);
      await delay(200);
      await page.setViewportSize(PHONE);
      await back;
      await settle();
    },
  },
  // The page is built anew from a snapshot, with a finger on it and while it coasts.
  rebuild: {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async ({ page, finger }) => {
      const slow = finger.swipe(THREAD, -260, 900, 100);
      await delay(200);
      await resync(page);
      await slow;
      await delay(1_200);
      const quick = finger.swipe(THREAD, -260, 130);
      await delay(120);
      await resync(page);
      await quick;
      await settle();
    },
  },
  // The connection is lost while a finger scrolls, and comes back.
  offline: {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async ({ page, finger }) => {
      await finger.swipe(THREAD, -200, 400, 100);
      await delay(700);
      const slow = finger.swipe(THREAD, -260, 700, 100);
      await delay(150);
      await page.evaluate(() => (window as unknown as ProbeWindow).scrollProbe.socket.close());
      await slow;
      await delay(300);
      await finger.swipe(THREAD, -200, 400, 100);
      await delay(5_000);
      await finger.swipe(THREAD, 160, 400, 100);
      await settle();
    },
  },
  // Another device of the same person, in its own session of the same remote browser. A second page
  // on this session would take it over, and this one would show nothing more.
  "two-viewers": {
    query: "turns=40",
    judged: "thread",
    before: middle,
    act: async (run) => {
      const opening = openViewer(run.rtt, { width: 1000, height: 700 });
      const other = opening.then(async ({ page, sid }) => {
        const remote = await openFixture(page, sid, "turns=40");
        await remote("chat.toEnd(); chat.stream(true)");
      });
      await Promise.all([fling(run, THREAD), other]);
      await fling(run, THREAD);
      await settle();
      await (await opening).context.close();
    },
  },
};

// ------------------------------------------------------------------------------ the run

interface Row {
  scene: string;
  rtt: number;
  runs: number;
  faulty: number;
  faults: number;
  /** The furthest anything moved by itself, in pixels. */
  worst: number;
  detail: (Fault & { round: number; trace: string[] })[];
}
interface Collected {
  frames: Record<string, Frame[]>;
  own: OwnScroll[];
  pressed: number;
}

for (const name of only ?? []) assert(name in SCENES, `no scene ${name}`);
const rows: Row[] = [];
const kept: unknown[] = [];
let failed = false;
try {
  for (const rtt of links)
    for (const [name, scene] of Object.entries(SCENES)) {
      if (only && !only.includes(name)) continue;
      const row: Row = { scene: name, rtt, runs: 0, faulty: 0, faults: 0, worst: 0, detail: [] };
      rows.push(row);
      const { context, page, sid } = await openViewer(rtt, scene.viewport ?? PHONE, scene.css);
      const finger = await createFinger(page, args.webkit || scene.viewport !== undefined);
      for (let round = 0; round < rounds; round += 1) {
        const remote = await openFixture(page, sid, scene.query);
        const run: Run = { page, remote, finger, rtt, faults: [] };
        await scene.before?.(run);
        finger.gestures.length = 0;
        await remote("chat.watch()");
        await page.evaluate(
          (watched) => (window as unknown as ProbeWindow).scrollProbe.follow(watched),
          WATCHED,
        );
        await delay(300);
        await scene.act(run);
        const seen = await page.evaluate(() => {
          const { frames, wire, calls } = (window as unknown as ProbeWindow).scrollProbe;
          return { frames, wire, calls };
        });
        const theirs = (await remote("chat.collect()")) as Collected;
        const frames = seen.frames[scene.judged] ?? [];
        assert(
          finger.gestures.length === 0 ||
            frames.some(([, , , moved]) => Math.abs(moved) >= FRAME_PX),
          `${name}: no swipe scrolled anything`,
        );
        const wheels = seen.wire.filter(({ dir }) => dir === "wheel").map(({ at }) => at);
        const faults = [
          ...run.faults,
          ...findFaults(frames, finger.gestures, theirs.own, wheels),
          ...sentByNobody(seen.wire, finger.gestures),
          ...(scene.apart ? [] : endedApart(frames, theirs.frames[scene.judged] ?? [])),
          ...openedElsewhere(
            frames,
            theirs.frames[scene.judged] ?? [],
            scene.opened ?? [],
            finger.gestures,
            theirs.own,
          ),
          ...(theirs.pressed > 0
            ? [{ kind: "pressed" as const, at: now(), since: 0, path: [theirs.pressed] }]
            : []),
        ];
        row.runs += 1;
        if (faults.length > 0) row.faulty += 1;
        row.faults += faults.length;
        for (const fault of faults) {
          row.worst = Math.max(row.worst, ...fault.path.map(Math.abs));
          row.detail.push({ ...fault, round, trace: trace(fault, seen.wire, seen.calls) });
        }
        if (args.keep)
          kept.push({ scene: name, rtt, round, gestures: [...finger.gestures], seen, theirs });
      }
      report(row);
      await context.close();
    }
} catch (error) {
  failed = true;
  console.error(error);
  console.error(gateway.logs().slice(-4_000));
} finally {
  await writeArtifact("scroll-smoke.json", `${JSON.stringify(rows, null, 1)}\n`);
  if (args.logs) console.log(gateway.logs());
  if (args.keep) await writeArtifact("scroll-smoke-frames.json", JSON.stringify(kept));
  await browser.close();
  await link.stop();
  await gateway.stop();
  fixture.close();
  clearTimeout(timer);
}
const total = rows.reduce((sum, { faults }) => sum + faults, 0);
console.log(total === 0 ? "Nothing moved by itself." : `${total} faults.`);
process.exit(failed || total > 0 ? 1 : 0);

/** What was going on around a fault: positions sent and received, and scrolls written here. */
function trace(fault: Fault, wire: Wire[], calls: Call[]): string[] {
  const from = fault.at - 1_500;
  const to = fault.at + 700;
  return [
    ...wire.map(({ at, dir, node, x, y }) => ({
      at,
      text: y === undefined ? dir : `${dir} ${node} ${Math.round(x!)},${Math.round(y)}`,
    })),
    ...calls.map(({ at, how, node, y }) => ({
      at,
      text: `write ${how} ${node} ${Math.round(y)}`,
    })),
  ]
    .filter(({ at }) => at >= from && at <= to)
    .sort((a, b) => a.at - b.at)
    .map(({ at, text }) => `${Math.round(at - fault.at)} ${text}`);
}

function report({ scene, rtt, runs, faulty, faults, worst, detail }: Row) {
  console.log(
    `${`${scene} rtt${rtt}`.padEnd(32)} ${faulty}/${runs} runs, ${faults} faults` +
      (faults > 0 ? `, up to ${worst} px` : ""),
  );
  if (faults === 0) return;
  for (const { kind, since, path, round, trace } of detail) {
    console.log(`    round ${round}: ${kind}, ${since} ms after the finger: ${path.join(" ")} px`);
    if (args.trace) for (const line of trace) console.log(`        ${line}`);
  }
}
