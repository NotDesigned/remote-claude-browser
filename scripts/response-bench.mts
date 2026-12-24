// How long the workbench takes to answer a person: a real gateway, a real remote Chromium with the
// recorder, and the real viewer in a second Chromium, against a page in the shape of claude.ai's.
//   pnpm bench:response                         (writes artifacts/response-bench.json)
//   pnpm bench:response --out before.json --nodes 15000 --rtt 40 --only hover,press --rounds 12
//   pnpm bench:response --only route,busy-route --rtt 130 --loss 0.02
//   pnpm bench:response --compare before.json after.json
//
// Each time runs from the input event in the viewer to the frame there that shows its answer. The
// stages: "sent" the viewer's message leaves, "input" the gateway hands Chromium the input itself
// (waits, lookups and the link are before it), "page" the page's handler starts, "handled"
// that handler is done, "recorded" the gateway has the whole change, "arrived" the viewer has it, "applied" the replay holds it,
// "painted". Each is shown as the time since the one before; medians, so they need not add up. A
// route is answered once what the page shows of the new conversation is in sight here, at the place
// the page has it scrolled to; "whole" is when the rest of it is there too.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { percentile } from "./lib/ack-harness.mts";
import { writeArtifact } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowProxy } from "./lib/slow-link.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

const STAGES = [
  "sent",
  "input",
  "page",
  "handled",
  "recorded",
  "arrived",
  "applied",
  "painted",
  "whole",
] as const;
type Stage = (typeof STAGES)[number];
interface Sample {
  total: number;
  stages: Partial<Record<Stage, number>>;
}
interface Row {
  p50: number;
  p95: number;
  samples: number[];
  missed: number;
  stages: Partial<Record<Stage, number>>;
  /** The gateway's longest event loop delay during the scenario. */
  gatewayBlocked: number;
  /** Page snapshots the gateway asked for during the scenario. */
  snapshots: number;
  /** What the gateway sent for one action, compressed: kilobytes, the median. */
  wireKb: number;
}
type Result = Record<string, Row>;

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    nodes: { type: "string", default: "4000,15000,40000" },
    rtt: { type: "string", default: "0,40" },
    /** Chance that a piece of what is sent is lost, and comes a retransmission later. */
    loss: { type: "string", default: "0" },
    /** What the link carries towards the viewer, in megabits a second; 0 for no limit. */
    mbit: { type: "string", default: "0" },
    only: {
      type: "string",
      default: "hover,press,busy-hover,busy-press,route,busy-route,resize,tab",
    },
    rounds: { type: "string", default: "8" },
    logs: { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
  },
});

if (args.compare) {
  const [before, after] = (await Promise.all(
    positionals.map(async (file) => JSON.parse(await readFile(file, "utf8"))),
  )) as Result[];
  assert(before && after, "--compare takes two results");
  console.log("| scenario | p50 before | after | p95 before | after |\n| - | -: | -: | -: | -: |");
  for (const [name, a] of Object.entries(before)) {
    const b = after[name];
    if (b) console.log(`| ${name} | ${a.p50} | ${b.p50} | ${a.p95} | ${b.p95} |`);
  }
  process.exit(0);
}
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");

const list = (value: string) => value.split(",").filter(Boolean);
const rounds = Number(args.rounds);
const timer = watchdog(900_000);
const scratch = await ScratchDirectory.make("response-bench");
const OWNER = "response-bench";
const headers = { "x-mirror-e2e-owner": OWNER };

const utilities =
  "px py mt gap text border rounded ring shadow leading tracking transition hover\\:bg focus\\:ring"
    .split(" ")
    .flatMap((group) =>
      Array.from(
        { length: 180 },
        (_, n) => `.${group}-${n}{--${group.replace(/\W/g, "-")}:${n}px;outline-offset:${n % 7}px}`,
      ),
    )
    .join("\n");
