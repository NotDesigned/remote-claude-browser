/**
 * Claude's status marks: their script animations reach the wire, and following them costs next to
 * nothing in a long conversation, where every turn has a mark and the page has many animations.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const TURNS = 40;
const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { createAgentBundle } = await import(resolve(workspace, "packages/agent/dist/index.js"));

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
          @keyframes fade { from { opacity: 0.9 } to { opacity: 1 } }
          i { animation: fade 1s infinite paused }
        </style><main></main><script>
          for (let turn = 0; turn < ${TURNS}; turn += 1) {
            const box = document.createElement("div");
            box.innerHTML = '<span data-testid="TurnStatusClayMark"><b></b></span>' + "<i>x</i>".repeat(40);
            document.querySelector("main").append(box);
          }
          const frames = [{ opacity: 0 }, { opacity: 1 }];
          window.last = [...document.querySelectorAll("b")].at(-1).animate(frames, { duration: 900, iterations: Infinity });
        </script>`,
    }),
  );
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    // Every animation the page has is walked by each of these calls.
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
  await page.goto("https://claude.ai/fixture", { waitUntil: "load" });

  const updates = async () =>
    decodeChunks(await page.evaluate(() => [...window.__mirror_chunks]))
      .filter((message) => message.kind === "rrweb" && message.e.type === 5)
      .map((message) => message.e.data)
      .filter((data) => data.tag === "mirror:working-mark-animation")
      .map((data) => data.payload);
  const next = async (what, matches) => {
    for (const end = Date.now() + 5_000; Date.now() < end;) {
      const found = (await updates()).findLast(matches);
      if (found) return found;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
    assert.fail(`no update: ${what}. Seen: ${JSON.stringify(await updates())}`);
  };
  const running = await next("a running mark", ({ tracks }) => tracks[0]?.paused === false);
  assert.equal(running.tracks[0].duration, 900);
  assert.equal(running.tracks[0].iterations, null);

  const seconds = 4;
  const before = await page.evaluate(() => window.walks);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, seconds * 1_000));
  const walks = ((await page.evaluate(() => window.walks)) - before) / seconds;
  assert(walks <= 8, `${walks} walks over all animations a second, for ${TURNS} marks`);

  await page.evaluate(() => window.last.pause());
  await next("a paused mark", ({ tracks }) => tracks[0]?.paused === true);
  await page.evaluate(() => window.last.cancel());
  await next("a stopped mark", ({ id, tracks }) => id === running.id && tracks.length === 0);
  console.log(JSON.stringify({ ok: true, turns: TURNS, walksPerSecond: walks }));
} finally {
  await browser.close();
}
