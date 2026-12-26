// The first thing a person sees of a page in page mode is the page, not its bare text. The rules of
// another host's stylesheet cannot be read in the page, so the workbench fetches that sheet itself,
// and waits for it before it shows the copy, as a browser does. A real gateway with the recorder in
// its Chromium, and the built workbench in a second one behind a slow link.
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
/** Nobody is kept from a page for longer by a sheet that does not come (viewer/src/first-look.ts). */
const LONGEST_WAIT_MS = 5_000;

const site = createServer(({ url }, response) => {
  if (url === "/site.css")
    return response
      .writeHead(200, { "content-type": "text/css" })
      .end("p { position: fixed; top: 300px }");
  const name = url === "/next" ? "next" : "shop";
  const sheet = `http://localhost:${(site.address() as AddressInfo).port}/site.css`;
  response
    .writeHead(200, { "content-type": "text/html" })
    .end(
      `<!doctype html><html data-page="${name}"><title>${name}</title><link rel="stylesheet" href="${sheet}"><p>Text of the shop</p></html>`,
    );
});
await new Promise<void>((done) => site.listen(0, done));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("first-look"),
  password: "first-look-only",
  env: { MIRROR_START_URL: url },
});
await gateway.ready(60_000);
const viewer = await openViewer({
  gateway,
  owner: "first-look",
  link: { rttMs: 200, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 },
  context: { viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true },
});
const { page } = viewer;
/** The gateway fetches nothing from this computer itself: here is what it would answer. */
let answers = true;
await page.route(/\/s\/[^/]+\/a\//, async (route) => {
  if (!answers) return;
  await delay(300);
  const body = "p { position: fixed; top: 300px }";
  await route.fulfill({
    contentType: "text/css",
    headers: { "cache-control": "max-age=60" },
    body,
  });
});

/** What was on the screen, each time it became something else: nothing, the bare text or the page. */
const WATCH = `(() => {
  window.looks = [];
  setInterval(() => {
    const stage = document.querySelector("#mirror-host .mirror-stage:not([data-parked])");
    const frame = stage?.querySelector("iframe");
    const text = frame?.contentDocument?.querySelector("p");
    const seen = text && getComputedStyle(stage).opacity === "1";
    const look = !seen ? "nothing" : getComputedStyle(text).position === "fixed" ? "page" : "bare";
    if (looks.at(-1)?.look !== look) looks.push({ look, at: Math.round(performance.now()) });
  }, 4);
})()`;
const looks = async (when: string, wanted: string[]) => {
  const seen = (await page.evaluate("looks")) as { look: string; at: number }[];
  console.log(`    ${when}: ${seen.map(({ look, at }) => `${look} at ${at}`).join(", ")}`);
  const shown = seen.map(({ look }) => look).filter((look) => look !== "nothing");
  assert.deepEqual([...new Set(shown)], wanted, when);
  console.log(`ok  ${when}`);
};

let failure: unknown;
try {
  await viewer.shows("shop");
  await page.addInitScript(`if (window === top) ${WATCH}`);
  await page.reload();
  await viewer.shows("shop");
  await delay(1_500);
  await looks("a page that opens", ["page"]);

  const [tab] = (await viewer.tabs()) as [string];
  await page.evaluate("looks.length = 0");
  await viewer.send({ t: "resync-req", tab, reason: "gap" });
  await delay(1_500);
  await looks("the same page built anew", ["page"]);

  answers = false;
  await page.evaluate("looks.length = 0");
  await viewer.remote(tab, `location.href = "${url}next"; 0`);
  const from = Date.now();
  await viewer.shows("next");
  await waitFor(
    "a page whose stylesheet never comes",
    () => page.evaluate(`looks.at(-1)?.look === "bare" || undefined`),
    { timeoutMs: 10_000, pollMs: 50 },
  );
  const waited = Date.now() - from;
  assert(waited > LONGEST_WAIT_MS && waited < LONGEST_WAIT_MS + 3_000, `seen after ${waited} ms`);
  console.log(`ok  a page whose stylesheet never comes is seen after ${waited} ms`);
} catch (error) {
  failure = error;
  await screenshot(page, "first-look-failure.png").catch(() => undefined);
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
