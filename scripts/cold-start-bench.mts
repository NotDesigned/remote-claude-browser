// How long a person waits after opening a profile: a gateway and a remote Chromium that have just
// started, and a page like a large application's: megabytes of script, long tasks, requests in
// between, a picture that is late, and then the chat of the response bench.
//   pnpm bench:cold-start [--runs 3] [--rtt 130] [--picture 3000] [--nodes 8000]
//
// Each number is the time since the click on the profile; medians. "usable" is when the page in view
// takes input; "shown" when the application itself is there, in the page and in the viewer; a press is
// timed from the mouse button to the frame that shows its answer, over the first ten seconds of use.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { percentile } from "./lib/ack-harness.mts";
import { chromePath } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowProxy } from "./lib/slow-link.mts";
import { delay, watchdog } from "./lib/wait.mts";

const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    rtt: { type: "string", default: "130" },
    picture: { type: "string", default: "3000" },
    nodes: { type: "string", default: "8000" },
  },
});
const OWNER = "cold-start-bench";
/** How long the site takes for each answer, and how often each script goes over its functions. */
const SITE_MS = 120;
const ROUNDS = 6;
const CHUNKS = 8;
const LATER = 8;

/** About 700 KB of functions, all of which run as the script loads. */
const script = (name: string) => {
  const functions = Array.from(
    { length: 1_600 },
    (_, n) =>
      `function ${name}_${n}(a,b){const o={id:${n},kind:"${name}-${n}",text:a+"${(n * 7919) % 100003}",list:[a,b,${n},a+b]};` +
      `for(let i=0;i<${4 + (n % 13)};i++)o["k"+i]={t:(o.id*i+${n % 97})%${(n % 89) + 3},name:o.kind+i};` +
      `const s=Object.keys(o).map(k=>k+":"+JSON.stringify(o[k])).join(",");return s.length>${n % 50}?{...o,s}:{s,next:b}}`,
  );
  const names = functions.map((_, n) => `${name}_${n}`).join(",");
  return `${functions.join("\n")}
(globalThis.kept??=[]).push(Array.from({length:${ROUNDS}},(_,r)=>[${names}].map((f,i)=>f("m"+i,r)).filter((_,i)=>i%7===0)));`;
};
const chat = await readFile(new URL("./fixtures/response/page.html", import.meta.url), "utf8");
const main = `
${Array.from({ length: CHUNKS }, (_, n) => `import "/chunk${n}.js";`).join("\n")}
const picture=document.createElement("img");picture.src="/late.svg";document.body.append(picture);
await (await fetch("/data")).text();
document.querySelector("#loading").remove();
(0,eval)(await (await fetch("/chat.js")).text());
window.shownAt=performance.timeOrigin+performance.now();
for(let n=0;n<${LATER};n++){await new Promise(r=>setTimeout(r,250));await import("/later"+n+".js");}`;
const files: Record<string, [type: string, body: string]> = {
  "/main.js": ["text/javascript", main],
  "/chat.js": [
    "text/javascript",
    chat.slice(chat.indexOf("<script>") + 8, chat.lastIndexOf("</script>")),
  ],
  "/app.css": [
    "text/css",
    "html,body,#root{height:100%;margin:0}#root{display:flex}.side{width:240px;overflow:auto}.main{flex:1}.column{height:100%;display:flex;flex-direction:column}.scroller{flex:1;overflow:auto;min-height:0}",
  ],
  "/data": ["application/json", "{}"],
  "/late.svg": ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'],
};
for (let n = 0; n < CHUNKS; n += 1) files[`/chunk${n}.js`] = ["text/javascript", script(`c${n}`)];
for (let n = 0; n < LATER; n += 1) files[`/later${n}.js`] = ["text/javascript", script(`l${n}`)];
const page = `<!doctype html><meta charset="utf-8"><title>Application</title>
<link rel="stylesheet" href="/app.css"><script type="module" src="/main.js"></script>
<div id="root"><p id="loading">Loading</p></div>`;
const site = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://site.test");
  const [type, body] = files[pathname] ?? ["text/html", page];
  const wait = pathname === "/late.svg" ? Number(args.picture) : SITE_MS;
  setTimeout(() => response.writeHead(200, { "content-type": type }).end(body), wait);
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const { port: sitePort } = site.address() as { port: number };

interface Probe {
  usable(): boolean;
  replay(): Document | null;
  place(selector: string): { x: number; y: number } | null;
  arm(options: object): void;
  armed?: { result?: { started: number; painted: number } };
}
type Viewer = Window & { bench: Probe; seen: Record<string, number> };

