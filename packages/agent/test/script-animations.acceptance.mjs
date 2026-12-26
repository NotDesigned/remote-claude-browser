/**
 * What scripts animate reaches the wire: the DOM does not say that a text fades out before it is
 * removed. And following it costs next to nothing on a page with thousands of animations, as a long
 * conversation has: asking the page for all of them took a third of its main thread.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const MANY = 3_000;
const MAX_SHARE = 0.1;
const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { createAgentBundle } = await import(resolve(workspace, "packages/agent/dist/index.js"));
const wait = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on("request", (request) =>
    request.respond({
      contentType: "text/html",
      body: `<!doctype html><style>
          @keyframes pulse { from { opacity: 0.9 } }
          i { animation: pulse 1s infinite paused }
        </style><p id="status"><span id="leaving">Thinking</span></p><main>${"<i>x</i>".repeat(MANY)}</main>`,
    }),
  );
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    // Each of these calls walks every animation the page has.
    window.walks = 0;
    for (const prototype of [Element.prototype, Document.prototype]) {
      const native = prototype.getAnimations;
      prototype.getAnimations = function (...args) {
        window.walks += 1;
        return native.apply(this, args);
      };
    }
  });
  await page.evaluateOnNewDocument(createAgentBundle({}));
  await page.goto("https://site.test/", { waitUntil: "load" });

  const events = async () =>
    decodeChunks(await page.evaluate(() => window.__mirror_chunks))
      .filter(({ kind }) => kind === "rrweb")
      .map(({ e }) => e);
  /** The animations told of an element from the event `from` on, each time they were. */
  const told = async (id, from = 0) =>
    (await events())
      .slice(from)
      .filter(({ type, data }) => type === 5 && data.tag === "mirror:script-animations")
      .flatMap(({ data }) => data.payload)
      .filter((element) => element.id === id)
      .map(({ animations }) => animations);
  const next = async (what, id, from, matches) => {
    for (const end = Date.now() + 5_000; Date.now() < end; await wait(50))
      if ((await told(id, from)).some(matches)) return;
    assert.fail(`never told: ${what}. Seen: ${JSON.stringify(await told(id, from))}`);
  };
  const now = async () => (await events()).length;
  const idOf = (selector) =>
    page.evaluate((query) => {
      const element = document.querySelector(query);
      for (let id = 1; id < 100_000; id++) if (window.__mirror_node(id) === element) return id;
      throw new Error(`${query} has no id`);
    }, selector);
  for (const end = Date.now() + 5_000; !(await events()).some(({ type }) => type === 2);) {
    assert(Date.now() < end, "no snapshot");
    await wait(50);
  }
  const leaving = await idOf("#leaving");

  // One text fades out while the next one fades in over it.
  await page.evaluate(() => {
    const fade = [{ opacity: 0 }, { opacity: 1 }];
    const old = document.querySelector("#leaving");
    old.before(
      Object.assign(document.createElement("span"), { id: "arriving", textContent: "On" }),
    );
    document.querySelector("#arriving").animate(fade, 200);
    window.fading = old.animate(fade, { duration: 200, direction: "reverse", fill: "forwards" });
  });
  const arriving = await idOf("#arriving");
  await next("the fade", leaving, 0, ([fade]) => fade?.still === false);
  const all = await events();
  const added = all.findIndex(({ data }) => data.adds?.some(({ node }) => node.id === arriving));
  const { payload } = all[added + 1].data;
  assert.deepEqual(
    payload.map(({ id, animations: [{ frames, timing }] }) => [
      id,
      frames.map(({ opacity }) => opacity),
      timing.direction,
    ]),
    [
      [arriving, ["0", "1"], "normal"],
      [leaving, ["0", "1"], "reverse"],
    ],
    "both fades come with the change",
  );
  const held = ([fade]) => fade?.still && fade.time === 200;
  await next("that it stays faded out", leaving, 0, held);
  await next("that the other one is over", arriving, 0, (animations) => animations.length === 0);

  // What the viewer builds anew, it is told of again.
  let from = await now();
  await page.evaluate(() => document.querySelector("#status").append(window.fading.effect.target));
  await next("one that was moved", leaving, from, held);
  from = await now();
  await page.evaluate(() => window.__mirror_cmd({ cmd: "snapshot" }));
  await next("one in a new snapshot", leaving, from, held);

  from = await now();
  // It stands still from a frame that comes, and not at once.
  const paused = await page.evaluate(async () => {
    window.fading.currentTime = 50;
    window.fading.pause();
    return (await window.fading.ready).currentTime;
  });
  // It says 49.999999999999986 at times.
  assert(paused > 49 && paused < 200, `paused at ${paused}`);
  const there = (time) => Math.round(time) === Math.round(paused);
  await next("a pause", leaving, from, ([fade]) => fade?.still && there(fade.time));
  await page.evaluate(() => window.fading.cancel());
  await next("that it was cancelled", leaving, from, (animations) => animations.length === 0);

  await page.evaluate(() => {
    for (const element of document.querySelectorAll("i"))
      element.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 900, iterations: Infinity });
  });
  await wait(1_000);
  const before = await page.metrics();
  await wait(3_000);
  const after = await page.metrics();
  const share =
    (after.ScriptDuration - before.ScriptDuration) / (after.Timestamp - before.Timestamp);
  assert(share < MAX_SHARE, `${MANY} animations take ${share} of the main thread`);
  assert.equal(await page.evaluate(() => window.walks), 0, "walks over all animations");
  console.log(JSON.stringify({ ok: true, animations: MANY, share: Number(share.toFixed(3)) }));
} finally {
  await browser.close();
}
