/**
 * A page that opens another conversation adds all of it at once, and the viewer waits while the
 * recorder works through it. The DOM calls that cost the most for each node are counted: those that
 * make an object of the page's (a NodeList, the attributes) and those that climb to its root.
 * The events have to stay whole, and in an order a replay can follow.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

/** For each added node, at most. Only a text asks its ancestors whether it is masked. */
const MOST_CALLS = { childNodes: 0, attributes: 0, closest: 0.5, contains: 1 };

/** The nodes added by the only change in `chunks`. */
const addsOf = (chunks) =>
  decodeChunks(chunks).find(
    ({ kind, e }) => kind === "rrweb" && e.type === 3 && e.data.source === 0,
  ).e.data.adds;

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const page = await browser.newPage();
  // Before the agent, which takes these for the browser's own.
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    const calls = (window.__calls = {});
    const { apply } = Reflect;
    const counted = (name, original) =>
      function (...args) {
        calls[name] = (calls[name] ?? 0) + 1;
        return apply(original, this, args);
      };
    for (const [prototype, names] of [
      [Node.prototype, ["childNodes", "contains"]],
      [Element.prototype, ["attributes", "closest"]],
    ])
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        const part = descriptor.get === undefined ? "value" : "get";
        descriptor[part] = counted(name, descriptor[part]);
        Object.defineProperty(prototype, name, descriptor);
      }
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(`data:text/html,${encodeURIComponent("<!doctype html><main></main>")}`);
  await page.waitForFunction(() => window.__mirror_chunks.join("").includes('"kind":"rrweb"'));

  const { chunks, calls, nodes } = await page.evaluate(async () => {
    window.__mirror_chunks = [];
    const row =
      '<div class="turn" data-row="1"><p class="text">words <b>bold</b> words</p>' +
      '<button type="button" class="icon"><svg viewBox="0 0 1 1"><path d="M0 0"/></svg></button></div>';
    const thread = document.createElement("div");
    thread.innerHTML = row.repeat(300);
    document.querySelector("main").append(thread);
    for (const name in window.__calls) delete window.__calls[name];
    // The recorder's observer runs before the next task.
    await new Promise((done) => setTimeout(done, 0));
    const counts = { ...window.__calls };
    const walker = document.createTreeWalker(thread);
    let count = 1;
    while (walker.nextNode()) count += 1;
    return { chunks: window.__mirror_chunks, calls: counts, nodes: count };
  });

  const adds = addsOf(chunks);
  assert.equal(adds.length, nodes, "each added node is recorded, once");
  const added = new Set(adds.map(({ node }) => node.id));
  const known = new Set();
  for (const { parentId, nextId, node } of adds) {
    for (const id of [parentId, nextId])
      assert(!added.has(id) || known.has(id), `node ${node.id} came before node ${id}`);
    known.add(node.id);
  }

  for (const [name, most] of Object.entries(MOST_CALLS)) {
    const each = (calls[name] ?? 0) / nodes;
    assert(each <= most, `${name} was called ${each.toFixed(1)} times for each added node`);
  }

  // Attributes are read by name, which finds neither of these.
  const odd = await page.evaluate(async () => {
    window.__mirror_chunks = [];
    const element = document.createElement("i");
    element.setAttributeNS(null, "fooBar", "capital");
    element.setAttribute("x:y", "first");
    element.setAttributeNS("urn:x", "x:y", "second");
    document.querySelector("main").append(element);
    await new Promise((done) => setTimeout(done, 0));
    return window.__mirror_chunks;
  });
  assert.deepEqual(addsOf(odd)[0].node.attributes, { fooBar: "capital", "x:y": "second" });
  console.log(JSON.stringify({ ok: true, nodes }));
} finally {
  await browser.close();
}
