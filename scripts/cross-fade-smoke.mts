// A status line that changes its text: the leaving text lies on the arriving one and fades out. In
// page mode one of them is to be read at a time, as in the page. A real gateway with the recorder in
// its Chromium, and the built workbench in a second one.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { screenshot } from "./lib/artifacts.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(120_000);
const FADE_MS = 200;
/** What a page can do before it comes to removing the text that has faded out. */
const BUSY_MS = 1_000;
/** The copy of a CSS transition shows the arriving text at once: over the other for half its fade. */
const MAX_BOTH_MS = 2 * FADE_MS;

// "removed": faded by element.animate, and removed when that is over. "turns": two places, of which
// the last animation of each holds the one out of sight. "added": the same as "removed", with
// animations that are added to the element's own opacity. "again": two places with one animation each,
// which gets other keyframes at every change. "transition" and "keyframes": by CSS.
const PAGE = `<!doctype html><html data-page="lines"><meta charset="utf-8"><title>lines</title><style>
p { display: grid; font: 16px/2 sans-serif; margin: 12px } span { grid-area: 1/1 }
#transition span { transition: opacity ${FADE_MS}ms linear } #transition .out { opacity: 0 }
@keyframes out { to { opacity: 0 } } @keyframes in { from { opacity: 0 } }
#keyframes span { animation: in ${FADE_MS}ms linear }
#keyframes .out { animation: out ${FADE_MS}ms linear forwards }
</style><p id="removed"></p><p id="turns"></p><p id="added"></p><p id="again"></p><p id="transition"></p><p id="keyframes"></p><script>
let change = 0;
const TEXTS = ["Thinking", "Running a command", "Reading a file"];
const put = (line, text) => {
  const span = document.createElement("span");
  span.textContent = text;
  return line.appendChild(span);
};
for (const line of document.querySelectorAll("p")) put(line, TEXTS[0]);
put(turns, "");
put(again, "");
const own = new Map();
const fade = (span, from, to, fill, composite) =>
  span.animate([{ opacity: from }, { opacity: to }], { duration: ${FADE_MS}, fill, composite });
const fadeAgain = (span, from, to) => {
  const animation = own.get(span) ?? fade(span, from, to, "both");
  own.set(span, animation);
  animation.effect.setKeyframes([{ opacity: from }, { opacity: to }]);
  animation.currentTime = 0;
  animation.play();
};
window.next = (busyMs) => {
  const text = TEXTS[++change % TEXTS.length];
  const old = removed.lastChild;
  fade(put(removed, text), 0, 1, "none");
  fade(old, 1, 0, "none").finished.then(() => old.remove());
  const last = added.lastChild;
  fade(put(added, text), -1, 0, "both", "add");
  fade(last, 0, -1, "both", "add").finished.then(() => last.remove());
  for (const line of [turns, again]) {
    const [now, then] = change % 2 ? line.children : [...line.children].reverse();
    then.textContent = text;
    if (line === again) {
      fadeAgain(now, 1, 0);
      fadeAgain(then, 0, 1);
      continue;
    }
    fade(now, 1, 0, "forwards");
    fade(then, 0, 1, "forwards");
  }
  for (const line of [transition, keyframes]) {
    const last = line.lastChild;
    const span = put(line, text);
    if (line === transition) {
      span.className = "out";
      span.getBoundingClientRect();
      getComputedStyle(span).opacity;
      span.className = "";
    }
    last.className = "out";
    last.addEventListener(line === transition ? "transitionend" : "animationend", () => last.remove());
  }
  setTimeout(() => { for (const end = performance.now() + busyMs; performance.now() < end;); }, 50);
};
</script></html>`;
const site = createServer(({ url }, response) =>
  response
    .writeHead(200, { "content-type": "text/html" })
    .end(url === "/" ? PAGE : `<!doctype html><html data-page="other"><p>other</p></html>`),
);
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("cross-fade"),
  password: "cross-fade-only",
  env: { MIRROR_START_URL: url },
});
await gateway.ready(60_000);
const viewer = await openViewer({
  gateway,
  owner: "cross-fade",
  link: { rttMs: 60, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 },
  context: { viewport: { width: 1000, height: 760 } },
});
const { page } = viewer;

