// How long picture mode takes to answer a hand, and how scrolling looks there: a real gateway, a
// real remote Chromium on a private display, and the real viewer in a second Chromium, against a
// page in the shape of claude.ai's whose lines carry barcodes, so that every picture says which part
// of the page it shows.
//   pnpm bench:picture                              (writes artifacts/picture-bench.json)
//   pnpm bench:picture --out before.json --path grab --rtt 130 --only wheel,drag --device phone
//   pnpm bench:picture --like                       (lines that are all alike, and what comes and goes)
//   pnpm bench:picture --numbered                   (a list, whose lines differ by a number)
//   pnpm bench:picture --code                       (half of it is code, whose lines are higher here)
//   pnpm bench:picture --only changes               (lines out of sight change between two scrolls, or in one)
//   pnpm bench:picture --compare before.json after.json
//   pnpm test:picture-scroll                        (--check: fails when the picture waits for the
//                                                    page, or shows it wrong)
//
// `press` and `wheel` are single actions on a still page, from the input event to the canvas that
// shows its answer. The stages, each the time since the one before (medians, so they need not add
// up): "sent" the viewer's message leaves, "gateway" it is there, "dispatched" the gateway hands
// Chromium the input, "page" the page has it, "encoded" the gateway has the frame that shows it,
// "arrived" the viewer has it, "decoded", "drawn".
//
// `drag` is a finger that moves, lets go at speed and leaves the rest to momentum, `wheels` a
// trackpad. They say how far the picture is behind the hand, how often it changes, and what is wrong
// in it: lines not there yet, lines that disagree, a header or composer that moved. Where the picture
// is clear, the lines are those of the page itself under it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type CDPSession, type Page } from "playwright";
import { ownDisplay } from "../packages/gateway/src/browser/own-display.test-util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { percentile } from "./lib/ack-harness.mts";
import { writeArtifact } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { needsEncoder } from "./lib/encoder.mts";
import { slowProxy, type SlowProxy } from "./lib/slow-link.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

const STAGES = [
  "sent",
  "gateway",
  "dispatched",
  "page",
  "encoded",
  "arrived",
  "decoded",
  "drawn",
] as const;
type Stage = (typeof STAGES)[number];
type Row = Record<string, number | number[] | Partial<Record<Stage, number>>>;
type Result = Record<string, Row>;

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    /** grab: the display with H.264; cast: Chromium's screencast with H.264; jpeg: without H.264. */
    path: { type: "string", default: "grab,cast" },
    device: { type: "string", default: "phone,desktop" },
    rtt: { type: "string", default: "40,130,300" },
    loss: { type: "string", default: "0.02" },
    /** Megabits a second the link carries down; 0 does not limit it. */
    mbps: { type: "string", default: "0" },
    only: { type: "string", default: "press,wheel,wheels,drag" },
    rounds: { type: "string", default: "8" },
    /** The page inside another site's, as an artifact is. */
    framed: { type: "boolean", default: false },
    /** Lines that all say the same, and a button and a header that come and go as it scrolls. */
    like: { type: "boolean", default: false },
    /** Lines that differ by a number, and are some lines further up where the page is replayed. */
    numbered: { type: "boolean", default: false },
    /** Code, which this computer draws with another font, and whose lines are 2 px higher then. */
    code: { type: "boolean", default: false },
    /** Milliseconds of every 100 the page keeps its main thread to itself. */
    busy: { type: "string", default: "0" },
    /** A video of so many pixels a side plays in the page: more than a slow link carries. */
    play: { type: "string", default: "0" },
    /** The gateway, its browser and encoder run on this many processors; 0 does not limit them. */
    cpus: { type: "string", default: "4" },
    logs: { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
    check: { type: "boolean", default: false },
  },
});

if (args.compare) {
  const [before, after] = (await Promise.all(
    positionals.map(async (file) => JSON.parse(await readFile(file, "utf8"))),
  )) as Result[];
  assert(before && after, "--compare takes two results");
  console.log("| scenario | measure | before | after |\n| - | - | -: | -: |");
  for (const [name, a] of Object.entries(before))
    for (const [measure, value] of Object.entries(a))
      if (typeof value === "number" && after[name])
        console.log(`| ${name} | ${measure} | ${value} | ${String(after[name][measure])} |`);
  process.exit(0);
}
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
if (args.path !== "jpeg") needsEncoder();
/** The browser that is read off a display has one, never the desktop this was started from. */
const display = args.path!.includes("grab") ? await ownDisplay() : undefined;

