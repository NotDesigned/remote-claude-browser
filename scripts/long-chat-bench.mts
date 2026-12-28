// What the page behind its picture costs a phone in a long conversation: a real gateway with a few tabs,
// and the real viewer with its processor slowed down, over a slow link.
//   pnpm bench:long-chat                           (800 messages; writes artifacts/long-chat-bench.json)
//   pnpm bench:long-chat --messages 2000 --only flick
//   pnpm bench:long-chat --check                   (fails when the page holds up the hand or a picture)
//
// `switch`: another tab is tapped, and its picture flicked for a while. "kept" is how long until its
// last picture is seen, "stop" the longest time between two frames, "touch" the longest until a touch
// is heard, "rest" the longest stop once the hand has gone, which is when the page is put together.
// `flick`: a finger lets go at speed, with the page there. "first" is how long until the picture moves,
// "moves" how often it does in the first 800 ms, "gap" the longest time between two of them.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { devices } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { writeArtifact } from "./lib/artifacts.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

const { values: args } = parseArgs({
  options: {
    messages: { type: "string", default: "800" },
    /** A phone keeps the page of one other tab: from three on, nearly each switch sends one whole. */
    tabs: { type: "string", default: "3" },
    switches: { type: "string", default: "4" },
    flicks: { type: "string", default: "6" },
    only: { type: "string", default: "switch,flick" },
    /** Seconds of flicks after a switch: until the page has come. */
    hold: { type: "string", default: "5" },
    /** How many times slower than this computer the viewer's is. */
    slow: { type: "string", default: "4" },
    rtt: { type: "string", default: "130" },
    check: { type: "boolean", default: false },
  },
});
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
/** Of `--check`, in ms: a page put together in one task stops the picture for more than a second. */
const LIMITS = { kept: 120, stop: 400, touch: 350, rest: 400 };
const timer = watchdog(300_000);
const messages = Number(args.messages);
const names = ["a", "b", "c", "d"].slice(0, Number(args.tabs));

const words =
  "the page answers what a person asks of it with code numbers lists and long lines of text that say how each part was made and why it is so 周末 去爬山 的计划 已经 写好 地铁口 见".split(
    " ",
  );
let seed = 7;
const word = () => words[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % words.length]!;
const line = (count: number) => Array.from({ length: count }, word).join(" ");
const tools = (count: number) =>
  `<div class="tools">${`<button><div><svg width="16" height="16"><path d="M2 2h12v12H2z"></path><path d="M4 4h8"></path></svg></div></button>`.repeat(count)}</div>`;
/** As claude.ai has them: about forty nodes each, half of them around the text. */
const message = (nth: number) =>
  nth % 2
    ? `<div class="message"><div class="bubble"><p>${nth} ${line(14)}</p></div>${tools(2)}</div>`
    : `<div class="message"><div class="answer"><p>${nth} ${line(30)} <strong>${line(3)}</strong> ${line(12)}</p><p>${line(24)} <code>${word()}</code> ${line(10)}</p><ul>${`<li><p>${line(9)}</p></li>`.repeat(4)}</ul><p>${line(40)}</p><pre><code>${`<span>const</span> <span>${word()}</span> = <span>1</span>;\n`.repeat(4)}</code></pre><p>${line(20)}</p></div>${tools(4)}</div>`;
