/**
 * MooTools and Prototype.js give arrays methods of their own under names the browser uses too, after
 * the recorder has started. A page with them is recorded as the same page without them.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

/** What each does to Array, in as many words as it takes. */
const LIBRARIES = {
  "MooTools 1.3 to 1.6": `Array.from = (item) => item == null ? [] :
    typeof item === "object" && typeof item.length === "number" ? [].slice.call(item) : [item];`,
  "Prototype.js 1.7": `Array.from = (item) => {
      const found = [];
      for (let at = 0; at < (item?.length || 0); at++) found[at] = item[at];
      return found;
    };
    Array.prototype.entries = Array.prototype.toArray = function () { return [].concat(this); };`,
  "Prototype.js 1.6": `Array.prototype.toJSON = function () {
      return "[" + this.map((item) => JSON.stringify(item)).join(", ") + "]";
    };`,
};
const PAGE = `<!doctype html><title>Page</title>
  <style>p { color: red } a:hover { color: blue }</style>
  <main><p>one</p></main><iframe srcdoc="<p>in a frame</p>"></iframe>
  <script>document.fonts.add(new FontFace("Early", "url(https://fonts.test/a)"));</script>`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const record = async (library) => {
  const tab = await browser.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  await tab.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    if (window === window.top)
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await tab.evaluateOnNewDocument(AGENT_BUNDLE);
  // Before the first snapshot, as a script in the page's head.
  await tab.evaluateOnNewDocument(library);
  await tab.goto(`data:text/html,${encodeURIComponent(PAGE)}`, { waitUntil: "load" });
  const chunks = await tab.evaluate(async () => {
    const settled = () => new Promise((done) => setTimeout(done, 100));
    await settled();
    const main = document.querySelector("main");
    main.append(Object.assign(document.createElement("p"), { textContent: "two" }));
    await settled();
    document.styleSheets[0].insertRule("b { color: green }", 0);
    main.setAttribute("style", "color: red; margin: 1px");
    await settled();
    main.style.color = "blue";
    await settled();
    window.__mirror_cmd({ cmd: "snapshot", reqId: 1 });
    await settled();
    return window.__mirror_chunks;
  });
  await tab.close();
  assert.deepEqual(errors, [], "the recorder failed in the page");
  return decodeChunks(chunks).flatMap(({ kind, e }) =>
    kind === "rrweb" ? [[e.type, e.data]] : [],
  );
};

try {
  const plain = await record("");
  const text = JSON.stringify(plain);
  for (const sent of ["p { color: red; }", "two", "b { color: green }", "in a frame", "Early"])
    assert(text.includes(sent), `${sent} is missing from the page's own recording`);
  for (const [name, library] of Object.entries(LIBRARIES))
    assert.deepEqual(await record(library), plain, `${name} changes what is recorded`);
  console.log("Old libraries acceptance: their arrays change nothing of what is recorded.");
} finally {
  await browser.close();
}