const list = (value: string) => value.split(",").filter(Boolean);
const rounds = Number(args.rounds);
const only = new Set(list(args.only!));
const timer = watchdog(1_800_000);
const OWNER = "picture-bench";
const headers = { "x-mirror-e2e-owner": OWNER };
/** The link's times are on this process's performance clock; the others are the wall clock's. */
const wall = (at: number | undefined) => at && at + performance.timeOrigin;
const round1 = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) ? NaN : Math.round(value * 10) / 10;
const p = (values: number[], at: number) => Math.round(percentile(values, at) ?? NaN);

const html = await readFile(new URL("./fixtures/picture/page.html", import.meta.url));
/** The same page as another site's, inside one that has nothing of its own. */
const framed = (port: number) =>
  `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><script>bench={}</script>
   <style>html,body{margin:0;height:100%}iframe{border:0;display:block;width:100%;height:100%}</style>
   <iframe src="http://localhost:${port}/"></iframe>`;
const fixture = createServer((request, response) => {
  if (request.url === "/favicon.ico") return void response.writeHead(404).end();
  const { port } = fixture.address() as { port: number };
  response
    .writeHead(200, { "content-type": "text/html; charset=utf-8" })
    .end(request.url === "/framed" ? framed(port) : html);
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;

interface GatewayEvent {
  at: number;
  kind: string;
  method?: string;
  detail?: string;
}
interface Picture {
  at: number;
  top?: number;
  torn: number;
  old: number;
  seam: number;
  covered: number;
  smeared: number;
  astray: number;
  color?: number[];
}
interface Trace {
  sent: { at: number; kind: string; bytes: number }[];
  got: { at: number; seq?: number; bytes: number; answer?: boolean }[];
  decoded: (Partial<Picture> & { at: number; seq?: number })[];
  shown: Picture[];
  events: { at: number; type: string; y: number; dy?: number }[];
}
interface Place {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
}
type Bench = Window & {
  bench: {
    socket: WebSocket;
    /** How far down each line of the page is, once that has changed. */
    places?: Record<number, number>;
    place(): Place | null;
    /** How far down the page itself is here, and how much of it still has the picture's width. */
    replayed(): { top: number; fitted: number };
    read(point?: { x: number; y: number }): Picture | null;
    watch(point?: { x: number; y: number }): void;
    stop(): Trace;
  };
};

const DEVICES = {
  phone: {
    viewport: { width: 390, height: 740 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
  desktop: { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 },
};
const BUTTON = { x: 210, y: 24 };
const STEP_MS = 16;

const result: Result = {};
/** What `--check` found wrong. */
const wrong: string[] = [];
/** Far below the round trip a check is made at, and above what a slow machine takes for a frame. */
const AT_ONCE_MS = 150;
const MOST_BACK_PX = 3;
/** As the page changes, it and its picture are not of the same moment for a frame or two. */
const MOST_WRONG_MS = 100;
/** A third of a line. */
const SEAM_PX = 12;
/** A round in which the picture stood still for longer, while it was to move, is told in the log. */
const LONG_GAP_MS = 500;
/** So often a moment. */
const TOLD_MS = 100;
const expectation = (key: string, what: string, holds: boolean) => {
  if (args.check && !holds) wrong.push(`${key}: ${what}`);
};

async function runPath(path: string) {
  const probePort = await freePort();
  const gateway = await startE2EGateway({
    scratch: await ScratchDirectory.make("picture-bench"),
    password: "picture-bench-only",
    command: [
      "exec",
      "tsx",
      "--import",
      resolve("scripts/lib/gateway-probe.mjs"),
      "packages/gateway/src/main.ts",
    ],
    env: {
      MIRROR_START_URL: "about:blank",
      CHROME_HEADFUL: path === "grab" ? "1" : "0",
      ...(path === "grab" ? {} : { MIRROR_SCREEN_GRAB: "0" }),
      RESPONSE_PROBE_PORT: String(probePort),
    },
    logLimit: 200_000,
  });
  const cpus = Number(args.cpus);
  const all = availableParallelism();
  if (cpus > 0 && cpus < all)
    // What it starts from now on inherits this: the production host has four.
    execFileSync("taskset", ["-acp", `${all - cpus}-${all - 1}`, String(gateway.child.pid)]);
  await gateway.ready(60_000);
  const link = await slowProxy(Number(new URL(gateway.origin).port), {
    rttMs: 0,
    jitterMs: 0,
    stallRate: 0,
    lossRate: 0,
  });
  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    // A canvas the probe can read without waiting for a software GPU.
    args: [
      "--disable-accelerated-2d-canvas",
      `--host-resolver-rules=MAP ${new URL(gateway.origin).host} 127.0.0.1:${link.port}`,
    ],
  });
  try {
    for (const device of list(args.device!) as (keyof typeof DEVICES)[])
      for (const rtt of list(args.rtt!).map(Number))
        await runDevice(path, device, rtt, gateway.origin, probePort, link);
  } finally {
    if (args.logs) console.log(gateway.logs());
    await browser.close();
    await link.stop();
    await gateway.stop();
  }

  async function runDevice(
    path: string,
    device: keyof typeof DEVICES,
    rtt: number,
    origin: string,
    probePort: number,
    link: SlowProxy,
  ) {
    link.config = {
      rttMs: rtt,
      jitterMs: rtt / 20,
      stallRate: 0,
      lossRate: 0,
      bytesPerMs: Number(args.mbps) * 125,
    };
    const context = await browser.newContext({ ...DEVICES[device], extraHTTPHeaders: headers });
    await context.addInitScript(`{
      const Native = WebSocket;
      window.WebSocket = class extends Native {
        constructor(url, protocols) {
          const address = new URL(url, location.href);
          address.searchParams.set("e2e-owner", "${OWNER}");
          super(address, protocols);
        }
      };
      ${path === "jpeg" ? "delete window.VideoDecoder;" : ""}
    }`);
    await context.addInitScript({ path: resolve("scripts/fixtures/picture/viewer-probe.js") });
    const session = await context.request.post(`${origin}/api/client/session`, {
      data: { clientKey: randomUUID() },
    });
    assert(session.ok(), await session.text());
    const { sid } = (await session.json()) as { sid: string };
    const page = await context.newPage();
    await page.goto(`${origin}/?sid=${sid}&e2e-owner=${OWNER}`);
    const tabs = async () =>
      (
        (await (await fetch(`${origin}/__e2e/state?sid=${sid}`, { headers })).json()) as {
          tabs: { tab: string; url: string }[];
        }
      ).tabs;
    await page.waitForFunction(() => (window as unknown as Bench).bench.socket?.readyState === 1);
    const tab = await waitFor("a tab", async () => (await tabs())[0]?.tab, {
      timeoutMs: 20_000,
      pollMs: 100,
    });
    const say = (message: object) =>
      page.evaluate(
        (text) => (window as unknown as Bench).bench.socket.send(text),
        JSON.stringify(message),
      );
    await say({
      t: "nav",
      tab,
      action: "go",
      url:
        fixtureUrl +
        (args.framed
          ? "framed"
          : args.like
            ? "?like"
            : args.numbered
              ? "?numbered"
              : args.code
                ? "?code"
                : ""),
    });
    // The page first, then its picture: a capture cannot begin on a page that is being left.
    await page.waitForFunction(
      () => {
        const replay = document.querySelector<HTMLIFrameElement>("#mirror-host iframe");
        const page = replay?.contentDocument;
        const inner = page?.querySelector("iframe")?.contentDocument ?? page;
        return (inner?.querySelectorAll(".row").length ?? 0) > 100;
      },
      null,
      { timeout: 60_000, polling: 100 },
    );
    const video = path === "jpeg" ? {} : { video: true };
    await say({ t: "mode", tab, mode: "px", quality: "balanced", ...video });
    const remote = async (expression: string): Promise<unknown> => {
      const response = await fetch(`${origin}/__e2e/evaluate`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ sid, tab, expression }),
      });
      assert(response.ok, await response.clone().text());
      return ((await response.json()) as { value: unknown }).value;
    };
    await page
      .waitForFunction(
        () => {
          const { bench } = window as unknown as Bench;
          return (
            document.querySelector('#mirror-host[data-input-ready="true"]') !== null &&
            (bench.read()?.covered ?? 0) > 0.9
          );
        },
        null,
        { timeout: 60_000, polling: 100 },
      )
      .catch(async (error: unknown) => {
        // It has happened on CI and nowhere else: what there was then is all that can be known of it.
        const seen = await page.evaluate(() => {
          const { bench } = window as unknown as Bench;
          const canvas = document.querySelector<HTMLCanvasElement>("canvas.px-canvas");
          return {
            ready: document.querySelector<HTMLElement>("#mirror-host")?.dataset.inputReady,
            canvas: canvas && [canvas.width, canvas.height],
            covered: bench.read()?.covered,
          };
        });
        console.log("no picture yet", JSON.stringify(seen), gateway.logs().slice(-4000));
        throw error;
      });
    if (args.code)
      await page.evaluate(() => {
        const copy = document.querySelector<HTMLIFrameElement>("#mirror-host iframe")!;
        const style = document.createElement("style");
        style.textContent =
          ".code{height:42px!important}.code p{font-family:serif!important;line-height:normal!important}";
        copy.contentDocument!.documentElement.append(style);
      });
    await delay(2_500);
    if (args.check && device === "desktop") {
      await remote("bench.renew()");
      await delay(2_500);
    }
    if (Number(args.busy)) await remote(`bench.busy(${Number(args.busy)})`);
    if (Number(args.play)) {
      await remote(`bench.play(${Number(args.play)})`);
      await delay(8_000);
    }
    // The page is up: what follows is the link of the measurement.
    link.config.lossRate = Number(args.loss);
    const cdp = await context.newCDPSession(page);
    const place = (await page.evaluate(() => (window as unknown as Bench).bench.place()))!;
    const key = `${path} ${device} rtt${rtt}`;
    const stats = { key, page, cdp, place, remote, probePort, link };
    if (only.has("press")) await single(stats, "press");
    if (only.has("wheel")) await single(stats, "wheel");
    if (only.has("wheels")) await run(stats, "wheels");
    if (only.has("drag") && device === "phone") await run(stats, "drag");
    if (only.has("changes")) await changes(stats, device === "phone" ? "drag" : "wheels");
    if (args.check) {
      await say({ t: "mode", tab, mode: "dom" });
      await page.waitForFunction(() => !document.querySelector("canvas.px-canvas"));
      await delay(1_000);
      // The page itself again, with the lines where its picture had them.
      const { top, fitted } = await page.evaluate(() =>
        (window as unknown as Bench).bench.replayed(),
      );
      const known =
        !args.framed && !args.like && !args.numbered && !args.code && !only.has("changes");
      const off = known ? Math.abs(top - Number(await remote("bench.place()"))) : 0;
      expectation(key, `the page came back ${Math.round(off)} px off`, off <= 3);
      expectation(key, `${fitted} boxes are as wide as in the picture still`, fitted === 0);
    }
    await context.close();
  }
}