const chat = (
  name: string,
) => `<!doctype html><html data-page="${name}"><meta charset="utf-8"><title>${name}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>
*{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden}body{font:16px/24px sans-serif;background:#faf9f5}
#root{height:100%;display:flex;flex-direction:column}header{height:48px}#scroller{flex:1;min-height:0;overflow-y:auto}
#thread{padding:16px}.message{padding:8px 0}.bubble{background:#eee;margin-left:20%}.answer p{margin:0 0 12px}pre{overflow-x:auto}
#dock{position:sticky;bottom:0;padding:0 8px 12px}#field{min-height:80px;background:#fff;border:1px solid #ddd}</style>
<div id="root"><header>${name}</header><div id="scroller"><div id="thread">${Array.from({ length: messages }, (_, nth) => message(nth)).join("")}</div>
<div id="dock"><div id="field" contenteditable="true"><p><br></p></div></div></div></div>
<script>scroller.scrollTop = scroller.scrollHeight / 2</script></html>`;
const pages = new Map(names.map((name) => [`/${name}`, chat(name)]));
const site = createServer(({ url }, response) => {
  const html = pages.get(url!);
  if (html === undefined) return void response.writeHead(404).end();
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("long-chat"),
  password: "long-chat-only",
  env: { MIRROR_START_URL: `${origin}/a`, CHROME_HEADFUL: "0", MIRROR_SCREEN_GRAB: "0" },
});
await gateway.ready(60_000);
const { defaultBrowserType: _browser, ...phone } = devices["Pixel 7"]!;
const rttMs = Number(args.rtt);
const viewer = await openViewer({
  gateway,
  owner: "long-chat",
  link: { rttMs, jitterMs: rttMs / 20, stallRate: 0, lossRate: 0 },
  context: { ...phone, viewport: { width: 360, height: 780 } },
  picture: true,
});
const { page } = viewer;

/** When frames were seen, the picture moved, and touches were made and heard; and the last tap. */
interface Seen {
  frames: number[];
  moves: number[];
  touches: { type: string; at: number; heard: number }[];
  tap?: { at: number; shown?: number };
}
/** Watches the workbench without much to do of its own, as it would be measured with the rest. */
const watch = () =>
  page.evaluate(() => {
    const seen: Seen = { frames: [], moves: [], touches: [] };
    (window as unknown as { seen: Seen }).seen = seen;
    let by = 0;
    let shownBy = 0;
    const draw = CanvasRenderingContext2D.prototype.drawImage as (...a: unknown[]) => void;
    // Each piece of the picture that is drawn elsewhere than it was says how far that is.
    CanvasRenderingContext2D.prototype.drawImage = function (
      this: CanvasRenderingContext2D,
      ...a: unknown[]
    ) {
      if (a.length === 9 && this.canvas.className === "px-canvas") {
        const [, , from, , height, , to, , high] = a as number[];
        by = Math.round(to! - from! * (high! / height!)) || by;
      }
      draw.apply(this, a);
    };
    for (const type of ["touchstart", "touchmove", "click"])
      window.addEventListener(
        type,
        ({ timeStamp: at }) => {
          seen.touches.push({ type, at, heard: performance.now() });
          if (type === "click") seen.tap = { at };
        },
        { capture: true, passive: true },
      );
    let picture: Element | null = null;
    const afterFrame = new MessageChannel();
    afterFrame.port1.onmessage = () => {
      const now = performance.now();
      const canvas = document.querySelector("#mirror-host canvas.px-canvas");
      seen.frames.push(now);
      if (by !== shownBy) seen.moves.push(now);
      shownBy = by;
      if (seen.tap !== undefined && canvas !== null && canvas !== picture) seen.tap.shown ??= now;
      if (seen.tap?.shown !== undefined || seen.tap === undefined) picture = canvas;
    };
    const frame = () => {
      afterFrame.port2.postMessage(null);
      requestAnimationFrame(frame);
    };
    frame();
  });
/** What was seen since the last time. */
const take = () =>
  page.evaluate(() => {
    const { seen } = window as unknown as { seen: Seen };
    const taken = { ...seen };
    Object.assign(seen, { frames: [], moves: [], touches: [], tap: undefined });
    return taken;
  });
const longest = (times: number[]) =>
  Math.round(Math.max(0, ...times.slice(1).map((at, index) => at - times[index]!)));

const host = (await page.locator("#mirror-host").boundingBox())!;
const cdp = await page.context().newCDPSession(page);
const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...at: { x: number; y: number }[]) =>
  cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at });
