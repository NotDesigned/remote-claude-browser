/**
 * What the page shows by the popover attribute, a menu or a panel above all else, opens and closes in
 * the replay with it: in the page, in a shadow root and in a frame, and also when it is open already
 * as the recording begins. One that goes to its chosen item as it opens is there in the replay, too.
 * The replay closes none by itself.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath } from "./harness.mjs";
import { collectChunks, openReplay } from "./replay.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const panel = (id, attribute = "") =>
  `<div id="${id}" popover${attribute}><button>in ${id}</button></div>`;
/** A list of items, one of which has the focus or is scrolled to as it opens. */
const list = (id, chosen) =>
  `<ul id="${id}" popover style="height: 90px; overflow: auto">${Array.from(
    { length: 60 },
    (_, at) => `<li><button ${at === 40 ? chosen : ""}>${at}</button></li>`,
  ).join("")}</ul>`;
const PAGE = `<!doctype html><style>[popover]:popover-open { display: grid }</style>
  <button id="times">Times</button>${list("byScript", "id=chosen")}
  <button id="zones" popovertarget="byFocus">Zones</button>${list("byFocus", "autofocus")}
  <button popovertarget="menu" id="opener">Menu</button>
  ${panel("menu")}${panel("other")}${panel("early", '="manual"')}
  <div id="host"></div><div id="later">no popover yet</div>
  <iframe srcdoc="${panel("framed").replaceAll('"', "&quot;")}"></iframe>
  <script>
    early.showPopover();
    times.onclick = () => {
      byScript.showPopover();
      chosen.scrollIntoView();
    };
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
  await page.evaluateOnNewDocument(collectChunks);
  await page.evaluateOnNewDocument(() => {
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

  const { mirror, follow } = await openReplay(browser, page);
  const same = async (open, when) => {
    await follow();
    assert.deepEqual(await page.evaluate(openIn), open, `the page, ${when}`);
    assert.deepEqual(await mirror.evaluate(openIn), open, `the replay, ${when}`);
  };
  await same(["early"], "at first");
  await page.bringToFront();
  await page.click("#opener");
  await same(["early", "menu"], "with the menu open");
  // A press beside it, or on its button, would close it, if the browser were asked.
  await mirror.bringToFront();
  await mirror.mouse.click(300, 250);
  const opener = await mirror.evaluate(() => {
    const { left, top } = window.replayer.iframe.getBoundingClientRect();
    const button = window.replayer.iframe.contentDocument.querySelector("#opener");
    const box = button.getBoundingClientRect();
    return { x: left + box.left + 5, y: top + box.top + 5 };
  });
  await mirror.mouse.click(opener.x, opener.y);
  await same(["early", "menu"], "after presses in the replay alone");
  await page.bringToFront();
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
  await same(["framed", "shadowed"], "with one in a frame, and after a new snapshot");
  await page.evaluate(() => {
    document.querySelector("iframe").contentDocument.querySelector("#framed").hidePopover();
    document.querySelector("#menu").showPopover();
    window.__mirror_cmd({ cmd: "snapshot", reqId: 2 });
  });
  await same(["menu"], "with the menu open in a new snapshot");
  await page.keyboard.press("Escape");
  await same([], "once the person has closed it");
  const scrolledTo = (id) =>
    (window.replayer?.iframe.contentDocument ?? document).getElementById(id).scrollTop;
  for (const [button, id] of [
    ["#times", "byScript"],
    ["#zones", "byFocus"],
  ])
    for (const time of ["first", "second"]) {
      await page.bringToFront();
      await page.click(button);
      await same([id], `with ${id} open for the ${time} time`);
      const there = await page.evaluate(scrolledTo, id);
      assert(there > 500, `${id} goes to its chosen item`);
      await mirror.bringToFront();
      let here = 0;
      // The replay scrolls there smoothly.
      for (let look = 0; look < 40 && here !== there; look += 1) {
        await new Promise((done) => setTimeout(done, 50));
        here = await mirror.evaluate(scrolledTo, id);
      }
      assert.equal(here, there, `${id} for the ${time} time`);
      await page.evaluate((id) => document.getElementById(id).hidePopover(), id);
      await same([], `with ${id} closed`);
    }
  console.log(
    "Popover acceptance: the replay shows those that the page shows, and closes none itself.",
  );
} finally {
  await browser.close();
}
