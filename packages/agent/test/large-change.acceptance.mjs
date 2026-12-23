/**
 * A page that opens another conversation adds all of it at once, and the viewer waits while the
 * recorder works through it. The DOM calls that cost the most for each node are counted: those that
 * make an object of the page's (a NodeList, the attributes) and those that climb to its root.
 * The events have to stay whole, and in an order a replay can follow. What is in sight goes out first.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

/** For each added node, at most. Only a text asks its ancestors whether it is masked. */
const MOST_CALLS = { childNodes: 0, attributes: 0, closest: 0.5, contains: 1 };

/** The page's events in `chunks`: the parts of its only change, and the scroll between them. */
const eventsOf = (chunks) =>
  decodeChunks(chunks).flatMap(({ kind, e }) => (kind === "rrweb" && e.type === 3 ? [e.data] : []));
/** The nodes that change added. */
const addsOf = (chunks) =>
  eventsOf(chunks).flatMap(({ source, adds }) => (source === 0 ? adds : []));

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
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto";
    const thread = document.createElement("div");
    thread.innerHTML = row.repeat(300);
    scroller.append(thread);
    // The box around the scroller has nothing out of sight itself.
    const box = document.createElement("div");
    box.append(scroller);
    document.querySelector("main").append(box);
    // As a conversation opens, and before the browser has laid out anything for a frame.
    scroller.scrollTop = scroller.scrollHeight;
    for (const name in window.__calls) delete window.__calls[name];
    // The recorder's observer runs before the next task.
    await new Promise((done) => setTimeout(done, 0));
    const counts = { ...window.__calls };
    const walker = document.createTreeWalker(box);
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

  const [first, scroll, ...after] = eventsOf(chunks);
  const rest = after.filter(({ source }) => source === 0);
  assert(
    first.more && first.adds.length < 1_000,
    `${first.adds.length} nodes are in the first part`,
  );
  const rowsIn = ({ adds }) => adds.filter(({ node }) => node.attributes?.class === "turn").length;
  assert(rowsIn(first) >= 10, "the first part has what is in sight");
  assert.deepEqual([scroll.source, scroll.end], [3, true], "and where it is scrolled to");
  assert(rest.length > 0 && rest.every(({ more }, at) => (more === true) === at < rest.length - 1));
  assert.equal(
    [first, ...rest].reduce((sum, part) => sum + rowsIn(part), 0),
    300,
  );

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