const css = `${utilities}
*{box-sizing:border-box}html,body{margin:0;height:100%}body{font:15px/1.5 sans-serif;color:#222}
#root{display:flex;height:100%}.side{width:240px;overflow:auto;border-right:1px solid #ddd}
.side ul{list-style:none;margin:0;padding:4px}.item{display:flex;height:30px;align-items:center;padding:0 8px;color:inherit;text-decoration:none;justify-content:space-between}
.item:hover,.item.current{background:#eee}.actions{display:flex}.icon-button{border:0;background:none;padding:2px;height:24px}.icon-button:hover{background:#ddd}
.main{flex:1;min-width:0}.column{height:100%;display:flex;flex-direction:column}header{height:44px;flex:none}.title{height:36px;border:0;background:none}
.scroller{flex:1;overflow-y:auto;min-height:0}.thread{max-width:720px;margin:0 auto}.bubble{background:#eee8dd;border-radius:12px;padding:8px 14px;margin:14px 0 0 auto;width:fit-content}
.toolbar{display:flex;opacity:0;transition:opacity .1s}.group:hover .toolbar{opacity:1}
.code-box{border:1px solid #ccc;border-radius:8px}.code-scroll{overflow-x:auto;scroll-timeline:--code inline}.code-block{margin:0;padding:8px;animation:fade linear both;animation-timeline:--code}
@keyframes fade{from{background-color:#fff}to{background-color:#f4f4f4}}.keyword{color:#a0a}.string{color:#080}.number{color:#05a}
.picture{width:240px;height:150px;border-radius:8px}td,th{border:1px solid #ddd;padding:4px}.artifact{display:flex;width:100%;border:1px solid #ccc;border-radius:8px;background:none;padding:8px;gap:8px}
.mark{display:block;width:12px;height:12px;background:#d97757}.dock{height:110px;position:relative;flex:none}.composer{border:1px solid #bbb;border-radius:12px;min-height:60px;padding:8px;max-width:720px;margin:0 auto}
.to-bottom{position:absolute;top:-30px;left:50%;opacity:0}.to-bottom.shown{opacity:1}
.menu{position:fixed;left:0;top:0;width:200px;background:#fff;border:1px solid #ccc;border-radius:8px;pointer-events:auto}.menu [role=menuitem]{display:flex;height:32px}.menu [role=menuitem]:hover{background:#eee}`;
const html = await readFile(new URL("./fixtures/response/page.html", import.meta.url));
const picture = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 5"><path fill="#d97757" d="M0 0h8v5H0z"/></svg>`;
const fixture = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://fixture.test").pathname;
  if (path === "/favicon.ico") return void response.writeHead(404).end();
  if (path.startsWith("/picture/"))
    return void response.writeHead(200, { "content-type": "image/svg+xml" }).end(picture);
  const type = path === "/app.css" ? "text/css" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": type }).end(path === "/app.css" ? css : html);
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;

const probePort = await freePort();
const gateway = await startE2EGateway({
  scratch,
  password: "response-bench-only",
  command: [
    "exec",
    "tsx",
    "--import",
    resolve("scripts/lib/gateway-probe.mjs"),
    "packages/gateway/src/main.ts",
  ],
  env: { MIRROR_START_URL: "about:blank", RESPONSE_PROBE_PORT: String(probePort) },
  logLimit: 200_000,
});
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
  args: [`--host-resolver-rules=MAP ${new URL(gateway.origin).host} 127.0.0.1:${link.port}`],
});

interface GatewayCount {
  events: {
    at: number;
    kind: "command" | "page";
    method?: string;
    detail?: string;
    marker?: string;
    last?: boolean;
    message?: string;
  }[];
  longest: number;
}
const collect = async () =>
  (await (await fetch(`http://127.0.0.1:${probePort}`)).json()) as GatewayCount;

interface ViewerProbe {
  usable(): boolean;
  place(selector: string): { x: number; y: number } | null;
  arm(options: Record<string, unknown>): void;
  replay(): Document | null;
  clock(): number;
  sent: { at: number; type: string }[];
  got: { at: number; type: string; marker?: string }[];
  armed?: {
    result?: { started: number; applied: number; painted: number; value: unknown; shown?: number };
    /** A route's: when all of the new conversation was there. */
    whole?: number;
  };
}
type Bench = Window & { bench: ViewerProbe };

