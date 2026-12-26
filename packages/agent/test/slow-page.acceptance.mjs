/**
 * A page is recorded as soon as the browser shows something of it: one script that is slow to answer
 * keeps back what comes after it, and nothing else. What the browser itself waits for, a stylesheet in
 * the head, is waited for here as well.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";
import { collectChunks, openReplay } from "./replay.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const SLOW_MS = 5_000;
const FILES = {
  "/script": `<!doctype html><p>An article</p><script src="/slow.js"></script><p>and its end</p>`,
  "/sheet": `<!doctype html><link rel="stylesheet" href="/slow.css"><p>An article</p>
    <script src="/quick.js"></script><p>and its end</p>`,
  "/slow.js": "document.body.append('by script')",
  "/quick.js": "",
  "/slow.css": "p { color: red }",
};
const TYPES = { js: "text/javascript", css: "text/css" };
const server = createServer((request, response) => {
  const name = request.url;
  response.setHeader("content-type", TYPES[name.split(".")[1]] ?? "text/html");
  setTimeout(() => response.end(FILES[name] ?? ""), name.includes("slow") ? SLOW_MS : 0);
}).listen(0, "127.0.0.1");
await new Promise((done) => server.once("listening", done));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  /** When the page was first painted and when it was first recorded, by its own clock. */
  const open = async (name) => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(collectChunks);
    await page.evaluateOnNewDocument(AGENT_BUNDLE);
    await page.goto(`http://127.0.0.1:${server.address().port}${name}`, { waitUntil: [] });
    const { painted, recorded } = await page.evaluate(async () => {
      const time = (check) =>
        new Promise((done) => {
          const timer = setInterval(() => {
            const at = check();
            if (at === undefined) return;
            clearInterval(timer);
            done(at);
          }, 20);
        });
      const paint = () => performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
      const said = () => (window.__mirror_chunks.length > 2 ? performance.now() : undefined);
      const [painted, recorded] = await Promise.all([time(paint), time(said)]);
      return { painted, recorded };
    });
    return { page, painted, recorded };
  };

  const script = await open("/script");
  assert(script.painted < 1_000, `painted after ${script.painted} ms`);
  assert(script.recorded < 4_000, `recorded after ${script.recorded} ms`);
  const { mirror, follow } = await openReplay(browser, script.page);
  // Its tab is behind the replay now, where no frames are drawn.
  await script.page.waitForFunction(() => document.readyState === "complete", { polling: 100 });
  await follow();
  const text = () =>
    (window.replayer?.iframe.contentDocument ?? document).body.textContent.replace(/\s+/g, " ");
  const all = await script.page.evaluate(text);
  assert.match(all, /An article.*by script.*and its end/);
  assert.equal(await mirror.evaluate(text), all);

  const sheet = await open("/sheet");
  assert(sheet.painted > SLOW_MS - 500, `the browser waits for it: ${sheet.painted} ms`);
  assert(sheet.recorded > SLOW_MS - 500, `recorded without its stylesheet: ${sheet.recorded} ms`);
  assert(sheet.recorded < SLOW_MS + 500, `recorded after ${sheet.recorded} ms`);
  const events = decodeChunks(await sheet.page.evaluate(() => window.__mirror_chunks));
  assert.match(JSON.stringify(events), /color: red/);
  console.log("Slow page acceptance: a page is recorded once something of it is shown.");
} finally {
  await browser.close();
  server.close();
}
