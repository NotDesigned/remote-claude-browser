// The workbench shows the tab the gateway has active, whatever happens around a switch: a real
// gateway, the recorder in its real Chromium, and the real viewer in a second one. After each round
// the viewer must show that tab's document, and a press there must reach it.
//   pnpm test:tab-switch                           (0 and 120 ms round trip, each case of each once)
//   TAB_SWITCH_RTT=300 TAB_SWITCH_ROUNDS=40 TAB_SWITCH_ONLY=window,clicks pnpm test:tab-switch
//
// "temporary": a temporary tab, opened, used and closed, with the profile's own tab visited at once
// after it. "clicks": from tab to tab and back, faster than the gateway answers. "window": the page
// opens a window while the person clicks through the tabs. "opened": every way a page opens one.
// "unreachable": it opens an address where nobody answers. "rewritten": a page replaces itself with
// document.write. "close": tabs closed right after or before a click on another. "asleep": clicks on
// tabs that sleep, and come back under a new id.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { chromePath } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowProxy } from "./lib/slow-link.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");

const SCENARIOS = [
  "temporary",
  "clicks",
  "window",
  "opened",
  "unreachable",
  "rewritten",
  "close",
  "asleep",
] as const;
type Scenario = (typeof SCENARIOS)[number];
const only = (process.env.TAB_SWITCH_ONLY ?? "").split(",").filter(Boolean);
for (const name of only)
  assert(SCENARIOS.includes(name as Scenario), `TAB_SWITCH_ONLY: no scenario is called ${name}`);
const links = (process.env.TAB_SWITCH_RTT ?? "0,120").split(",").map(Number);
/** How long after the last act the workbench may still be on its way. */
const SETTLE_MS = 5_000;
const OWNER = "tab-switch";
const headers = { "x-mirror-e2e-owner": OWNER };
const timer = watchdog(900_000);

// Every page says who it is (its name and which visit), what cookie it came with, and counts the
// presses on its button. "open" opens a window a while after it is pressed. An address with `late`
// takes a moment to answer; one with `quick` answers at once, and never loads: its picture does not come.
const fixture = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://fixture.test");
  if (url.pathname === "/favicon.ico") return void response.writeHead(404).end();
  if (url.pathname === "/picture") return;
  const [name, visit, cookie] = ["name", "visit", "cookie"].map((key) =>
    (url.searchParams.get(key) ?? "").replace(/\W/g, ""),
  );
  if (cookie)
    return void response
      .writeHead(302, {
        "set-cookie": `mirror=${cookie}; Path=/`,
        location: `/?name=${name}&visit=${visit}`,
      })
      .end();
  const sent = /mirror=(\w+)/.exec(request.headers.cookie ?? "")?.[1] ?? "none";
  const picture = url.searchParams.has("quick")
    ? `<img src="http://${request.headers.host}/picture?${visit}">`
    : "";
  const page = `<!doctype html><html data-page="${name}-${visit}"><meta charset="utf-8"><title>${name}</title>
<style>body{margin:0}button{position:absolute;left:20px;width:160px;height:40px}#press{top:20px}#open{top:80px}pre{margin-top:140px}</style>
<button id="press">press</button><button id="open">open</button><b id="count">0</b><pre id="cookie">${sent}</pre><p id="nonce">${visit}</p>
<script>
window.presses = 0;
press.onclick = () => { count.textContent = ++presses };
// Each change of the title is another tab list. Without them, the list of a switch is the last.
var titles = 0;
window.busy = (on) => { clearInterval(titles); if (on) titles = setInterval(() => { document.title = "${name} " + Date.now() }, 170) };
// For the scripts under "open": the markup at an address, and a link or form that is followed.
window.pageOf = (url) => {
  const request = new XMLHttpRequest();
  request.open("GET", new URL(url).pathname + new URL(url).search, false);
  request.send();
  return request.responseText;
};
window.follow = (tag, attributes) => {
  const element = document.body.appendChild(document.createElement(tag));
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  tag === "form" ? element.submit() : element.click();
};
document.getElementById("open").onclick = () => setTimeout(new Function(nextOpen), nextAfter);
</script>${picture}`;
  setTimeout(
    () => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page);
    },
    url.searchParams.has("late") ? 60 : 0,
  );
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const unreachable = `http://127.0.0.1:${await freePort()}/`;
let visits = 0;
const address = (name: string, cookie?: string) =>
  `${origin}/?name=${name}&visit=v${++visits}${cookie ? `&cookie=${cookie}` : ""}`;