/**
 * Playwright has Chromium report each WebSocket message to it, contents and all, from the viewer's
 * main thread: a large delta was painted 70 ms late for that. No public option turns it off.
 */
async function muteNetworkReports(page: Page) {
  const { _connection: connection } = page as unknown as {
    _connection: {
      toImpl(page: Page): {
        delegate: { _mainFrameSession: { _client: { send(method: string): Promise<unknown> } } };
      };
    };
  };
  await connection.toImpl(page).delegate._mainFrameSession._client.send("Network.disable");
}

async function scenarioRun(nodes: number, rtt: number, result: Result) {
  link.config = {
    rttMs: rtt,
    jitterMs: 0,
    stallRate: 0,
    lossRate: Number(args.loss),
    bytesPerMs: Number(args.mbit) * 125,
  };
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    extraHTTPHeaders: headers,
  });
  await context.addInitScript(`{
    const Native = WebSocket;
    window.WebSocket = class extends Native {
      constructor(url, protocols) {
        const address = new URL(url, location.href);
        address.searchParams.set("e2e-owner", "${OWNER}");
        super(address, protocols);
      }
    };
  }`);
  await context.addInitScript({
    path: resolve("scripts/fixtures/response/viewer-probe.js"),
  });
  const session = await context.request.post(`${gateway.origin}/api/client/session`, {
    data: { clientKey: randomUUID() },
  });
  assert(session.ok(), await session.text());
  const { sid } = (await session.json()) as { sid: string };
  const page = await context.newPage();
  await page.goto(`${gateway.origin}/?sid=${sid}&e2e-owner=${OWNER}`);
  const state = async () =>
    (
      (await (await fetch(`${gateway.origin}/__e2e/state?sid=${sid}`, { headers })).json()) as {
        tabs: { tab: string; url: string }[];
      }
    ).tabs;
  const remote = async (tab: string, expression: string): Promise<unknown> => {
    const response = await fetch(`${gateway.origin}/__e2e/evaluate`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sid, tab, expression }),
    });
    assert(response.ok, await response.clone().text());
    return ((await response.json()) as { value: unknown }).value;
  };
  const send = (message: object) =>
    page.evaluate(
      (text) => (window as unknown as { bench: { socket: WebSocket } }).bench.socket.send(text),
      JSON.stringify(message),
    );
  const usable = () =>
    page.waitForFunction(() => (window as unknown as Bench).bench.usable(), null, {
      timeout: 60_000,
      polling: 20,
    });
  const shows = async (tab: string) => {
    await page.waitForFunction(
      (name) =>
        (window as unknown as Bench).bench.replay()?.documentElement.dataset.tab === name &&
        (window as unknown as Bench).bench.usable(),
      tab,
      { timeout: 60_000, polling: 20 },
    );
    await delay(300);
  };

  await usable();
  const first = (await state())[0]!.tab;
  const url = (tab: string) => `${fixtureOrigin}/chat/100?nodes=${nodes}&tab=${tab}`;
  await send({ t: "nav", tab: first, action: "go", url: url("a") });
  await shows("a");
  await muteNetworkReports(page);
  const only = new Set(list(args.only!));

  /** Runs one action and reads its way through the gateway and the page off the probes. */
  async function measure(
    name: string,
    tab: string,
    count: number,
    act: (round: number) => Promise<Record<string, unknown>>,
    go: (round: number) => Promise<void>,
    after: (round: number) => Promise<void> = async () => {},
  ) {
    const samples: Sample[] = [];
    let missed = 0;
    let gatewayBlocked = 0;
    let snapshots = 0;
    const wire: number[] = [];
    for (let round = -1; round < count; round += 1) {
      const options = await act(round);
      const sentBefore = link.down.length;
      await page.evaluate((arm) => (window as unknown as Bench).bench.arm(arm), options);
      await collect();
      await go(round);
      const done = await page
        .waitForFunction(
          (route) => {
            const { armed } = (window as unknown as Bench).bench;
            return armed?.result && (!route || armed.whole)
              ? { ...armed.result, whole: armed.whole }
              : undefined;
          },
          options.answer === "end",
          { timeout: 15_000, polling: 16 },
        )
        .then((handle) => handle.jsonValue())
        .catch(() => undefined);
      if (round >= 0) {
        const count = await collect();
        gatewayBlocked = Math.max(gatewayBlocked, count.longest);
        snapshots += count.events.filter(({ detail }) => detail === "snapshot").length;
        if (done === undefined) missed += 1;
        else samples.push(await breakdown(tab, done, count));
        wire.push(link.down.slice(sentBefore).reduce((sum, { bytes }) => sum + bytes, 0) / 1024);
      }
      await after(round);
    }
    const totals = samples.map(({ total }) => total);
    const row: Row = {
      p50: Math.round(percentile(totals, 0.5) ?? NaN),
      p95: Math.round(percentile(totals, 0.95) ?? NaN),
      samples: totals.map(Math.round),
      missed,
      stages: Object.fromEntries(
        STAGES.flatMap((stage) => {
          const of = samples.flatMap(({ stages }) => stages[stage] ?? []);
          return of.length === 0 ? [] : [[stage, Math.round(percentile(of, 0.5)!)]];
        }),
      ),
      gatewayBlocked: Math.round(gatewayBlocked),
      snapshots,
      wireKb: Math.round(percentile(wire, 0.5) ?? NaN),
    };
    const lossy = args.loss === "0" ? "" : ` loss${args.loss}`;
    const narrow = args.mbit === "0" ? "" : ` ${args.mbit}Mbit`;
    const key = `${name} ${nodes / 1000}k rtt${rtt}${lossy}${narrow}`;
    result[key] = row;
    const parts = Object.entries(row.stages).map(([stage, ms]) => `${stage} ${ms}`);
    console.log(
      `${key.padEnd(28)} p50 ${String(row.p50).padStart(5)}  p95 ${String(row.p95).padStart(5)}` +
        `  | ${parts.join("  ")}  | gateway blocked ${row.gatewayBlocked}, snapshots ${snapshots}` +
        `, ${row.wireKb} kB` +
        (missed ? `, MISSED ${missed}` : ""),
    );
  }

  async function breakdown(
    tab: string,
    done: NonNullable<NonNullable<ViewerProbe["armed"]>["result"]> & { whole: number | undefined },
    count: GatewayCount,
  ): Promise<Sample> {
    const { started, applied, painted, value, whole } = done;
    const marker = typeof value === "string" && value.startsWith("rb~") ? value : undefined;
    const viewer = await page.evaluate(
      ([from, wanted]) => {
        const { sent, got } = (window as unknown as Bench).bench;
        return {
          sent: sent.find(({ at, type }) => at >= from && /^(ptr|view|nav)/.test(type))?.at,
          arrived: got.find((message) => message.marker !== undefined && message.marker === wanted)
            ?.at,
        };
      },
      [started, marker] as const,
    );
    const times: Partial<Record<Stage, number | undefined>> = {
      ...viewer,
      applied,
      painted,
      whole,
    };
    if (marker !== undefined) {
      const handled = (await remote(
        tab,
        `bench.log.find((entry) => entry.marker === ${JSON.stringify(marker)}) ?? null`,
      )) as { start: number; end: number } | null;
      times.page = handled?.start;
      times.handled = handled?.end;
      const input = count.events.filter(
        ({ at, method }) => /^Input\./.test(method ?? "") && at <= (times.page ?? 0),
      );
      times.input = input.at(-1)?.at;
      const message = count.events.find((event) => event.marker === marker)?.message;
      times.recorded = count.events.find((event) => event.message === message && event.last)?.at;
    }
    const stages: Sample["stages"] = {};
    let last = started;
    for (const stage of STAGES) {
      const at = times[stage];
      if (at === undefined) continue;
      stages[stage] = at - last;
      last = at;
    }
    return { total: painted - started, stages };
  }

  const item = (route: number) => `.item[data-route="${route}"]`;
  const place = (selector: string) =>
    waitFor(
      selector,
      async () =>
        (await page.evaluate((at) => (window as unknown as Bench).bench.place(at), selector)) ??
        undefined,
      { timeoutMs: 5_000, pollMs: 50 },
    );
  /** A hand's way to a point, over whatever lies below it: a move every frame. */
  const glide = async (to: { x: number; y: number }) => {
    for (let step = 8; step >= 0; step -= 1) {
      await page.mouse.move(to.x, to.y + step * 20);
      if (step > 0) await delay(12);
    }
  };
  const hover = (name: string) =>
    measure(
      name,
      first,
      rounds,
      async (round) => {
        await page.mouse.move(900, 500);
        await delay(150);
        return { start: "mousemove", answer: "hover", selector: item(5 + ((round + 2) % 12)) };
      },
      async (round) => glide(await place(item(5 + ((round + 2) % 12)))),
    );
  const press = (name: string) =>
    measure(
      name,
      first,
      rounds,
      async () => ({ start: "mouseup", answer: "label" }),
      async () => {
        await glide(await place("#title"));
        await page.mouse.down();
        await delay(60);
        await page.mouse.up();
      },
      async () => {
        await remote(first, "bench.closeMenu()");
        await delay(300);
      },
    );

  if (only.has("hover")) await hover("hover");
  if (only.has("press")) await press("press");
  if (only.has("busy-hover") || only.has("busy-press")) {
    await remote(first, "bench.stream(true); bench.busy(true)");
    await delay(500);
    if (only.has("busy-hover")) await hover("busy-hover");
    if (only.has("busy-press")) await press("busy-press");
    await remote(first, "bench.stream(false); bench.busy(false)");
    await delay(300);
  }
  const route = (name: string) =>
    measure(
      name,
      first,
      Math.ceil(rounds / 2),
      async () => ({ start: "mouseup", answer: "end" }),
      async (round) => {
        await glide(await place(item(6 + ((round + 1) % 10))));
        await page.mouse.down();
        await delay(60);
        await page.mouse.up();
      },
      async () => delay(400),
    );
  if (only.has("route")) await route("route");
  if (only.has("busy-route")) {
    await remote(first, "bench.stream(true); bench.busy(true)");
    await delay(500);
    await route("busy-route");
    await remote(first, "bench.stream(false); bench.busy(false)");
    await delay(300);
  }
  if (only.has("resize")) {
    let wide = true;
    await measure(
      "resize",
      first,
      Math.ceil(rounds / 2),
      async () => ({ start: "resize", answer: "size", usable: true }),
      async () => {
        wide = !wide;
        await page.setViewportSize({ width: wide ? 1280 : 1180, height: 860 });
      },
      async () => delay(400),
    );
  }
  if (only.has("tab")) {
    await send({ t: "nav", tab: first, action: "newtab" });
    const second = await waitFor(
      "a second tab",
      async () => (await state()).find(({ tab }) => tab !== first)?.tab,
      { timeoutMs: 20_000, pollMs: 100 },
    );
    await send({ t: "nav", tab: second, action: "go", url: url("b") });
    await page.locator(".tab-activate").last().click();
    await shows("b");
    let shown = "b";
    await measure(
      "tab",
      first,
      rounds,
      async () => {
        shown = shown === "a" ? "b" : "a";
        return { start: "click", answer: "tab", expect: shown, usable: true };
      },
      async () =>
        page
          .locator(".tab-activate")
          .nth(shown === "a" ? 0 : 1)
          .click(),
      async () => delay(400),
    );
  }
  await context.close();
}

const result: Result = {};
let failed = false;
try {
  for (const nodes of list(args.nodes!).map(Number))
    for (const rtt of list(args.rtt!).map(Number)) await scenarioRun(nodes, rtt, result);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  if (failed || args.logs) console.error(gateway.logs().slice(-4_000));
  const text = `${JSON.stringify(result, null, 1)}\n`;
  if (args.out) await writeFile(args.out, text);
  else await writeArtifact("response-bench.json", text);
  await browser.close();
  await link.stop();
  await gateway.stop();
  fixture.close();
  clearTimeout(timer);
}
process.exit(failed ? 1 : 0);