/** The texts of each line that can be read, in the page itself or in what the viewer shows. */
const READ = `(document) => Object.fromEntries([...document.querySelectorAll("p[id]")].map((line) => [
  line.id,
  [...line.children]
    .filter((text) => text.textContent && document.defaultView.getComputedStyle(text).opacity > 0.6)
    .map((text) => text.textContent),
]))`;
const COPY = `document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe").contentDocument`;
type Lines = Record<string, string[]>;
/** Until each line rests on one text, which a fade that has just begun looks like: the copy is as the page. */
async function rests(tab: string, when: string) {
  const inPage = async () => (await viewer.remote(tab, `(${READ})(document)`)) as Lines;
  await waitFor(
    `the page ${when}`,
    async () => Object.values(await inPage()).every((texts) => texts.length === 1) || undefined,
    { timeoutMs: 10_000, pollMs: 50 },
  );
  await delay(1_000);
  assert.deepEqual(await page.evaluate(`(${READ})(${COPY})`), await inPage(), `the copy ${when}`);
  console.log(`ok  ${when}`);
}
/** How long each line of the copy had two texts to read, in the seconds after the page's change. */
async function longest(tab: string, busyMs: number) {
  const found = page.evaluate(`new Promise((done) => {
    const since = {}, longest = {}, start = performance.now();
    const watch = setInterval(() => {
      const now = performance.now();
      for (const [line, texts] of Object.entries((${READ})(${COPY}))) {
        since[line] = texts.length > 1 ? since[line] ?? now : undefined;
        longest[line] = Math.max(longest[line] ?? 0, Math.round(now - (since[line] ?? now)));
      }
      if (now - start < ${busyMs} + 1500) return;
      clearInterval(watch);
      done(longest);
    }, 10);
  })`);
  await viewer.remote(tab, `next(${busyMs}); 0`);
  return (await found) as Record<string, number>;
}

let failure: unknown;
try {
  await viewer.shows("lines");
  const [lines] = (await viewer.tabs()) as [string];
  for (const busyMs of [0, BUSY_MS]) {
    const both = await longest(lines, busyMs);
    const what = `a change of a page that is busy for ${busyMs} ms`;
    console.log(`    ms with two texts to read: ${JSON.stringify(both)}`);
    for (const [line, ms] of Object.entries(both))
      assert(ms <= MAX_BOTH_MS, `${what}: "${line}" had two texts to read for ${ms} ms`);
    await rests(lines, `after ${what}`);
  }
  // The copy goes on behind the page's picture, where nobody sees it move.
  const pictured = (on: boolean) =>
    viewer
      .send({ t: "mode", tab: lines, mode: on ? "px" : "dom" })
      .then(() =>
        page.waitForSelector("canvas.px-canvas", { state: on ? "attached" : "detached" }),
      );
  const moving = () =>
    page.evaluate(
      `${COPY}.getAnimations({ subtree: true }).filter((one) => one.playState === "running").length`,
    );
  await viewer.remote(
    lines,
    "turns.animate({ rotate: ['0deg', '1deg'] }, { duration: 500, iterations: Infinity }); 0",
  );
  await waitFor("what never ends", async () => (await moving()) === 1 || undefined, {
    timeoutMs: 5_000,
    pollMs: 50,
  });
  await pictured(true);
  assert.equal(await moving(), 0, "something moves behind the picture");
  await viewer.remote(lines, "next(0); 0");
  await delay(100);
  assert.equal(await moving(), 0, "something begins to move behind the picture");
  await rests(lines, "behind its picture");
  // The copy has the page's last changes as it is seen again, long after the page has shown them.
  await viewer.remote(lines, "next(0); 0");
  await delay(500);
  await pictured(false);
  assert.equal(await moving(), 1, "what never ends goes on");
  await rests(lines, "after its picture");
  await page.reload();
  await viewer.shows("lines");
  await rests(lines, "in a workbench opened later");
  await viewer.remote(lines, "next(0); 0");
  await page.reload();
  await viewer.shows("lines");
  await rests(lines, "in a workbench opened during a change");
  await viewer.send({ t: "nav", tab: lines, action: "newtab", url: `${url}other` });
  await viewer.shows("other");
  await viewer.remote(lines, "next(0); 0");
  await page.locator(".tab-activate").first().click();
  await viewer.shows("lines");
  await rests(lines, "of a tab that changed behind another");
} catch (error) {
  failure = error;
  await screenshot(page, "cross-fade-failure.png").catch(() => undefined);
} finally {
  clearTimeout(timer);
  await viewer.close();
  await gateway.stop();
  site.closeAllConnections();
  site.close();
}
if (failure) {
  console.error(gateway.logs());
  throw failure;
}
process.exit(0);