interface TabEntry {
  id: string;
  url: string;
  active: boolean;
  asleep?: boolean;
  temp?: boolean;
}
type Recorded = Window & {
  tabSwitch: { socket: WebSocket; tabs: TabEntry[]; log: string[] };
};

async function workbench(rttMs: number, env: Record<string, string> = {}) {
  const gateway = await startE2EGateway({
    scratch: await ScratchDirectory.make("tab-switch"),
    password: "tab-switch-only",
    env: { MIRROR_START_URL: address("a"), ...env },
    logLimit: 200_000,
  });
  await gateway.ready(60_000);
  const { host, port } = new URL(gateway.origin);
  const proxy = await slowProxy(Number(port), { rttMs, jitterMs: 0, stallRate: 0, lossRate: 0 });
  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    args: [`--host-resolver-rules=MAP ${host} 127.0.0.1:${proxy.port}`],
  });
  const context = await browser.newContext({
    viewport: { width: 1100, height: 800 },
    extraHTTPHeaders: headers,
  });
  // Keeps the newest tab list, and a log of the messages to read after a failure.
  await context.addInitScript(`if (window === top) {
    const state = (window.tabSwitch = { socket: null, tabs: [], log: [] });
    const note = (way, message) => {
      if (/^(ping|pong|px|vid|audio|css|server-status|chrome|presence)$/.test(message.t)) return;
      const tabs = message.t === "tabs"
        ? message.tabs.map((tab) => (tab.active ? "*" : "") + tab.id.slice(0, 4)).join(" ") : "";
      const held = message.t === "held" ? message.tabs.map((tab) => [tab[0].slice(0, 4), tab[1], tab[2]].join(":")).join(" ") : "";
      state.log.push([Math.round(performance.now()), way, message.t, (message.tab ?? "").slice(0, 4), message.action ?? message.reason ?? message.kind ?? "", message.epoch ?? "", message.seq ?? "", tabs, held].filter((part) => part !== "").join(" "));
      if (state.log.length > 400) state.log.shift();
    };
    const Native = WebSocket;
    window.WebSocket = class extends Native {
      constructor(url, protocols) {
        const target = new URL(url, location.href);
        target.searchParams.set("e2e-owner", "${OWNER}");
        super(target, protocols);
        state.socket = this;
        this.addEventListener("message", ({ data }) => {
          // Not a picture, nor a piece of a large message.
          if (typeof data !== "string" || data[0] !== "{") return;
          const message = JSON.parse(data);
          if (message.t === "tabs") state.tabs = message.tabs;
          note("<", message);
        });
      }
      send(data) {
        if (typeof data === "string") note(">", JSON.parse(data));
        super.send(data);
      }
    };
  }`);
  const session = await context.request.post(`${gateway.origin}/api/client/session`, {
    data: { clientKey: randomUUID() },
  });
  assert(session.ok(), await session.text());
  const { sid } = (await session.json()) as { sid: string };
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  await page.goto(`${gateway.origin}/?sid=${sid}&e2e-owner=${OWNER}&inputlab=1`);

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
      (text) => (window as unknown as Recorded).tabSwitch.socket.send(text),
      JSON.stringify(message),
    );
  /** What the viewer shows, and the tab the newest list names. */
  const view = () =>
    page.evaluate(() => {
      const { tabs } = (window as unknown as Recorded).tabSwitch;
      const host = document.querySelector<HTMLElement>("#mirror-host");
      const stages = [
        ...document.querySelectorAll<HTMLElement>("#mirror-host .mirror-stage:not([data-parked])"),
      ];
      const documents = stages.map((stage) => stage.querySelector("iframe")?.contentDocument);
      const shown = documents.map((document) => document?.documentElement.dataset.page);
      return {
        tabs,
        active: tabs.find((tab) => tab.active)?.id,
        shown: shown.join("+") || (host?.textContent ?? "").slice(0, 40),
        count: Number(documents[0]?.querySelector("#count")?.textContent),
        ready: host?.dataset.inputReady === "true" && !host.inert && !stages.some((s) => s.inert),
        state: { ...host?.dataset },
      };
    });
  /** Until the newest list is as wanted. */
  const listed = (wanted: (tabs: TabEntry[]) => boolean) =>
    waitFor("a tab list", async () => (wanted((await view()).tabs) ? true : undefined), {
      timeoutMs: 10_000,
      pollMs: 20,
    });
  const press = async (selector: string) => {
    const box = await page.locator("#mirror-host").boundingBox();
    await page.mouse.click(box!.x + 60, box!.y + (selector === "#open" ? 100 : 40));
  };
  /**
   * The viewer shows the gateway's active tab and its document, a press there arrives, and what it
   * changes shows. `wanted` is the tab of the strip that must be. Null, or what is still wrong after
   * a few seconds.
   */
  const converged = async (wanted?: number): Promise<string | null> => {
    const started = Date.now();
    let wrong = "";
    let pressedAt = 0;
    let before = 0;
    let pressedOn = "";
    while (Date.now() - started < SETTLE_MS + rttMs * 4) {
      await delay(40);
      const now = await view();
      const there =
        now.active === undefined
          ? undefined
          : await remote(now.active, "[document.documentElement.dataset.page, window.presses]")
              .then((value) => value as [string, number])
              .catch(() => undefined);
      if (there === undefined || there[0] !== now.shown) {
        wrong = `the viewer shows ${now.shown}, the gateway has ${there?.[0]} (${now.active?.slice(0, 4)})`;
        pressedAt = 0;
      } else if (wanted !== undefined && now.tabs[wanted]?.id !== now.active) {
        wrong = `both show ${there[0]}, not tab ${wanted}, clicked last`;
      } else if (Number.isNaN(now.count)) wrong = `${now.shown} shows without its button`;
      else if (!now.ready) wrong = `${now.shown} takes no input: ${JSON.stringify(now.state)}`;
      else if (pressedAt === 0 || pressedOn !== there[0]) {
        [pressedOn, before] = there;
        pressedAt = Date.now();
        wrong = `a press on ${now.shown} did not arrive`;
        await press("#press");
      } else if (there[1] > before) {
        // What it changed in the page shows too.
        if (now.count === there[1]) return null;
        wrong = `the press on ${now.shown} does not show`;
      }
    }
    return wrong;
  };
  /** Until the page of the active tab is the one at this address. */
  const reads = (url: string) =>
    waitFor(
      `the page of ${url}`,
      async () => {
        const nonce = await remote(
          (await view()).active!,
          `document.querySelector("#nonce")?.textContent`,
        );
        return url.endsWith(`visit=${nonce as string}`) || undefined;
      },
      { timeoutMs: 10_000, pollMs: 20 },
    );
  return {
    gateway,
    proxy,
    browser,
    page,
    errors,
    remote,
    send,
    view,
    listed,
    press,
    reads,
    converged,
  };
}
type Workbench = Awaited<ReturnType<typeof workbench>>;

