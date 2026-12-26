/**
 * A page that lays out by the rules of its stylesheets, as a grid does its columns, that adds a sheet
 * to those it has adopted, or that switches one off and another on, looks the same in the replay,
 * whichever way it does so.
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

const COLUMNS = `<style>
    div { position: absolute }
    .a { left: 10px } .b { left: 110px } .c { left: 210px }
    @media all { .a { top: 1px } @media all { .b { top: 1px } } }
    @media print { .c { top: 7px } }
  </style><div class="a">first</div><div class="b">second</div><div class="c">third</div><div class="d">d</div>`;
/** A sheet that a page has only for whoever chooses it. */
const THEME = (id, rel, z) =>
  `<link id="${id}" rel="${rel}" title="${id}" href="data:text/css,div { z-index: ${z} }">`;
const DARK = THEME("dark", "alternate stylesheet", 2);
const PAGE = `<!doctype html>${DARK}${THEME("light", "stylesheet", 1)}${COLUMNS}<style id="extra">div { opacity: 0.1 }</style><p id="host"></p>
  <link id="late" rel="alternate stylesheet" href="data:text/css,.d { z-index: 3 }">
  <link id="linked" rel="stylesheet" href="data:text/css,div { color: navy }">
  <iframe srcdoc="${(DARK + COLUMNS).replaceAll('"', "&quot;")}"></iframe>
  <script>
    host.attachShadow({ mode: "open" }).innerHTML = "<i>in a shadow root</i>";
    extra.disabled = true;
    // Each change is told of these, whose rules those are and what they say.
    const [first, second, third, all, print] = [...document.styleSheets[2].cssRules].slice(1);
    const adopted = (text) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      return sheet;
    };
  </script>`;

/** Each change, by a script of its own, and how many events tell it. */
const CHANGES = {
  "a column's place by name": [() => (first.style.left = "20px"), 1],
  "all of a rule": [() => (second.style.cssText = "left: 120px; color: red"), 1],
  "all of a rule, put in place of its style": [() => (third.style = "left: 220px"), 1],
  "a selector": [() => (third.selectorText = ".c, .d"), 1],
  "rules in others": [
    () => {
      all.cssRules[0].style.top = "2px";
      all.cssRules[1].cssRules[0].style.top = "3px";
    },
    2,
  ],
  "what a group of rules is for": [() => (print.media.mediaText = "screen"), 1],
  "one more medium": [() => print.media.appendMedium("print"), 1],
  "rules of a frame": [
    () => {
      const framed = frames[0].document.styleSheets[1].cssRules;
      framed[2].style.left = "130px";
      framed[4].cssRules[1].cssRules[0].style.top = "4px";
    },
    2,
  ],
  "by name and by method, in turn": [
    () => {
      first.style.left = "30px";
      first.style.setProperty("top", "5px", "important");
      first.style.color = "green";
      first.style.removeProperty("left");
      first.style.left = "31px";
    },
    5,
  ],
  "among rules that come and go": [
    () => {
      const sheet = first.parentStyleSheet;
      sheet.insertRule("em { color: red }", 0);
      second.style.left = "140px";
      sheet.insertRule("em { color: blue }", 0);
      third.style.left = "240px";
      sheet.deleteRule(1);
    },
    5,
  ],
  "a rule that is taken out": [
    () => {
      const { parentStyleSheet: sheet, style } = first;
      style.left = "50px";
      sheet.deleteRule([...sheet.cssRules].indexOf(first));
    },
    1,
  ],
  "a sheet that was off, switched on": [() => (extra.disabled = false), 1],
  "and off again, by its sheet": [() => (extra.sheet.disabled = true), 1],
  "the medium of a sheet that is off": [() => (extra.media = "screen"), 0],
  "other text in it, which is on": [() => (extra.textContent = "div { opacity: 0.4 }"), 1],
  "the sheet of a link switched off": [() => (linked.sheet.disabled = true), 1],
  "another sheet for it, which is on": [
    () => (linked.href = "data:text/css,div { color: teal }"),
    2,
  ],
  "a sheet added to the document's": [
    () => document.adoptedStyleSheets.push(adopted("div { opacity: 0.5 }")),
    1,
  ],
  "a rule of that sheet": [
    () => (document.adoptedStyleSheets[0].cssRules[0].style.opacity = "0.25"),
    1,
  ],
  "a sheet of the document's switched off": [
    () => (document.adoptedStyleSheets[0].disabled = true),
    1,
  ],
  "a rule of it, and it switched on": [
    () => {
      document.adoptedStyleSheets[0].cssRules[0].style.opacity = "0.3";
      document.adoptedStyleSheets[0].disabled = false;
    },
    2,
  ],
  "a sheet added to a shadow root's": [
    () => host.shadowRoot.adoptedStyleSheets.push(adopted("i { opacity: 0.5 }")),
    1,
  ],
  "a sheet set, and one more added": [
    () => {
      host.shadowRoot.adoptedStyleSheets = [adopted("i { opacity: 0.6 }")];
      host.shadowRoot.adoptedStyleSheets.push(adopted("i { color: red }"));
    },
    2,
  ],
  "one theme in place of the other": [
    () => {
      light.disabled = dark.disabled = true;
      dark.disabled = false;
    },
    3,
  ],
  "and the first again": [
    () => {
      light.disabled = dark.disabled = true;
      light.disabled = false;
    },
    3,
  ],
  "a sheet that is no alternate any more": [() => (late.rel = "stylesheet"), 2],
  "a sheet taken away again": [() => host.shadowRoot.adoptedStyleSheets.pop(), 1],
  "nothing, for all that was read": [
    () => {
      for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets])
        for (const rule of sheet.cssRules) void (rule.style ?? rule.media);
    },
    0,
  ],
};

/** What each element of the page, its frame and its shadow root looks like. */
const looksOf = () => {
  const { document: page } = window.replayer?.iframe.contentWindow ?? window;
  const looks = (root) =>
    [...root.querySelectorAll("div, i")].map((element) => {
      const { left, top, color, opacity, zIndex } = getComputedStyle(element);
      return [element.className, left, top, color, opacity, zIndex].join(" ");
    });
  return {
    page: looks(page),
    frame: looks(page.querySelector("iframe").contentDocument),
    shadow: looks(page.querySelector("#host").shadowRoot),
  };
};

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(collectChunks);
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(`data:text/html,${encodeURIComponent(PAGE)}`, { waitUntil: "load" });
  const { mirror, follow } = await openReplay(browser, page);
  assert.deepEqual(await mirror.evaluate(looksOf), await page.evaluate(looksOf), "at first");
  for (const [change, [make, count]] of Object.entries(CHANGES)) {
    const before = await page.evaluate(looksOf);
    await page.evaluate(`void (${make})()`);
    const events = await follow();
    const after = await page.evaluate(looksOf);
    if (change !== "one more medium")
      assert.equal(JSON.stringify(before) !== JSON.stringify(after), count > 0, `sees ${change}`);
    assert.deepEqual(await mirror.evaluate(looksOf), after, change);
    assert.equal(events.length, count, `${change}: ${JSON.stringify(events.map((e) => e.data))}`);
  }
  console.log(
    "Sheets acceptance: the replay follows each change of a rule or of the adopted sheets.",
  );
} finally {
  await browser.close();
}