interface Scene {
  key: string;
  page: Page;
  cdp: CDPSession;
  place: Place;
  remote(expression: string): Promise<unknown>;
  probePort: number;
  link: SlowProxy;
}

async function collect({ probePort }: Scene): Promise<GatewayEvent[]> {
  return (
    (await (await fetch(`http://127.0.0.1:${probePort}`)).json()) as { events: GatewayEvent[] }
  ).events;
}
function read({ page }: Scene, point?: { x: number; y: number }) {
  return page.evaluate((at) => (window as unknown as Bench).bench.read(at), point);
}

/** One input on a still page, timed to its picture. */
async function single(scene: Scene, name: "press" | "wheel") {
  const { page, place, remote, link } = scene;
  const phone = scene.key.includes("phone");
  const samples: { total: number; first: number; stages: Partial<Record<Stage, number>> }[] = [];
  let missed = 0;
  for (let round = -1; round < rounds; round += 1) {
    await remote("bench.inputs = []; bench.scrolls = []; bench.presses = []");
    const before = await read(scene, BUTTON);
    assert(before?.top !== undefined && before.color, "the picture shows no line");
    await page.evaluate((at) => (window as unknown as Bench).bench.watch(at), BUTTON);
    await collect(scene);
    const at = { x: place.x + BUTTON.x, y: place.y + (name === "press" ? BUTTON.y : 300) };
    if (name === "press" && phone) await page.touchscreen.tap(at.x, at.y);
    else {
      await page.mouse.move(at.x, at.y);
      if (name === "press") {
        await page.mouse.down();
        await delay(30);
        await page.mouse.up();
      } else await page.mouse.wheel(0, round % 2 ? 120 : -120);
    }
    const settled = await waitFor(
      name,
      async () => {
        const now = await read(scene, BUTTON);
        return name === "press"
          ? Math.abs(now!.color![2]! - before.color![2]!) > 60 || undefined
          : Math.abs((now?.top ?? 0) - before.top!) > 2 || undefined;
      },
      { timeoutMs: 8_000, pollMs: 50 },
    ).catch(() => false);
    await delay(400);
    const trace = await page.evaluate(() => (window as unknown as Bench).bench.stop());
    const events = await collect(scene);
    if (args.trace)
      await writeArtifact(
        `picture-${scene.key.replaceAll(" ", "-")}-${name}-${round}.json`,
        JSON.stringify({ start: before.top, trace, events }),
      );
    if (round < 0) continue;
    // Playwright's wheel on a phone goes a part of the way it was asked for.
    const target = before.top + (trace.events.find(({ type }) => type === "wheel")?.dy ?? 0);
    const moved = (picture: Partial<Picture>) =>
      picture.top !== undefined && Math.abs(picture.top - before.top!) > 2;
    const done = (picture: Partial<Picture>) =>
      name === "press"
        ? picture.color !== undefined && Math.abs(picture.color[2]! - before.color![2]!) > 60
        : picture.top !== undefined && Math.abs(picture.top - target) < 2;
    if (!settled || !trace.shown.some(done)) {
      if (args.trace) console.log(before, trace.shown.at(-1), trace.sent, events);
      missed += 1;
      continue;
    }
    const started = trace.events.find(({ type }) =>
      name === "press" ? type === "mousedown" || type === "touchend" : type === "wheel",
    )!.at;
    const kind = name === "press" ? "down" : "wheel";
    const times: Partial<Record<Stage, number | undefined>> = {};
    times.sent = trace.sent.find((message) => message.kind === kind)?.at;
    const messageAt = times.sent;
    if (messageAt !== undefined)
      times.gateway = wall(link.up.find(({ arrived }) => wall(arrived)! >= messageAt - 1)?.left);
    const input = events.filter(
      (event) =>
        event.method === "Input.dispatchMouseEvent" &&
        event.detail === (name === "press" ? "mousePressed" : "mouseWheel"),
    );
    times.dispatched = input.find(({ kind }) => kind === "command")?.at;
    times.page = ((await remote(
      name === "press" ? "bench.presses[0]" : "bench.scrolls.at(-1)?.[0]",
    )) as number | undefined)!;
    const drawn = trace.shown.find(done)!;
    // The frame that shows it: for a wheel by what it shows, for a press the first after the page.
    const frame =
      name === "wheel"
        ? trace.decoded.find(done)
        : trace.decoded.find(({ at }) => at > times.page! && at <= drawn.at + 1);
    const index = trace.got.findIndex(({ seq }) => seq !== undefined && seq === frame?.seq);
    if (index >= 0) {
      times.encoded = wall(link.down[index]?.arrived);
      times.arrived = trace.got[index]!.at;
    }
    times.decoded = frame?.at;
    times.drawn = drawn.at;
    const stages: Partial<Record<Stage, number>> = {};
    let last = started;
    for (const stage of STAGES) {
      const time = times[stage];
      if (time === undefined) continue;
      stages[stage] = time - last;
      last = time;
    }
    const first = name === "press" ? drawn : trace.shown.find(moved)!;
    samples.push({ total: drawn.at - started, first: first.at - started, stages });
  }
  const totals = samples.map(({ total }) => total);
  const stages = Object.fromEntries(
    STAGES.flatMap((stage) => {
      const of = samples.flatMap((sample) => sample.stages[stage] ?? []);
      return of.length === 0 ? [] : [[stage, p(of, 0.5)]];
    }),
  );
  const key = `${scene.key} ${name}`;
  const row = {
    p50: p(totals, 0.5),
    p95: p(totals, 0.95),
    first: p(
      samples.map(({ first }) => first),
      0.5,
    ),
    missed,
    stages,
  };
  result[key] = row;
  expectation(key, `${missed} without a picture`, missed === 0);
  if (name === "wheel") expectation(key, `moved after ${row.first} ms`, row.first < AT_ONCE_MS);
  console.log(
    `${key.padEnd(30)} p50 ${String(row.p50).padStart(4)}  p95 ${String(row.p95).padStart(4)}` +
      `  moves after ${String(row.first).padStart(4)}  | ` +
      Object.entries(stages)
        .map(([stage, ms]) => `${stage} ${ms}`)
        .join("  ") +
      (missed ? `  MISSED ${missed}` : ""),
  );
}

