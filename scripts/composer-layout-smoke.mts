// A composer that is one row (a button, the text, send) and gets a wide layout with its second line, as a
// chat's on a phone: the page measures its text, and changes the layout by itself while one types on.
//   class  by a class, at once
//   eased  by a class in its next frame, and the text gets its place bit by bit (a transition)
//   place  by putting the editor in another place
//   sends  as Enter sends, for as long as that takes, and not with a second line
// It is looked at in every frame, here and on the page (lib/typing-watch.mts). The composer is never gone,
// the page's layout comes with the line break that it is for, and no letter is lost or in another place.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devices } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { watchTyping } from "./lib/typing-watch.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(240_000);
const RTT_MS = 130;
const LINK = { rttMs: RTT_MS, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 };

/** Whether the composer has been away from the copy since. */
const GONE = `(() => {
  window.isGone = false;
  const look = () => {
    const copy = document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe")?.contentDocument;
    if (copy?.querySelector("#card") && !copy.querySelector("#composer")) window.isGone = true;
    requestAnimationFrame(look);
  };
  look();
})()`;

const page = (how: string) => `<!doctype html><html data-page="${how}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${how}</title>
<style>
  body { margin: 0; font: 16px/24px sans-serif }
  #thread { height: 300px }
  #card { position: fixed; bottom: 8px; left: 8px; right: 8px; padding: 8px; border: 1px solid; border-radius: 16px }
  #row, #wide { position: relative }
  /* The text is read in a scroll box, over a copy of it that tells how wide it would be. */
  #scroller { overflow-y: auto; max-height: 240px; padding: 6px 48px }
  #measure { position: absolute; top: 0; left: 0; visibility: hidden; white-space: pre; pointer-events: none }
  #plus, #tools { position: absolute; bottom: 8px }
  #plus { left: 8px }
  #tools { right: 8px }
  button { width: 36px; height: 36px }
  .ProseMirror { white-space: pre-wrap; word-break: break-word; outline: none }
  .ProseMirror p { margin: 0 }
  .wide #scroller { padding: 6px 4px 46px }
  .eased #scroller { transition: padding 100ms }
</style>
<div id="thread">Something to read</div><input id="other" aria-label="Search">
<div id="card" class="${how === "eased" ? how : ""}">
  <div id="wide"></div>
  <div id="row"><div id="scroller"><div id="box"></div></div><span id="measure"></span></div>
  <button id="plus" aria-label="Add files">+</button>
  <div id="tools"><button id="send" aria-label="Send message">S</button></div>
</div>
<script src="/editor.js"></script>
<script>
const view = PMComposer.mount(box, { onSend() {} });
const text = () => view.state.doc.textBetween(0, view.state.doc.content.size, "\\n");
const empty = () => view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
view.setProps({
  // Enter breaks the line, as Shift+Enter does.
  handleKeyDown(_, event) {
    if (event.key !== "Enter" || event.shiftKey) return false;
    if ("${how}" === "sends") {
      card.classList.add("wide");
      setTimeout(() => {
        sentMessages.push(text());
        empty();
        card.classList.remove("wide");
      }, 700);
      return true;
    }
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, keyCode: 13, bubbles: true, cancelable: true }));
    return true;
  },
  // A dash and a space begin a list, whose text is without them.
  handleTextInput(_, from, to, typed) {
    const { $from } = view.state.selection;
    if (typed !== " " || $from.parent.textContent !== "-") return false;
    view.dispatch(view.state.tr.delete($from.start(), from));
    return true;
  },
});
const sentMessages = (window.sentMessages = []);
let layouts = 0;
const fit = () => {
  if ("${how}" === "sends") return;
  measure.textContent = text();
  const isWide = view.state.doc.childCount > 1 || measure.offsetWidth > row.clientWidth - 96;
  if (isWide === card.classList.contains("wide")) return;
  card.classList.toggle("wide", isWide);
  if ("${how}" === "place") {
    (isWide ? wide : row).prepend(scroller);
    view.focus();
    // Then it is busy for a while, and its answer to the key comes after that.
    setTimeout(() => {
      for (const from = Date.now(); Date.now() < from + 100;);
    });
  }
  layouts++;
};
new MutationObserver(() => ("${how}" === "eased" ? requestAnimationFrame(fit) : fit()))
  .observe(view.dom, { childList: true, characterData: true, subtree: true });
</script></html>`;

const editor = await readFile(new URL("fixtures/prosemirror-composer.js", import.meta.url), "utf8");
const site = createServer(({ url }, response) => {
  const isScript = url === "/editor.js";
  response
    .writeHead(200, { "content-type": isScript ? "text/javascript" : "text/html" })
    .end(isScript ? editor : page(url!.slice(1) || "start"));
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("composer-layout"),
  password: "composer-layout-only",
  env: { MIRROR_START_URL: `${address}/start` },
});
await gateway.ready(60_000);

type Round = [before: number, after: number, ...words: string[]];
const LONG = "a line so long that it goes round the end of its row";
/** The pauses around the first Enter, and three lines. */
const ROUNDS: Round[] = [
  // What Enter does here is not known yet.
  [600, 900, "hello", "next", "third"],
  [600, 900, "hello", "next", "third"],
  [0, 0, "hello", "next", "third"],
  [110, 110, "hello", "天气", "third"],
  [0, 0, "你好", "天气", "很好"],
  // Known from a break by then, too.
  [600, 900, LONG, "next", "third"],
  [600, 900, "hello", "next", "third"],
];
/** The page has made another text of its first line as Enter comes, the first one there. */
const LIST: Round = [0, 2_500, "- hello", "next", "third"];

