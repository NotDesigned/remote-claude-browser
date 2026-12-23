/**
 * The pointer is the viewer's own: the page's :hover shows at once under it. A recorded pointer
 * would be replayed over that, half a second late and one place after the other, as a second
 * highlight that trails behind. So neither its way nor its presses are recorded.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const MOUSE_MOVE = 1;
const MOUSE_INTERACTION = 2;
const TOUCH_MOVE = 6;
const DRAG = 12;
const FOCUS_AND_BLUR = [5, 6];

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
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(createAgentBundle({}));
  const rows = Array.from({ length: 12 }, (_, row) => `<li>row ${row}</li>`).join("");
  await page.goto(
    `data:text/html,${encodeURIComponent(`<!doctype html><style>li{height:30px}li:hover{background:red}</style><ul>${rows}</ul><button onclick="this.textContent='pressed'">press</button>`)}`,
    { waitUntil: "load" },
  );
  for (let y = 20; y < 380; y += 12) {
    await page.mouse.move(80, y);
    await new Promise((done) => setTimeout(done, 20));
  }
  await page.click("button");
  // The recorder library hands pointer positions over every 500 ms.
  await new Promise((done) => setTimeout(done, 900));

  const events = decodeChunks(await page.evaluate(() => [...window.__mirror_chunks]))
    .filter((message) => message.kind === "rrweb" && message.e.type === 3)
    .map((message) => message.e.data);
  assert(JSON.stringify(events).includes("pressed"), "the page's change was not recorded");
  const pointer = events.filter(
    ({ source, type }) =>
      [MOUSE_MOVE, TOUCH_MOVE, DRAG].includes(source) ||
      (source === MOUSE_INTERACTION && !FOCUS_AND_BLUR.includes(type)),
  );
  assert.equal(pointer.length, 0, `${pointer.length} recorded pointer events`);
  console.log(JSON.stringify({ ok: true, events: events.length }));
} finally {
  await browser.close();
}
