/**
 * The fonts that scripts add, in the page and in the frames of its site, reach the replay in the
 * document they belong to, and go from it once the page has taken them out again.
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
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

/** Each document adds a font at once and one later, and has the next one in a frame. */
const DOCUMENTS = ["page", "frame", "inner"];
const server = createServer((request, response) => {
  const name = request.url.slice(1);
  const next = DOCUMENTS[DOCUMENTS.indexOf(name) + 1];
  const add = (when) =>
    `document.fonts.add(new FontFace("${when} ${name}", "url(/${when}.woff2)"))`;
  response.setHeader("content-type", "text/html").end(
    !DOCUMENTS.includes(name)
      ? ""
      : `<!doctype html><title>${name}</title><p>${name}</p>
         ${next ? `<iframe src="/${next}"></iframe>` : ""}
         <script>${add("Early")}; onmessage = ({ data }) => data === "later" && ${add("Late")};</script>`,
  );
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    if (window === window.top)
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(`http://127.0.0.1:${server.address().port}/page`, { waitUntil: "load" });

  /** The replay's documents: of each head its title, and the fonts in its styles. */
  const heads = new Map();
  /** Of each node, the head it is in, and the font it is the style of. */
  const styles = new Map();
  const place = (node, parentId) => {
    if (node.tagName === "head") {
      const title = node.childNodes.find(({ tagName }) => tagName === "title");
      heads.set(node.id, title?.childNodes[0].textContent);
    }
    const [, font] = /font-family: "([^"]+)"/.exec(node.attributes?._cssText ?? "") ?? [];
    if (font) styles.set(node.id, { head: parentId, font });
    for (const child of node.childNodes ?? []) place(child, node.id);
  };
  /** What the replay has after what has been sent since the last time, and how much that was. */
  const replay = async (settled = 800) => {
    await new Promise((done) => setTimeout(done, settled));
    const chunks = await page.evaluate(() => window.__mirror_chunks.splice(0));
    for (const { kind, e } of decodeChunks(chunks)) {
      if (kind !== "rrweb") continue;
      if (e.type === 2) {
        heads.clear();
        styles.clear();
        place(e.data.node, 0);
      } else if (e.type === 3 && e.data.source === 0) {
        for (const { id } of e.data.removes) styles.delete(id);
        for (const { parentId, node } of e.data.adds) place(node, parentId);
      }
    }
    const fonts = [...styles.values()].map(({ head, font }) => `${heads.get(head)}: ${font}`);
    return { fonts: fonts.sort(), sent: chunks.join("").length };
  };
  const all = (...when) =>
    DOCUMENTS.flatMap((name) => when.map((each) => `${name}: ${each} ${name}`)).sort();

  assert.deepEqual((await replay()).fonts, all("Early"), "at first");
  await page.evaluate(() => {
    for (const each of [window, frames[0], frames[0].frames[0]]) each.postMessage("later");
  });
  assert.deepEqual((await replay()).fonts, all("Early", "Late"), "with those that came later");
  await page.evaluate(() => window.__mirror_cmd({ cmd: "snapshot", reqId: 1 }));
  const before = await replay();
  assert.deepEqual(before.fonts, all("Early", "Late"), "after a new snapshot");

  // As a reader of documents does: the fonts of each go when it is closed.
  const open = (name) =>
    page.evaluate((name) => {
      for (const face of window.opened ?? []) document.fonts.delete(face);
      const bytes = () => crypto.getRandomValues(new Uint8Array(50_000)).buffer;
      window.opened = [1, 2].map((at) => new FontFace(`${name} ${at}`, bytes()));
      for (const face of window.opened) {
        face.loaded.catch(() => {});
        document.fonts.add(face);
      }
    }, name);
  for (const name of ["One", "Two", "Three"]) {
    await open(name);
    const { fonts } = await replay();
    const [first, second] = [1, 2].map((at) => `page: ${name} ${at}`);
    assert.deepEqual(fonts, [...before.fonts, first, second].sort(), `with document ${name}`);
  }
  await page.evaluate(() => {
    for (const face of window.opened) document.fonts.delete(face);
    window.__mirror_cmd({ cmd: "snapshot", reqId: 2 });
  });
  const after = await replay();
  assert.deepEqual(after.fonts, before.fonts, "with no document open");
  assert(after.sent < before.sent + 1_000, `${after.sent - before.sent} characters stay for good`);
  console.log("Fonts acceptance: each reaches its own document, and goes when the page drops it.");
} finally {
  await browser.close();
  server.close();
}