async function run() {
  const gateway = await startE2EGateway({
    scratch: await ScratchDirectory.make("cold-start-bench"),
    password: "cold-start-bench-only",
    command: ["exec", "node", "packages/gateway/dist/main.mjs"],
    env: { MIRROR_START_URL: `http://127.0.0.1:${sitePort}/chat/100?nodes=${args.nodes}&tab=a` },
  });
  await gateway.ready(60_000);
  const link = await slowProxy(Number(new URL(gateway.origin).port), {
    ...{ rttMs: Number(args.rtt), jitterMs: 0, stallRate: 0, lossRate: 0 },
  });
  const browser = await chromium.launch({
    executablePath: chromePath(),
    args: [`--host-resolver-rules=MAP ${new URL(gateway.origin).host} 127.0.0.1:${link.port}`],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      extraHTTPHeaders: { "x-mirror-e2e-owner": OWNER },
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
    await context.addInitScript({ path: resolve("scripts/fixtures/response/viewer-probe.js") });
    await context.addInitScript(`if (window === window.top) {
      const seen = (window.seen = {});
      const look = () => {
        const shown = bench.replay();
        const now = performance.timeOrigin + performance.now();
        if (shown?.querySelector("#loading, #title")) seen.content ??= now;
        if (shown?.querySelector("#title")) seen.shown ??= now;
        if (seen.content && bench.usable()) seen.usable ??= now;
        requestAnimationFrame(look);
      };
      look();
    }`);
    const viewer = await context.newPage();
    // A fixture has no exit node, which the picker asks for before it opens a profile.
    await viewer.route("**/api/accounts*", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { accounts: object[] };
      for (const account of body.accounts)
        Object.assign(account, { proxyId: "node", proxyName: "Node" });
      await route.fulfill({ response, json: body });
    });
    await viewer.goto(`${gateway.origin}/`);
    const card = viewer.locator(".profile-card").first();
    await card.waitFor();
    const clicked = performance.timeOrigin + performance.now();
    await card.click();
    await viewer.waitForFunction(() => (window as unknown as Viewer).seen.shown, null, {
      timeout: 90_000,
    });
    const sid = new URL(viewer.url()).searchParams.get("sid");
    const remote = async (expression: string) => {
      const response = await fetch(`${gateway.origin}/__e2e/evaluate`, {
        method: "POST",
        headers: { "x-mirror-e2e-owner": OWNER, "content-type": "application/json" },
        body: JSON.stringify({ sid, tab: await tab(), expression }),
      });
      assert(response.ok, await response.clone().text());
      return ((await response.json()) as { value: unknown }).value;
    };
    const tab = async () => {
      const state = await fetch(`${gateway.origin}/__e2e/state?sid=${sid}`, {
        headers: { "x-mirror-e2e-owner": OWNER },
      });
      return ((await state.json()) as { tabs: { tab: string }[] }).tabs[0]!.tab;
    };
    const presses: number[] = [];
    for (const until = Date.now() + 10_000; Date.now() < until; await delay(300)) {
      const at = await viewer.evaluate(() => (window as unknown as Viewer).bench.place("#title"));
      assert(at, "the page has no title to press");
      await viewer.evaluate(() =>
        (window as unknown as Viewer).bench.arm({ start: "mouseup", answer: "label" }),
      );
      await viewer.mouse.move(at.x, at.y + 40);
      await viewer.mouse.move(at.x, at.y);
      await viewer.mouse.click(at.x, at.y, { delay: 50 });
      const answered = await viewer.waitForFunction(
        () => (window as unknown as Viewer).bench.armed?.result,
        null,
        { polling: 16 },
      );
      const { started, painted } = (await answered.jsonValue())!;
      presses.push(painted - started);
      await remote("bench.closeMenu()");
    }
    const seen = await viewer.evaluate(() => (window as unknown as Viewer).seen);
    return {
      content: seen.content! - clicked,
      usable: seen.usable! - clicked,
      "page shown": Number(await remote("shownAt")) - clicked,
      shown: seen.shown! - clicked,
      "press p50": percentile(presses, 0.5)!,
      "press p95": percentile(presses, 0.95)!,
    };
  } catch (error) {
    console.error(gateway.logs().slice(-4_000));
    throw error;
  } finally {
    await browser.close();
    await link.stop();
    await gateway.stop();
  }
}

const timer = watchdog(600_000);
const runs: Awaited<ReturnType<typeof run>>[] = [];
for (let n = 0; n < Number(args.runs); n += 1) runs.push(await run());
for (const name of Object.keys(runs[0]!) as (keyof (typeof runs)[number])[]) {
  const values = runs.map((of) => Math.round(of[name]));
  console.log(`${name.padEnd(12)} ${percentile(values, 0.5)} ms  (${values.join(", ")})`);
}
clearTimeout(timer);
site.closeAllConnections();
site.close();
process.exit(0);