/** What a person does in the strip, or how long they wait, in milliseconds. */
type Act = { click: number } | { close: number } | { wait: number };
const click = (tab: number): Act => ({ click: tab });
const close = (tab: number): Act => ({ close: tab });
const wait = (ms: number): Act => ({ wait: ms });

/** Does them on the page's own timers: Playwright's clicks are tens of milliseconds apart. */
const strip = ({ page }: Workbench, acts: readonly Act[]) =>
  page.evaluate(async (list) => {
    for (const act of list) {
      if ("wait" in act) await new Promise((done) => setTimeout(done, act.wait));
      else {
        const [button, tab] =
          "click" in act ? [".tab-activate", act.click] : [".tab-close", act.close];
        document.querySelectorAll<HTMLElement>(button)[tab]!.click();
      }
    }
  }, acts);

/** Two tabs with the first in view. In every fourth round their titles keep changing. */
async function begin(bench: Workbench, round: number): Promise<void> {
  const { send, view, listed, remote, converged } = bench;
  const { tabs } = await view();
  for (const extra of tabs.slice(2)) await send({ t: "nav", tab: extra.id, action: "close" });
  if (tabs.length < 2)
    await send({ t: "nav", tab: tabs[0]!.id, action: "newtab", url: address("second") });
  await listed((list) => list.length === 2 && list.some((tab) => tab.active));
  await strip(bench, [click(0)]);
  const wrong = await converged(0);
  assert.equal(wrong, null, `before the round: ${wrong}`);
  for (const { id, asleep } of (await view()).tabs)
    if (!asleep) await remote(id, `busy(${round % 4 === 3})`).catch(() => undefined);
}