/** A finger flicks the page, or a trackpad goes on for a while. */
async function moves({ page, place, cdp }: Scene, name: "wheels" | "drag", way: number) {
  const x = place.x + 200;
  const middle = place.y + place.height / 2;
  if (name === "drag") {
    let y = middle - way * -130;
    const touch = (type: string, touchPoints: { x: number; y: number }[]) =>
      cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
    await touch("touchStart", [{ x, y }]);
    const begin = performance.now();
    // 260 px in 240 ms, the last part at 1.2 px a millisecond: an ordinary flick.
    for (let step = 1; step <= 15; step += 1) {
      await delay(Math.max(0, begin + step * STEP_MS - performance.now()));
      const at = (step * STEP_MS) / 240;
      y = middle + way * 130 - way * 260 * (0.8 * at + 0.2 * at * at);
      void touch("touchMove", [{ x, y }]);
    }
    await touch("touchEnd", []);
  } else {
    await page.mouse.move(x, middle);
    const begin = performance.now();
    for (let step = 1; step <= 60; step += 1) {
      await delay(Math.max(0, begin + step * STEP_MS - performance.now()));
      // A trackpad: faster and faster, then its own momentum.
      const speed = step < 15 ? step / 15 : Math.exp(-(step - 15) / 15);
      void page.mouse.wheel(0, way * Math.round(40 * speed));
    }
  }
}

