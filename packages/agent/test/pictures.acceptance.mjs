/**
 * Pictures take the same room in the replay as in the page, whether or not the viewer has a copy of
 * them: a page is recorded, and replayed where the pictures never come, and where they fail. The
 * page's changes to them are followed. Their size is told before the scroll the browser makes for
 * it, and the page sees nothing of that.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { build } from "esbuild";
import { chromePath, decodeChunks } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

/** The viewer's part, as mirror-replayer.ts puts it together. */
const viewer = await build({
  stdin: {
    contents: `
      import { Replayer } from "@rrweb/replay";
      import { naturalSizeReplay } from "./src/natural-size";
      window.replay = (events) => {
        const sizes = naturalSizeReplay((change) => change());
        const replayer = new Replayer(events, {
          root: document.body,
          liveMode: true,
          useVirtualDom: false,
          UNSAFE_replayCanvas: true,
          plugins: [sizes],
        });
        replayer.on("scroll-restore", sizes.settle);
        replayer.play(events.at(-1).timestamp - events[0].timestamp + 1);
        return replayer;
      };`,
    resolveDir: resolve(workspace, "packages/viewer"),
  },
  bundle: true,
  format: "iife",
  write: false,
  logLevel: "error",
});

/** What a page may ask of a picture of 300 by 160: `IMG` stands for its tag and address. */
const CASES = {
  inline: "a <IMG> b",
  block: '<IMG style="display:block">',
  "max-width and height auto": '<IMG style="max-width:100%;height:auto">',
  "max-width alone": '<IMG style="display:block;max-width:100%">',
  "both limits": '<IMG style="max-width:100%;max-height:50px">',
  "full width": '<IMG style="width:100%;height:auto">',
  "a height of its own": '<IMG style="height:80px">',
  "a width attribute": '<IMG width="100">',
  "attributes of another ratio":
    '<IMG width="400" height="100" style="max-width:100%;height:auto">',
  cover: '<IMG style="width:100px;height:100px;object-fit:cover">',
  "a ratio in a rule": '<IMG class="square">',
  "a ratio in its style": '<IMG style="width:100%;aspect-ratio:2/1">',
  "in a row": '<div style="display:flex"><IMG style="width:90px"><p>text</p></div>',
  "in a column": '<div style="display:flex;flex-direction:column"><IMG><p>text</p></div>',
  "in a grid": '<div style="display:grid;grid-template-columns:1fr 1fr"><IMG><p>text</p></div>',
  "with a border":
    '<IMG style="box-sizing:border-box;padding:9px;border:3px solid;max-width:100%">',
  "twice as dense": '<img srcset="/picture?w=600&h=320&N 2x">',
  "by width": '<img sizes="150px" srcset="/picture?w=600&h=320&N 600w">',
  "in a picture": '<picture><source srcset="/picture?w=300&h=160&N"><img></picture>',
  "with words for it": '<IMG alt="What the picture shows">',
};
const quoted = (html) => html.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
let number = 0;
const sections = (late, cases = Object.entries(CASES)) =>
  cases
    .map(
      ([name, html]) =>
        `<section data-case="${name}">${html
          .replace("<IMG", '<img src="/picture?w=300&h=160&N"')
          .replaceAll("&N", () => `${late}&n=${(number += 1)}`)}</section>`,
    )
    .join("");
const STYLE =
  "<style>body{margin:0;font:16px/24px Arial}section{width:200px;overflow:hidden}.wide section{width:500px}.square{width:100%;aspect-ratio:1}</style>";
const framed = (html, sandbox = "") =>
  `<iframe ${sandbox} style="width:300px;height:400px" srcdoc="${quoted(html)}"></iframe>`;
/** After its document, by when that has been recorded. */
const LATE_MS = 1_200;
const PAGE = `<!doctype html><title>Pictures</title>${STYLE}
  <main>${sections("")}${sections("&late")}</main>
  <main class="wide">${sections("&late")}</main>
  <div id="host"></div>
  <script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML =
    ${JSON.stringify(STYLE + sections("&late"))}</script>
  ${framed(`<!doctype html>${STYLE}${sections("&late")}`)}
  ${framed(`<!doctype html>${STYLE}${sections("&late")}`, 'sandbox="allow-scripts"')}`;