// Each round takes the next line; the comments say what went wrong there once.
const CLICKS: Act[][] = [
  [click(1), click(0)],
  [click(1), click(0), click(1)],
  [click(1), wait(15), click(0), wait(15), click(1), wait(15), click(0)],
  [click(1), wait(60), click(0)],
  [click(1), wait(150), click(0), wait(150), click(1)],
  [click(1), wait(400), click(0)],
];
const WINDOW: Array<{ after: number; acts: Act[] }> = [
  // The only list to come names the window, not the tab clicked: the view stayed behind for good.
  { after: 0, acts: [click(0)] },
  { after: 120, acts: [click(1), click(0)] },
  { after: 0, acts: [] },
  { after: 50, acts: [click(1), wait(30), click(0)] },
  { after: 0, acts: [click(1)] },
  { after: 250, acts: [click(1), wait(60), click(0)] },
];
const CLOSE: Array<{ settled: boolean; acts: Act[] }> = [
  { settled: true, acts: [close(2)] },
  // Back to a tab left while its size was still being agreed: it took no input for 5 s, or
  // refused what it said it took.
  { settled: false, acts: [click(1), wait(40), close(1)] },
  { settled: false, acts: [click(1), wait(200), close(1)] },
  { settled: true, acts: [close(2), click(0)] },
  { settled: false, acts: [click(0), close(2)] },
  { settled: true, acts: [close(2), wait(40), click(0)] },
];
const ASLEEP: Act[][] = [
  [click(1)],
  // The tab clicked first took longer to open than the switch back, and came to the front after it.
  [click(1), click(0)],
  // Its page came back under a new id, and the view waited for the old one.
  [click(1), click(0), click(1)],
  [click(1), wait(50), click(0)],
  [click(1), wait(50), click(0), wait(50), click(1)],
  [click(1), wait(200), click(0)],
];
/** What a page's script does with the address, a string literal, to show it in a new window. */
interface Opening {
  how: string;
  script: (url: string) => string;
}
// A window begins blank, with the site of the page that opens it. A page of the same site then lives
// in the scripts' world of that blank document: the workbench never showed it, "switching tabs".
const OPENINGS: Opening[] = [
  { how: "window.open", script: (url) => `window.open(${url})` },
  { how: "a popup", script: (url) => `window.open(${url}, "", "width=420,height=320")` },
  { how: "blank, then its address", script: (url) => `window.open("").location = ${url}` },
  {
    how: "blank, its address later",
    script: (url) => `const w = window.open(""); setTimeout(() => { w.location = ${url} }, 700)`,
  },
  {
    how: "blank, written",
    script: (url) =>
      `const w = window.open(""); w.document.write(pageOf(${url})); w.document.close()`,
  },
  {
    how: "blank, written later and left open",
    script: (url) =>
      `const w = window.open(""); setTimeout(() => w.document.write(pageOf(${url})), 700)`,
  },
  {
    how: "a named window, used twice",
    script: (url) =>
      `window.open(location, "again"); setTimeout(() => window.open(${url}, "again"), 700)`,
  },
  {
    how: "a link with rel=opener",
    script: (url) => `follow("a", { href: ${url}, target: "_blank", rel: "opener" })`,
  },
  {
    how: "a form with rel=opener",
    script: (url) =>
      `follow("form", { action: ${url}, target: "_blank", method: "post", rel: "opener" })`,
  },
  {
    how: "a blob",
    script: (url) =>
      `window.open(URL.createObjectURL(new Blob([pageOf(${url})], { type: "text/html" })))`,
  },
];
// Of the page's own site twice. Where the page came late, the recorder began in the blank document
// every time. Where it came at once and went on loading, the workbench missed the beginning, or would
// wait for the end.
const OPENED = [
  ...OPENINGS.map((opening) => ({ ...opening, host: "127.0.0.1", pace: "late" })),
  ...OPENINGS.map((opening) => ({ ...opening, host: "127.0.0.1", pace: "quick" })),
  ...OPENINGS.filter(({ how }) => /^window\.open|named/.test(how)).map((opening) => ({
    ...opening,
    host: "localhost",
    pace: "late",
  })),
];
/** Until Chromium has tried an address that failed once more, by itself. */
const RETRY_MS = 1_500;
// A page that has loaded is written anew by its own script. The view kept what was there before.
const REWRITTEN: Array<(url: string) => string> = [
  (url) => `document.write(pageOf(${url})); document.close()`,
  (url) => `document.write(pageOf(${url}))`,
  (url) =>
    `const html = pageOf(${url}); document.write("first"); document.close(); document.write(html); document.close()`,
  (url) =>
    `const html = pageOf(${url}), at = html.indexOf("<style>"); document.write(html.slice(0, at)); setTimeout(() => { document.write(html.slice(at)); document.close() }, 300)`,
];
const lastClicked = (acts: readonly Act[]) =>
  acts.flatMap((act) => ("click" in act ? [act.click] : [])).at(-1);