/** Waits until the picture stands still, and gives how far down it is. */
const still = (scene: Scene) =>
  waitFor(
    "a still picture",
    async () => {
      const one = await read(scene);
      await delay(250);
      const two = await read(scene);
      return one?.top !== undefined && one.top === two?.top ? one.top : undefined;
    },
    { timeoutMs: 10_000, pollMs: 50 },
  );

/** For how long there was such a frame, all in all. */
const lasting = <Seen extends { at: number }>(shown: readonly Seen[], is: (one: Seen) => boolean) =>
  shown.reduce((sum, one, nth) => {
    const until = shown[nth + 1]?.at ?? one.at + STEP_MS;
    return sum + (is(one) ? until - one.at : 0);
  }, 0);

/** Many such in a row. */
async function run(scene: Scene, name: "wheels" | "drag") {
  const { page, link, key } = scene;
  const rows: Record<string, number>[] = [];
  let before: Record<string, number> = {};
  const count = Math.max(2, Math.ceil(rounds / 2));
  for (let round = -1; round < count; round += 1) {
    // Up and down in turn: a finger that goes down shows what is above.
    const way = round % 2 ? 1 : -1;
    await scene.remote("bench.inputs = []; bench.scrolls = []");
    const start = await still(scene);
    await page.evaluate(() => (window as unknown as Bench).bench.watch());
    await collect(scene);
    const downBefore = link.down.length;
    await moves(scene, name, way);
    await delay(3_000);
    const trace = await page.evaluate(() => (window as unknown as Bench).bench.stop());
    const events = await collect(scene);
    if (args.trace)
      await writeArtifact(
        `picture-${key.replaceAll(" ", "-")}-${name}-${round}.json`,
        JSON.stringify({ start, trace, events, down: link.down.slice(downBefore) }),
      );
    const measured = measure(name, way, start, trace, events);
    // The first begins with nothing known of where the page replayed belongs: it may be slower.
    if (round < 0) {
      before = measured;
      continue;
    }
    rows.push(measured);
    const top = args.framed ? trace.shown.at(-1)!.top : Number(await scene.remote("bench.place()"));
    rows.at(-1)!.offPage = Math.abs(trace.shown.at(-1)!.top! - top!);
    rows.at(-1)!.megabits =
      Math.round(
        (link.down.slice(downBefore).reduce((sum, { bytes }) => sum + bytes, 0) * 8) / 1e5,
      ) / 10;
  }
  const row = Object.fromEntries(
    Object.keys(rows[0]!).map((measure) => {
      const values = rows.map((one) => one[measure]!).filter(Number.isFinite);
      // Mistakes count at their worst, times at their middle.
      const at = /worst|torn|seam|smeared|back|off/.test(measure) ? 1 : 0.5;
      return [measure, round1(percentile(values, at) ?? undefined)];
    }),
  );
  row.torn = Math.max(row.torn!, before.torn!);
  row.blankFirst = before.blankWorst!;
  result[`${key} ${name}`] = row;
  const { late, glidePx, smeared, back, torn, seam, seamMs, offPage, blankWorst, blankFirst } =
    row as Record<string, number>;
  expectation(`${key} ${name}`, `${late} ms behind the hand`, late! < AT_ONCE_MS);
  expectation(`${key} ${name}`, `${smeared} frames with a moved header or button`, smeared === 0);
  expectation(`${key} ${name}`, `went back by ${back} px`, back! <= MOST_BACK_PX);
  if (args.code)
    expectation(
      `${key} ${name}`,
      `the page is off its picture for ${seamMs} ms, by up to ${seam} px`,
      seamMs! <= MOST_WRONG_MS,
    );
  else expectation(`${key} ${name}`, `${torn} lines in the wrong place`, torn! <= 2);
  expectation(`${key} ${name}`, `came to rest ${offPage} px off the page`, offPage! <= 2);
  // Little or nothing tells lines apart that are alike, or in another font as far as a picture shows: what is on
  // none of them stays blank.
  if (!args.like && !args.numbered && !args.code)
    for (const blank of [blankFirst!, blankWorst!])
      expectation(`${key} ${name}`, `${blank} % without its lines`, blank <= 10);
  if (name === "drag") expectation(`${key} drag`, `glided ${glidePx} px`, glidePx! > 400);
  console.log(
    `${`${key} ${name}`.padEnd(30)} ` +
      Object.entries(row)
        .map(([measure, value]) => `${measure} ${value}`)
        .join("  "),
  );
}