/** How a page has a picture show another file, or the same one at another size. */
const CHANGES = {
  "another address": ["<IMG>", (img) => (img.src = "/picture?w=90&h=60&slow")],
  "an address no more": ["<IMG>", (img) => img.removeAttribute("src")],
  "a file that is gone": ["<IMG>", (img) => (img.src = "/gone")],
  "another set": [
    '<img srcset="/picture?w=600&h=300&N 2x">',
    (img) => (img.srcset = img.srcset.replace("2x", "3x")),
  ],
  "another width": [
    '<img sizes="150px" srcset="/picture?w=600&h=300&N 600w">',
    (img) => (img.sizes = "90px"),
  ],
  "another source": [
    '<picture><source srcset="/picture?w=300&h=160&N"><IMG></picture>',
    (img) => (img.previousSibling.srcset = "/picture?w=70&h=30"),
  ],
  "a source no more": [
    '<picture><source srcset="/picture?w=70&h=30&N"><IMG></picture>',
    (img) => img.previousSibling.remove(),
  ],
  "another window": ['<img sizes="50vw" srcset="/picture?w=600&h=300&N 600w">', () => {}],
};
const CHANGED = `<!doctype html><title>Changed</title>${STYLE}<main class="wide">
  ${sections(
    "",
    Object.entries(CHANGES).map(([name, [html]]) => [name, html]),
  )}</main>`;
/** Its own observers change the size of pictures further up than what they watch, over and over. */
const SCROLLED = `<!doctype html><title>Scrolled</title>
  <div id="list" style="height:300px;overflow:auto">
    <img id="above" src="/picture?w=300&h=160&late">
    <p style="height:600px">before</p><p id="read" style="height:900px">read</p>
  </div>
  <img id="part" src="/part">
  <img id="never" src="/never">
  <main><div><div><textarea id="text" style="height:50px"></textarea></div></div></main>
  <script>
    window.seen = [];
    new ResizeObserver(([{ contentRect }]) => {
      for (const picture of document.images) picture.style.minWidth = contentRect.height + "px";
    }).observe(text);
    const { observe } = ResizeObserver.prototype;
    ResizeObserver.prototype.observe = function (...args) {
      seen.push("observe");
      return observe.apply(this, args);
    };
    for (const name of ["naturalWidth", "naturalHeight"])
      Object.defineProperty(HTMLImageElement.prototype, name, {
        configurable: true,
        get() { seen.push(name); return 0; },
      });
    addEventListener("error", ({ message }) => message && seen.push(message));
    list.scrollTop = 500;
  </script>`;