const run: Record<Scenario, (bench: Workbench, round: number) => Promise<string | null>> = {
  async temporary({ page, send, view, converged }, round) {
    const mirrored = page.frameLocator("#mirror-host .mirror-stage:not([data-parked]) iframe");
    /** By the address bar, at once: what was typed there was added to an address that still moved. */
    const visit = async (cookie?: string) => {
      const target = address("own", cookie);
      const input = page.locator("#urlbar input");
      await input.fill(target);
      await input.press("Enter");
      const nonce = new RegExp(`^${/visit=(\w+)/.exec(target)![1]!}$`);
      await mirrored.locator("#nonce", { hasText: nonce }).waitFor({ timeout: 10_000 });
      return mirrored.locator("#cookie").innerText({ timeout: 10_000 });
    };
    const temporary = page.locator('.browser-tab[data-active="true"][data-temp="true"]');
    const open = async () => {
      const { active } = await view();
      await send({ t: "nav", tab: active, action: "newtab", url: address("temp"), temp: true });
      await temporary.waitFor({ timeout: 10_000 });
    };
    const leave = async () => {
      await temporary.locator(".tab-close").click();
      await page.locator('.browser-tab[data-temp="true"]').waitFor({ state: "detached" });
    };
    if ((await visit("first")) !== "first") return "the cookie was not set";
    await open();
    if (round % 2 === 0 && (await visit()) !== "none") return "a temporary tab had the cookie";
    if ((await visit("temporary")) !== "temporary") return "no cookie in the temporary tab";
    await leave();
    if ((await visit()) !== "first") return "the profile's cookie changed";
    await open();
    if ((await visit()) !== "none") return "the closed tab's cookie survived";
    await leave();
    return converged();
  },
  async clicks(bench, round) {
    const acts = CLICKS[round % CLICKS.length]!;
    await strip(bench, acts);
    return bench.converged(lastClicked(acts));
  },
  async window(bench, round) {
    const { remote, view, listed, press, converged } = bench;
    const { after, acts } = WINDOW[round % WINDOW.length]!;
    const open = `window.open(${JSON.stringify(address("window"))})`;
    await remote(
      (await view()).active!,
      `[nextOpen, nextAfter] = ${JSON.stringify([open, after])}`,
    );
    await press("#open");
    await strip(bench, acts);
    await listed((tabs) => tabs.length > 2);
    return converged();
  },
  async opened({ remote, view, listed, press, reads, converged }, round) {
    const { how, host, pace, script } = OPENED[round % OPENED.length]!;
    const url = address("window").replace("127.0.0.1", host).replace("&", `&${pace}&`);
    const open = script(JSON.stringify(url));
    await remote((await view()).active!, `[nextOpen, nextAfter] = ${JSON.stringify([open, 0])}`);
    await press("#open");
    await listed((tabs) => tabs.length > 2);
    await reads(url);
    const wrong = await converged();
    return wrong && `${how}, ${host}, ${pace}: ${wrong}`;
  },
  async unreachable({ page, remote, view, listed, press }) {
    const open = `window.open(${JSON.stringify(unreachable)})`;
    await remote((await view()).active!, `[nextOpen, nextAfter] = ${JSON.stringify([open, 0])}`);
    await press("#open");
    await listed((tabs) => tabs.length > 2);
    const told = page.locator("#page-load-failed", { hasText: unreachable });
    await told.waitFor({ timeout: 10_000 });
    await delay(RETRY_MS);
    return (await told.isVisible()) ? null : `it no longer says that ${unreachable} failed`;
  },
  async rewritten({ remote, view, press, reads, converged }, round) {
    const url = address("written");
    const write = REWRITTEN[round % REWRITTEN.length]!(JSON.stringify(url));
    await remote((await view()).active!, `[nextOpen, nextAfter] = ${JSON.stringify([write, 0])}`);
    await press("#open");
    await reads(url);
    return converged();
  },
  async close(bench, round) {
    const { send, listed, converged } = bench;
    const { settled, acts } = CLOSE[round % CLOSE.length]!;
    await send({ t: "nav", tab: "", action: "newtab", url: address("third") });
    await listed((tabs) => tabs.at(2)?.active === true);
    if (settled) await converged(2);
    await strip(bench, acts);
    await listed((tabs) => tabs.length === 2);
    return converged();
  },
  async asleep(bench, round) {
    const acts = ASLEEP[round % ASLEEP.length]!;
    await bench.listed((tabs) => tabs[1]?.asleep === true);
    await strip(bench, acts);
    return bench.converged(lastClicked(acts));
  },
};

