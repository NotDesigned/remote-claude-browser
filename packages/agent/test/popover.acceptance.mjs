/**
 * What the page shows by the popover attribute, a menu or a panel above all else, opens and closes in
 * the replay with it: in the page, in a shadow root and in a frame, and also when it is open already
 * as the recording begins. The replay closes none by itself.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
      import { popoverReplay } from "./src/popovers";
      window.replay = (events) => {
        const replayer = new Replayer(events, {
          root: document.body,
          liveMode: true,
          useVirtualDom: false,
          UNSAFE_replayCanvas: true,
          plugins: [popoverReplay()],
        });
        replayer.play(events.at(-1).timestamp - events[0].timestamp + 1);
        replayer.pause();
        replayer.startLive(events.at(-1).timestamp);
        replayer.enableInteract();
        window.replayer = replayer;
      };`,
    resolveDir: resolve(workspace, "packages/viewer"),
  },
  bundle: true,
  format: "iife",
  write: false,
  logLevel: "error",
});

const panel = (id, attribute = "") =>
  `<div id="${id}" popover${attribute}><button>in ${id}</button></div>`;
const PAGE = `<!doctype html><style>[popover]:popover-open { display: grid }</style>
  <button popovertarget="menu" id="opener">Menu</button>
  ${panel("menu")}${panel("other")}${panel("early", '="manual"')}
  <div id="host"></div><div id="later">no popover yet</div>
  <iframe srcdoc="${panel("framed").replaceAll('"', "&quot;")}"></iframe>
  <script>
    early.showPopover();
    host.attachShadow({ mode: "closed" }).innerHTML = ${JSON.stringify(panel("shadowed"))};
  </script>`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
/** The popovers that are open: whether they are in a frame, in a shadow root or neither. */
const openIn = () => {
  const found = [];
  const look = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.matches(":popover-open") && element.getBoundingClientRect().height > 0)
        found.push(element.id);
      const inner = element.shadowRoot ?? window.closedRoots?.get(element);
      if (inner) look(inner);
      if (element.contentDocument) look(element.contentDocument);
    }
  };
  look(window.replayer?.iframe.contentDocument ?? document);
  return found.sort();
};
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    if (window === window.top)
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    // For the test alone to look into them.
    window.closedRoots = new WeakMap();
    const { attachShadow } = Element.prototype;
    Element.prototype.attachShadow = function (init) {
      const root = attachShadow.call(this, init);
      window.closedRoots.set(this, root);
      return root;
    };
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(`data:text/html,${encodeURIComponent(PAGE)}`, { waitUntil: "load" });

  const mirror = await browser.newPage();
  await mirror.setContent("<!doctype html><body></body>");
  await mirror.addScriptTag({ content: viewer.outputFiles[0].text });
  const events = async () => {
    await new Promise((done) => setTimeout(done, 100));
    const chunks = await page.evaluate(() => window.__mirror_chunks.splice(0));
    return decodeChunks(chunks).flatMap(({ kind, e }) => (kind === "rrweb" ? [e] : []));
  };
  await mirror.evaluate((events) => window.replay(events), await events());

  const same = async (open, when) => {
    await mirror.evaluate(
      (events) => {
        for (const event of events) window.replayer.addEvent(event);
      },
      await events(),
    );
    await new Promise((done) => setTimeout(done, 50));
    assert.deepEqual(await page.evaluate(openIn), open, `the page, ${when}`);
    assert.deepEqual(await mirror.evaluate(openIn), open, `the replay, ${when}`);
  };
  await same(["early"], "at first");
  await page.click("#opener");
  await same(["early", "menu"], "with the menu open");
  // A press beside it would close it, if the browser were asked.
  await mirror.mouse.click(300, 250);
  await same(["early", "menu"], "after a press in the replay alone");
  await page.evaluate(() => document.querySelector("#other").showPopover());
  await same(["early", "other"], "with another one, which closes the first");
  await page.evaluate(() => {
    document.querySelector("#early").hidePopover();
    window.closedRoots.get(document.querySelector("#host")).firstChild.showPopover();
    const later = document.querySelector("#later");
    later.setAttribute("popover", "manual");
    later.showPopover();
  });
  await same(["later", "shadowed"], "with one in a shadow root, and one that was none before");
  await page.evaluate(() => {
    document.querySelector("#later").hidePopover();
    document.querySelector("iframe").contentDocument.querySelector("#framed").showPopover();
    window.__mirror_cmd({ cmd: "snapshot", reqId: 1 });
  });
  await same(["framed"], "with one in a frame, and after a new snapshot");
  await page.evaluate(() => {
    document.querySelector("iframe").contentDocument.querySelector("#framed").hidePopover();
    document.querySelector("#menu").showPopover();
    window.__mirror_cmd({ cmd: "snapshot", reqId: 2 });
  });
  await same(["menu"], "with the menu open in a new snapshot");
  await page.keyboard.press("Escape");
  await same([], "once the person has closed it");
  console.log(
    "Popover acceptance: the replay shows those that the page shows, and closes none itself.",
  );
} finally {
  await browser.close();
}