/** Pressed while the first break of a draft is on its way, and long before that. */
const PRESSED = ["#plus", "#other", "#thread"].flatMap((selector) =>
  [30, 100].map((after) => [selector, after] as const),
);

async function run(
  device: "phone" | "computer",
  how: "class" | "eased" | "place" | "sends",
  rounds = ROUNDS,
  pressed: typeof PRESSED = [],
): Promise<string[]> {
  const phone = device === "phone";
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"]!;
  const viewer = await openViewer({
    gateway,
    owner: `${device}-${how}`,
    link: LINK,
    context: phone ? pixel : { viewport: { width: 420, height: 800 } },
  });
  const problems: string[] = [];
  try {
    await viewer.shows("start");
    const [tab] = await viewer.tabs();
    const remote = (expression: string) => viewer.remote(tab!, expression);
    await remote(`void (location.href = "${address}/${how}")`);
    await viewer.shows(how);
    const field = viewer.mirror.locator("#composer");
    const { keyboard } = viewer.page;
    const cdp = await viewer.page.context().newCDPSession(viewer.page);
    const type = async (text: string) => {
      // An IME composes its words, which the page's answer comes in the middle of.
      if (/^\p{Script=Han}/u.test(text)) {
        for (let count = 1; count <= 5; count++) {
          const letters = "tianq".slice(0, count);
          const caret = { selectionStart: count, selectionEnd: count };
          await cdp.send("Input.imeSetComposition", { text: letters, ...caret });
          await delay(45);
        }
        await cdp.send("Input.insertText", { text });
        return;
      }
      // A phone's keyboard names no keys.
      for (const letter of text) {
        await (phone ? keyboard.insertText(letter) : keyboard.type(letter));
        await delay(45);
      }
    };
    const watch = await watchTyping(
      viewer.page,
      { evaluate: remote },
      { link: LINK, card: "#card" },
    );
    for (const [before, after, ...words] of rounds) {
      const label = `${device}, ${how}, ${JSON.stringify(words)} after ${after} ms`;
      await (phone ? field.tap() : field.click());
      await delay(RTT_MS * 2);
      const lines = async () => {
        await watch.restart();
        await viewer.page.evaluate(GONE);
        await remote("void (layouts = 0)");
        await type(words[0]!);
        await delay(before);
        await keyboard.press("Enter");
        await delay(after);
        await type(words[1]!);
        await keyboard.press("Enter");
        await type(words[2]!);
      };
      const why = "what the page made of a list shows with its copy";
      if (words[0]!.startsWith("- ")) await watch.allow({ why, isBehind: true }, lines);
      else await lines();
      const want = words.join("\n").replace("- ", "");
      const both = async () => {
        const here = await field.innerText({ timeout: 1_000 }).catch(() => "no composer");
        return [String(await remote("text()")), here.replace(/\n+/g, "\n")];
      };
      const same = async () => (await both()).every((text) => text === want);
      await waitFor("the text", async () => (await same()) || undefined, {
        timeoutMs: 5_000,
        pollMs: 50,
      }).catch(async () => problems.push(`${label}: the text is ${JSON.stringify(await both())}`));
      await delay(RTT_MS + 1_000);
      problems.push(...(await watch.faults()).map((fault) => `${label}: ${fault}`));
      if (await viewer.page.evaluate("window.isGone"))
        problems.push(`${label}: the composer was gone here`);
      if ((await remote("layouts")) !== 1) problems.push(`${label}: the page kept its layout`);
      await remote("empty()");
      await delay(RTT_MS * 2 + 1_000);
    }
    if (how === "sends") {
      // The first Enter there, which is taken neither for a line break nor for a message gone.
      const label = `${device}, ${how}`;
      await field.tap();
      await delay(RTT_MS * 2);
      await watch.restart();
      await type("hello");
      await delay(600);
      await keyboard.press("Enter");
      await delay(RTT_MS + 2_000);
      problems.push(...(await watch.faults()).map((fault) => `${label}: ${fault}`));
      const left = [await remote("sentMessages.join() + text()"), (await field.innerText()).trim()];
      if (left.join() !== "hello,") problems.push(`${label}: left is ${JSON.stringify(left)}`);
    }
    for (const [selector, after] of pressed) {
      const label = `${device}, ${how}, ${selector} pressed ${after} ms after Enter`;
      const press = (what: string) => {
        const target = viewer.mirror.locator(what);
        return phone ? target.tap() : target.click();
      };
      await press("#composer");
      await delay(RTT_MS * 2);
      await watch.restart();
      await type("hello");
      await delay(600);
      await keyboard.press("Enter");
      await delay(after);
      await press(selector);
      await delay(RTT_MS + 1_000);
      problems.push(...(await watch.faults()).map((fault) => `${label}: ${fault}`));
      const texts = [await remote("text()"), await field.innerText()].map(String);
      if (texts.some((text) => text.replace(/\n+/g, "\n") !== "hello\n"))
        problems.push(`${label}: the text is ${JSON.stringify(texts)}`);
      await remote("empty()");
      await delay(RTT_MS * 2 + 1_000);
    }
  } finally {
    await viewer.close();
  }
  return problems;
}

try {
  const runs = [
    run("phone", "place"),
    run("phone", "eased", ROUNDS, PRESSED),
    run("computer", "class", [LIST, ...ROUNDS.slice(1)]),
    // With its last letters on their way still.
    run("computer", "place", [[0, 900, "hello", "next", "third"]]),
    run("phone", "sends", []),
  ];
  assert.deepEqual((await Promise.all(runs)).flat(), []);
  console.log("ok  a composer that changes its layout stays, keeps up, and loses no letter");
} finally {
  clearTimeout(timer);
  await gateway.stop();
  site.close();
}
process.exit(0);