/** What a scenario goes through, a line each round. The page loads of "temporary" take long. */
const LINES: Record<Scenario, number> = {
  temporary: 3,
  clicks: CLICKS.length,
  window: WINDOW.length,
  opened: OPENED.length,
  unreachable: 1,
  rewritten: REWRITTEN.length,
  close: CLOSE.length,
  asleep: ASLEEP.length,
};
const failures: string[] = [];
const scenarios = SCENARIOS.filter((name) => only.length === 0 || only.includes(name));
/** Runs some of the scenarios on a workbench of their own. */
async function trial(rttMs: number, names: Scenario[], env?: Record<string, string>) {
  if (names.length === 0) return;
  const bench = await workbench(rttMs, env);
  try {
    await bench.listed((tabs) => tabs.length > 0);
    for (const name of names) {
      let failed = 0;
      const started = Date.now();
      const count = Number(process.env.TAB_SWITCH_ROUNDS ?? LINES[name]);
      for (let round = 0; round < count; round++) {
        const wrong = await begin(bench, round)
          .then(() => run[name](bench, round))
          .catch((error: Error) => error.message.split("\n").slice(0, 3).join(" | "));
        if (wrong === null) continue;
        failed += 1;
        failures.push(`${name} ${round}, RTT ${rttMs} ms: ${wrong}`);
        const log = await bench.page.evaluate(() =>
          (window as unknown as Recorded).tabSwitch.log.slice(-60),
        );
        const { shown, state } = await bench.view();
        console.log(
          [`FAILED ${failures.at(-1)}`, ...log, `${shown} ${JSON.stringify(state)}`].join("\n    "),
        );
        // A view that stays behind would fail every round after it: start from a fresh one.
        await bench.page.reload();
        await bench.listed((tabs) => tabs.length > 0);
      }
      console.log(
        `tab-switch ${name}, RTT ${rttMs} ms: ${failed} of ${count} rounds failed ` +
          `(${Math.round((Date.now() - started) / 1000)} s)`,
      );
    }
    assert.deepEqual(bench.errors, []);
  } finally {
    await bench.browser.close();
    await bench.proxy.stop();
    await bench.gateway.stop();
  }
}

try {
  for (const rttMs of links) {
    // Tabs fall asleep only where that is wanted.
    await Promise.all([
      trial(
        rttMs,
        scenarios.filter((name) => name !== "asleep"),
      ),
      trial(
        rttMs,
        scenarios.filter((name) => name === "asleep"),
        { MIRROR_TAB_REST_MS: "400" },
      ),
    ]);
  }
  assert.deepEqual(failures, []);
} finally {
  clearTimeout(timer);
  fixture.close();
}
