/**
 * Nested cross-origin frames send their documents once after loading, and not again for a font that a
 * script adds later: a frame's document sent again rebuilds it in the replay, under whoever is
 * already using it. A frame that comes back from another site is followed. One of the page's own site is
 * sent before its last picture is there. AGENT_BUNDLE_PATH runs the check against another build of the
 * agent.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(
  process.env.AGENT_BUNDLE_PATH ?? resolve(workspace, "packages/agent/dist/index.js")
);

const quoted = (html) => html.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const sandboxed = (html) =>
  `<iframe sandbox="allow-scripts" style="width:300px;height:200px" srcdoc="${quoted(html)}"></iframe>`;
const lateFont = (tag) =>
  `<script>setTimeout(() => document.fonts.add(new FontFace("Late ${tag}", "url(https://fonts.test/a)")), 1500)</script>`;
const leaf = (tag) => `<!doctype html><p id="${tag}">${tag}</p>${lateFont(tag)}`;
const PAGE = `<!doctype html><title>Frames</title>${lateFont("page")}${sandboxed(
  `<!doctype html><p>outer</p>${lateFont("outer")}${sandboxed(leaf("inner"))}`,
)}${sandboxed(leaf("single"))}`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  // Sandboxed frames stay in the page's process, where the agent is added to every document.
  args: [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-site-isolation-trials",
    "--disable-features=IsolateSandboxedIframes,site-per-process",
  ],
});

const newPage = async () => {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    if (window === window.top)
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  return page;
};
// localhost and 127.0.0.1 are two sites.
const SITE = {
  // Its stylesheet comes, and so its recording begins, after the frame has loaded.
  "/shop": () =>
    `<!doctype html><iframe src="http://localhost:${port}/bank"></iframe><link rel="stylesheet" href="/late.css">`,
  "/bank": () => `<!doctype html><p>Bank asks</p><script>
    onmessage = ({ data }) => data === "paid" && location.replace("http://127.0.0.1:${port}/paid");
  </script>`,
  "/paid": () => `<!doctype html><p>Payment accepted</p>`,
  "/album": () => `<!doctype html><p>Album</p><iframe src="/photos"></iframe>`,
  "/photos": () => `<!doctype html><p>Photos of today</p><img src="/never.png">`,
};
const server = createServer((request, response) => {
  if (request.url === "/late.css") return void setTimeout(() => response.end(), 1_000);
  if (request.url === "/never.png") return;
  response.setHeader("content-type", "text/html").end(SITE[request.url]?.() ?? "");
});
await new Promise((done) => server.listen(0, done));
const { port } = server.address();

try {
  const page = await newPage();
  await page.goto(`data:text/html,${encodeURIComponent(PAGE)}`, { waitUntil: "load" });
  // Long past the ready messages and their answers, and the 250 ms between a frame's snapshots.
  await new Promise((done) => setTimeout(done, 3_000));

  const messages = decodeChunks(await page.evaluate(() => [...window.__mirror_chunks]));
  const events = messages.filter((message) => message.kind === "rrweb").map((message) => message.e);
  assert.equal(
    events.filter((event) => event.type === 2).length,
    1,
    "the page sent more than one snapshot",
  );
  const sent = new Map();
  /** Where in the stream each frame's document was last attached. */
  const lastAt = new Map();
  /** The document each head is in. */
  const heads = new Map();
  const visit = (node, found) => {
    if (node.attributes?.id) found.push(node.attributes.id);
    if (node.tagName === "head") found.head = node.id;
    for (const child of node.childNodes ?? []) visit(child, found);
    return found;
  };
  heads.set(visit(events.find((event) => event.type === 2).data.node, []).head, "page");
  events.forEach((event, index) => {
    if (event.type !== 3 || event.data.source !== 0 || event.data.isAttachIframe !== true) return;
    for (const { node } of event.data.adds) {
      if (node.type !== 0) continue;
      const ids = visit(node, []);
      const name = ids.includes("inner") ? "inner" : ids.includes("single") ? "single" : "outer";
      sent.set(name, (sent.get(name) ?? 0) + 1);
      lastAt.set(name, index);
      heads.set(ids.head, name);
    }
  });
  const snapshotAt = events.findIndex((event) => event.type === 2);
  // Every frame is filled in the replay: its document comes after the one holding its frame.
  assert.ok(lastAt.get("outer") > snapshotAt, "the outer frame's document came before the page");
  assert.ok(lastAt.get("single") > snapshotAt, "a frame's document came before the page");
  assert.ok(lastAt.get("inner") > lastAt.get("outer"), "the inner document came before its frame");
  assert.deepEqual(
    Object.fromEntries([...sent].sort()),
    { inner: 1, outer: 1, single: 1 },
    "a frame's document was sent more than once",
  );
  const fonts = events
    .flatMap(({ type, data }) => (type === 3 && data.source === 0 ? data.adds : []))
    .filter(({ node }) => node.attributes?._cssText?.includes("Late "));
  assert.deepEqual(
    fonts.map(({ parentId, node }) => [heads.get(parentId), node.attributes._cssText]).sort(),
    ["inner", "outer", "page", "single"].map((name) => [
      name,
      `@font-face { font-family: "Late ${name}"; src: url("https://fonts.test/a"); }`,
    ]),
    "a font added later did not reach its own document",
  );
  console.log(
    "Frames acceptance: each nested frame's document was sent once, its late font alone.",
  );

  // A payment: the frame is another site's when recording begins, and then comes back to this one's.
  const shop = await newPage();
  await shop.goto(`http://127.0.0.1:${port}/shop`, { waitUntil: "load" });
  await shop.waitForFunction(() => window.__mirror_chunks.join("").includes("Bank asks"));
  await shop.evaluate(() => frames[0].postMessage("paid", "*"));
  await shop
    .waitForFunction(() => window.__mirror_chunks.join("").includes("Payment accepted"), {
      timeout: 5_000,
    })
    .catch(() => assert.fail("the page a frame came back to was not sent"));
  console.log("Frames acceptance: a frame that comes back to the page's own site is followed.");

  const album = await newPage();
  await album.goto(`http://127.0.0.1:${port}/album`, { waitUntil: "domcontentloaded" });
  await album
    .waitForFunction(() => window.__mirror_chunks.join("").includes("Photos of today"), {
      timeout: 5_000,
    })
    .catch(() => assert.fail("a frame waits for a picture that does not come"));
  console.log("Frames acceptance: a frame is sent before all in it has loaded.");
} finally {
  await browser.close();
  server.close();
}