const flick = async (way: number) => {
  const [x, middle] = [host.x + host.width / 2, host.y + host.height / 2];
  await touch("touchStart", { x, y: middle + way * 130 });
  const begin = performance.now();
  for (let step = 1; step <= 15; step++) {
    await delay(Math.max(0, begin + step * 16 - performance.now()));
    const share = step / 15;
    void touch("touchMove", {
      x,
      y: middle + way * (130 - 260 * (0.8 * share + 0.2 * share ** 2)),
    });
  }
  await touch("touchEnd");
};
const strip = page.locator(".tab-activate");
const tap = async (nth: number) => {
  await strip.nth(nth).evaluate((tab) => tab.scrollIntoView({ inline: "center" }));
  await delay(200);
  const { x, y, width, height } = (await strip.nth(nth).boundingBox())!;
  // As long as a finger rests: what goes on behind the picture hears of it, and stops.
  await touch("touchStart", { x: x + width / 3, y: y + height / 2 });
  await delay(70);
  await touch("touchEnd");
};
const pictured = () =>
  page
    .locator('#mirror-host[data-input-ready="true"] canvas.px-canvas')
    .waitFor({ timeout: 60_000 });

const result = {
  messages,
  switches: [] as Record<"kept" | "stop" | "touch" | "rest", number>[],
  flicks: [] as Record<"first" | "moves" | "gap", number>[],
};
try {
  await pictured();
  for (const [nth, name] of names.entries()) {
    if (nth === 0) continue;
    const [tab] = (await viewer.tabs()) as [string];
    await viewer.send({ t: "nav", tab, action: "newtab", url: `${origin}/${name}` });
    await waitFor("the tab", async () => (await viewer.tabs()).length > nth || undefined, {
      timeoutMs: 30_000,
      pollMs: 50,
    });
    await strip.nth(nth).waitFor();
    await pictured();
  }
  // Each has been seen once: its last picture is kept.
  for (const nth of names.keys()) {
    await tap(nth);
    await delay(500);
    await pictured();
    await delay(700);
  }
  // tsx names functions by this, which the page does not have.
  await page.evaluate("globalThis.__name = (named) => named");
  await watch();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(args.slow) });
  await delay(1_000);

  let current = names.length - 1;
  for (let nth = 0; args.only!.includes("switch") && nth < Number(args.switches); nth++) {
    current = (current + 1) % names.length;
    await take();
    await tap(current);
    await delay(150);
    const until = performance.now() + Number(args.hold) * 1_000;
    for (let way = 1; performance.now() < until; way = -way) {
      await flick(way);
      await delay(350);
    }
    const { frames, touches, tap: tapped } = await take();
    assert(tapped?.shown !== undefined, "the picture of the tab is not seen");
    await delay(4_000);
    const row = {
      kept: Math.round(tapped.shown - tapped.at),
      stop: longest(frames.filter((at) => at >= tapped.at)),
      touch: Math.round(Math.max(...touches.map(({ at, heard }) => heard - at))),
      rest: longest((await take()).frames),
    };
    result.switches.push(row);
    console.log("switch", JSON.stringify(row));
  }
  if (args.only!.includes("flick")) await viewer.shows(names[current]!);
  for (let nth = 0; args.only!.includes("flick") && nth < Number(args.flicks); nth++) {
    await take();
    await flick(nth % 2 ? -1 : 1);
    await delay(1_600);
    const { moves, touches } = await take();
    const from = touches.find(({ type }) => type === "touchmove")!.at;
    const early = moves.filter((at) => at > from && at < from + 800);
    const first = Math.round(early[0]! - from);
    const row = { first, moves: early.length, gap: longest(early) };
    result.flicks.push(row);
    console.log("flick", JSON.stringify(row));
  }
  await writeArtifact("long-chat-bench.json", JSON.stringify(result, null, 2) + "\n");
  if (args.check)
    for (const row of result.switches)
      for (const [what, most] of Object.entries(LIMITS))
        assert(row[what as keyof typeof row] <= most, `${what}: over ${most} ms`);
} finally {
  clearTimeout(timer);
  await viewer.close();
  await gateway.stop();
  site.close();
}
process.exit(0);