/**
 * Lines that were read change, out of sight, between two scrolls or during one. No line that the page has no
 * longer is seen for longer than the change is on its way, nor one where it is not.
 */
async function changes(scene: Scene, name: "wheels" | "drag") {
  const { page, remote } = scene;
  const change = async (what: string) => {
    const places = (await remote(`bench.change("${what}")`)) as Record<number, number>;
    await page.evaluate((now) => {
      (window as unknown as Bench).bench.places = now;
    }, places);
  };
  for (const during of [false, true])
    for (const what of ["others", "more", "fewer", ...(during ? [] : ["elsewhere"])]) {
      await still(scene);
      const watch = () => page.evaluate(() => (window as unknown as Bench).bench.watch());
      if (during) await watch();
      await moves(scene, name, -1);
      if (!during) await still(scene);
      await moves(scene, name, 1);
      if (!during) await still(scene);
      await change(what);
      if (!during) {
        // While nobody does anything, the page's copy is told once a second.
        await delay(1_200);
        await watch();
      }
      await moves(scene, name, -1);
      await delay(1_500);
      const { shown } = await page.evaluate(() => (window as unknown as Bench).bench.stop());
      const oldMs = Math.round(lasting(shown, ({ old }) => old > 0));
      // One line may be cut at an edge.
      const wrongMs = Math.round(lasting(shown, ({ torn }) => torn > 1));
      const key = `${scene.key} ${what} ${during ? "during a scroll" : "between two"}`;
      result[key] = { oldMs, wrongMs, frames: shown.length };
      expectation(
        key,
        `${oldMs} ms with lines that the page has no longer`,
        oldMs <= MOST_WRONG_MS,
      );
      expectation(key, `${wrongMs} ms with lines in the wrong place`, wrongMs <= MOST_WRONG_MS);
      expectation(key, `${shown.length} frames`, shown.length > 30);
      console.log(`${key.padEnd(50)} old ${oldMs} ms  wrong ${wrongMs} ms  frames ${shown.length}`);
    }
}