/** A picture of 200 by 90 whose last bytes can be kept back. */
function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.from([0, 0, 0, 200, 0, 0, 0, 90, 8, 0, 0, 0, 0]);
  const rows = deflateSync(Buffer.alloc(90 * 201), { level: 0 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", rows),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

let asked = 0;
const server = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, "http://pictures.test");
  const html = {
    "/page": PAGE,
    "/changed": CHANGED,
    "/scrolled": SCROLLED,
    "/replay": "<!doctype html>",
  }[pathname];
  if (html !== undefined) {
    asked = Date.now();
    return void response.writeHead(200, { "content-type": "text/html" }).end(html);
  }
  if (request.headers["x-viewer"] === "fail") return void response.writeHead(404).end();
  if (request.headers["x-viewer"] || pathname === "/never") return;
  if (pathname === "/part") {
    const bytes = png();
    response.writeHead(200, { "content-type": "image/png" });
    setTimeout(() => response.write(bytes.subarray(0, -200)), 1_000);
    return void setTimeout(() => response.end(bytes.subarray(-200)), 6_000);
  }
  if (pathname !== "/picture") return void response.writeHead(404).end();
  const [width, height] = [searchParams.get("w"), searchParams.get("h")];
  setTimeout(
    () =>
      response
        .writeHead(200, { "content-type": "image/svg+xml" })
        .end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`),
    searchParams.has("late") ? asked + LATE_MS - Date.now() : searchParams.has("slow") ? 400 : 0,
  );
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

/** The room of every case in a page and the frames it can read, in order. */
const measure = () => {
  const rooms = [];
  const visit = (root, where) => {
    for (const section of root.querySelectorAll("section")) {
      const picture = section.querySelector("img").getBoundingClientRect();
      const room = [picture.width, picture.height, section.getBoundingClientRect().height];
      rooms.push(`${where}, ${section.dataset.case}: ${room.map((px) => px.toFixed(1)).join(" ")}`);
    }
    const host = root.querySelector("#host");
    if (host) visit(host.shadowRoot, `${where} shadow`);
    root.querySelectorAll("iframe").forEach((frame, index) => {
      if (frame.contentDocument) visit(frame.contentDocument, `${where} frame ${index}`);
    });
  };
  visit(window.replayer?.iframe.contentDocument ?? document, "page");
  return rooms;
};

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
const record = async (path) => {
  const page = await browser.newPage();
  await page.setViewport({ width: 1_000, height: 700 });
  page.on("requestfailed", (request) => console.error(request.url(), request.failure()?.errorText));
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    if (window === window.top)
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
  const events = async () =>
    decodeChunks(await page.evaluate(() => [...window.__mirror_chunks]))
      .filter(({ kind }) => kind === "rrweb")
      .map(({ e }) => e);
  return { page, events };
};
const sizesIn = (event) =>
  event.type === 3 && event.data.source === 0
    ? event.data.attributes.flatMap(({ attributes }) => attributes.rr_naturalSize ?? [])
    : [];

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
/** The rooms in a replay of the page's events whose own copies never come, or fail. */
const replayed = async (events, copies) => {
  // The gateway takes these from a frame (assets/rewrite.ts).
  const recorded = JSON.parse(JSON.stringify(events), (name, value) =>
    name === "sandbox" || name === "srcdoc" ? undefined : value,
  );
  const replay = await browser.newPage();
  await replay.setExtraHTTPHeaders({ "x-viewer": copies });
  await replay.goto(`${origin}/replay`);
  await replay.evaluate(viewer.outputFiles[0].text);
  await replay.evaluate((events) => void (window.replayer = window.replay(events)), recorded);
  if (copies === "fail")
    await replay.waitForFunction(() => {
      const pictures = (root) =>
        [...root.querySelectorAll("*")].flatMap((element) => {
          const inside = element.shadowRoot ?? element.contentDocument;
          return element.localName === "img" ? element : inside ? pictures(inside) : [];
        });
      return pictures(window.replayer.iframe.contentDocument).every(({ complete }) => complete);
    });
  await replay.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const rooms = await replay.evaluate(measure);
  // With it go the connections that wait for a picture: one host has six.
  await replay.close();
  return rooms;
};

try {
  {
    const { page, events } = await record("/page");
    await page.waitForFunction(() => document.readyState === "complete", { timeout: 60_000 });
    await delay(1_000);
    const rooms = await page.evaluate(measure);
    const cases = Object.keys(CASES).length;
    assert.equal(rooms.length, 5 * cases);
    // The page cannot look into its sandboxed frame, which is as the other one.
    const inSandbox = rooms.slice(-cases).map((room) => room.replace("frame 0", "frame 1"));
    for (const copies of ["never come", "fail"])
      assert.deepEqual(await replayed(await events(), copies), [...rooms, ...inSandbox], copies);
  }
  {
    const { page, events } = await record("/changed");
    await page.waitForFunction(() => document.readyState === "complete", { timeout: 60_000 });
    const follow = async (when) => {
      const rooms = await page.evaluate(measure);
      assert.deepEqual(await replayed(await events(), "fail"), rooms, when);
      return rooms;
    };
    const before = await follow("at first");
    for (const [name, [, change]] of Object.entries(CHANGES))
      await page.evaluate(
        (name, change) =>
          new Function(`return (${change})`)()(
            document.querySelector(`[data-case="${name}"] img`),
          ) && undefined,
        name,
        String(change),
      );
    await delay(100);
    const [another] = await follow("while a new picture is on its way");
    assert.equal(another, before[0], "the old picture stays until then");
    await delay(600);
    const after = await follow("with other pictures");
    await page.setViewport({ width: 600, height: 700 });
    await delay(400);
    const last = await follow("in another window");
    const same = (some, others) => some.filter((room, index) => room === others[index]);
    assert.equal(same(before, after).length, 1, "each change is one that shows");
    assert.equal(same(after, last).length, before.length - 1);
  }
  {
    const { page, events } = await record("/scrolled");
    await page.waitForFunction(() => list.scrollTop > 600, { timeout: 10_000 });
    await delay(300);
    const before = await events();
    const told = before.findIndex((event) => sizesIn(event).includes("300 160"));
    const scrolled = before.findIndex(
      ({ type, data }) => type === 3 && data.source === 3 && data.y > 600,
    );
    assert(told > 0, "the picture's size was not told");
    assert(scrolled > told, "the page's scroll came before the picture it was for");
    assert(!(await page.evaluate(() => part.complete)));
    assert(
      before.some((event) => sizesIn(event).includes("200 90")),
      "a picture of which only the end is missing was not told of",
    );
    await page.evaluate(() => (above.src = "/gone"));
    await delay(500);
    const gone = (await events())
      .slice(before.length)
      .flatMap(({ data }) => data.attributes ?? [])
      .filter(({ attributes }) => attributes.rr_naturalSize === null);
    assert.equal(gone.length, 1, "a picture the page lost keeps its size");
    for (const height of [80, 60, 90]) {
      await page.evaluate((height) => (text.style.height = `${height}px`), height);
      await delay(100);
    }
    assert.equal(await page.evaluate(() => never.style.minWidth), "90px");
    assert.deepEqual(await page.evaluate(() => window.seen), []);
  }
  console.log(`Pictures acceptance: ${Object.keys(CASES).length} ways to lay out a picture.`);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