/** What the screen showed a few times a second, and each picture that came: how far, and how much of it. */
function story(way: number, start: number, began: number, trace: Trace): string {
  const tell = ({ at, top, covered }: { at: number; top?: number; covered?: number }) =>
    `${Math.round(at - began)}:${top === undefined ? "-" : Math.round(way * (top - start))}` +
    `/${Math.round(100 * (covered ?? 0))}`;
  let last = -Infinity;
  const seen = trace.shown.filter(({ at }) => at - last >= TOLD_MS && (last = at));
  const answers = trace.got.filter(({ at, answer }) => answer === true && at >= began);
  return (
    `the screen ${seen.map(tell).join(" ")} | pictures ${trace.decoded.map(tell).join(" ")}` +
    ` | answers ${answers.map(({ at }) => Math.round(at - began)).join(" ")}`
  );
}

function measure(
  name: "wheels" | "drag",
  way: number,
  start: number,
  trace: Trace,
  events: GatewayEvent[],
): Record<string, number> {
  /** How far the hand has gone at each of its events. */
  const hand: { at: number; gone: number }[] = [];
  let origin: number | undefined;
  let gone = 0;
  for (const event of trace.events) {
    if (name === "wheels" && event.type === "wheel") gone += way * event.dy!;
    else if (name === "drag" && event.type === "touchstart") origin = event.y;
    else if (name === "drag" && event.type === "touchmove") gone = way * (origin! - event.y);
    else continue;
    hand.push({ at: event.at, gone });
  }
  const began = hand[0]!.at;
  const released = hand.at(-1)!.at;
  const reach = hand.at(-1)!.gone;
  const shown = trace.shown
    .filter(({ at, top }) => at >= began && top !== undefined)
    .map((picture) => ({ ...picture, gone: way * (picture.top! - start) }));
  const first = shown.find(({ gone }) => gone > 2);
  const changes = shown.filter((picture, index) => {
    const previous = shown[index - 1];
    return previous !== undefined && Math.abs(picture.gone - previous.gone) > 0.5;
  });
  const lastChange = changes.at(-1);
  /** While the hand moves: how much later the picture is where the hand was. */
  const late: number[] = [];
  for (const { at, gone } of shown) {
    if (gone <= 4 || gone >= reach - 1) continue;
    const then = hand.find((entry) => entry.gone >= gone);
    if (then) late.push(Math.max(0, at - then.at));
  }
  /** How far the picture is behind the hand while it moves, in pixels. */
  const behind = shown
    .filter(({ at }) => at > began + 30 && at <= released)
    .map(({ at, gone }) => {
      const now = hand.findLast((entry) => entry.at <= at - 1)!;
      return Math.max(0, now.gone - gone);
    });
  const moving =
    lastChange && first ? shown.filter(({ at }) => at >= first.at && at <= lastChange.at) : [];
  // The end of a glide is slower than a pixel a frame: that is no gap.
  const last = shown.at(-1)?.gone ?? 0;
  const fast = changes.filter(({ gone }) => Math.abs(last - gone) > 20);
  const gaps = fast.slice(1).map(({ at }, index) => at - fast[index]!.at);
  let back = 0;
  for (let index = 1; index < moving.length; index += 1)
    back = Math.max(back, moving[index - 1]!.gone - moving[index]!.gone);
  const worstGap = percentile(gaps, 1) ?? NaN;
  if (args.check && (back > MOST_BACK_PX || worstGap > LONG_GAP_MS))
    console.log(
      `back by ${Math.round(back)}, ${Math.round(worstGap)} ms still: ${story(way, start, began, trace)}`,
    );
  const input = events.filter(({ method }) => method === "Input.dispatchMouseEvent");
  return {
    first: first === undefined ? NaN : first.at - began,
    late: percentile(late, 0.5) ?? NaN,
    behindPx: percentile(behind, 0.5) ?? NaN,
    fps: moving.length > 1 ? (changes.length * 1000) / (lastChange!.at - first!.at) : NaN,
    worstGap,
    /** Beyond the hand's own way, and for how long after it: momentum. */
    glidePx: (shown.at(-1)?.gone ?? NaN) - reach,
    restMs: lastChange === undefined ? NaN : lastChange.at - released,
    blankMean: Math.round(
      (100 * moving.reduce((sum, { covered }) => sum + 1 - covered, 0)) /
        Math.max(1, moving.length),
    ),
    blankWorst: Math.round(100 * Math.max(0, ...moving.map(({ covered }) => 1 - covered))),
    torn: Math.max(0, ...moving.map(({ torn }) => torn)),
    seam: Math.max(0, ...moving.map(({ seam }) => seam)),
    seamMs: Math.round(lasting(moving, ({ seam }) => seam > SEAM_PX)),
    // On the page of like lines the header comes and goes.
    smeared: moving.filter(({ smeared, astray }) => astray > 0 || (!args.like && smeared > 0))
      .length,
    back,
    wheelsSent: trace.sent.filter(({ kind }) => kind === "wheel").length,
    wheelsDispatched: input.filter(
      ({ kind, detail }) => kind === "command" && detail === "mouseWheel",
    ).length,
    programs: events.filter(({ kind }) => kind === "program").length,
    frames: trace.decoded.length,
    /** How often the page said, while it moved, what lies over its text. */
    answers: trace.got.filter(
      ({ at, answer }) => answer === true && at >= began && at <= (lastChange?.at ?? 0),
    ).length,
  };
}

async function finish() {
  const text = JSON.stringify(result, null, 2) + "\n";
  if (args.out) await writeFile(args.out, text);
  else await writeArtifact("picture-bench.json", text);
  clearTimeout(timer);
  fixture.close();
  display?.close();
  if (wrong.length === 0) return;
  console.error(wrong.join("\n"));
  process.exitCode = 1;
}

for (const path of list(args.path!)) await runPath(path);
await finish();
