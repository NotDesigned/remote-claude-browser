// A composer that is one row (a button, the text, send) and a wide one of its own once it has two lines,
// as a chat's on a phone. The page changes its layout by itself, by a class or by putting the editor in
// another place, and one types on meanwhile. Looked at in every frame: the composer is never gone from
// the copy, it has the page's layout a round trip after the page, and no letter is lost.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devices } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(240_000);
const RTT_MS = 130;
/** What a slow machine may need on top of the round trip. */
const LATE_MS = RTT_MS + 400;

const page = (how: string) => `<!doctype html><html data-page="${how}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${how}</title>
<style>
  body { margin: 0; font: 16px/24px sans-serif }
  #card { position: fixed; bottom: 0; left: 0; right: 0; display: flex; align-items: end; gap: 8px; padding: 8px }
  #box { flex: 1; min-width: 0 }
  button { width: 36px; height: 36px }
  .ProseMirror { padding: 6px; white-space: pre-wrap; word-break: break-word }
  .ProseMirror p { margin: 0 }
  #card.wide { flex-wrap: wrap }
  #card.wide #box { flex: 1 0 100%; order: -1 }
  #card.wide #plus { display: none }
</style>
<div id="card"><button id="plus">+</button><div id="box"></div><button id="send" aria-label="Send message">S</button></div>
<script src="/editor.js"></script>
<script>
const view = PMComposer.mount(box, { onSend() {} });
const text = () => view.state.doc.textBetween(0, view.state.doc.content.size, "\\n");
const empty = () => view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
// Enter breaks the line, as Shift+Enter does.
view.setProps({ handleKeyDown(_, event) {
  if (event.key !== "Enter" || event.shiftKey) return false;
  view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, keyCode: 13, bubbles: true, cancelable: true }));
  return true;
} });
const layouts = [];
new MutationObserver(() => {
  const wide = view.state.doc.childCount > 1;
  if (wide === card.classList.contains("wide")) return;
  card.classList.toggle("wide", wide);
  if ("${how}" === "place") {
    if (wide) card.prepend(box);
    else card.insertBefore(box, send);
    view.focus();
  }
  layouts.push([Date.now(), card.className]);
}).observe(view.dom, { childList: true });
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

/** The composer of the copy, each time it became something else. */
const WATCH = `(() => {
  const seen = (window.seen = []);
  let was;
  const look = () => {
    const copy = document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe")?.contentDocument;
    const card = copy?.querySelector("#card");
    const now = card && JSON.stringify([card.className, card.querySelector("#composer") !== null]);
    if (now && now !== was) seen.push([Date.now(), ...JSON.parse(now)]);
    was = now ?? was;
    requestAnimationFrame(look);
  };
  look();
})()`;
type Look = [at: number, layout: string, isThere: boolean];

async function run(device: "phone" | "computer", how: "class" | "place"): Promise<string[]> {
  const phone = device === "phone";
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"]!;
  const viewer = await openViewer({
    gateway,
    owner: `${device}-${how}`,
    link: { rttMs: RTT_MS, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 },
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
    await viewer.page.evaluate(WATCH);
    // The second message is the first of which is known here that Enter breaks its line.
    for (const [pause, ...words] of [
      [600, "hello", "next", "third"],
      [0, "hello", "next", "third"],
      [110, "hello", "天气", "third"],
      [0, "你好", "天气", "很好"],
      [600, "hello", "next", "third"],
    ] as [number, ...string[]][]) {
      await (phone ? field.tap() : field.click());
      await delay(RTT_MS * 2);
      await viewer.page.evaluate("void (window.seen.length = 0)");
      await remote("void (layouts.length = 0)");
      await type(words[0]!);
      await delay(pause);
      await keyboard.press("Enter");
      await delay(pause);
      await type(words[1]!);
      await keyboard.press("Enter");
      await type(words[2]!);
      const want = words.join("\n");
      const both = async () => {
        const here = await field.innerText({ timeout: 1_000 }).catch(() => "no composer");
        return [String(await remote("text()")), here.replace(/\n+/g, "\n")];
      };
      const same = async () => (await both()).every((text) => text === want);
      await waitFor("the text", async () => (await same()) || undefined, {
        timeoutMs: 5_000,
        pollMs: 50,
      }).catch(async () => problems.push(`the text is ${JSON.stringify(await both())}`));
      await delay(LATE_MS);
      const seen = (await viewer.page.evaluate("window.seen")) as Look[];
      if (seen.some(([, , isThere]) => !isThere)) problems.push("the composer was gone here");
      for (const [at, layout] of (await remote("layouts")) as [number, string][]) {
        const shown = seen.find((look) => look[0] >= at && look[1] === layout)?.[0];
        if (shown === undefined || shown - at > LATE_MS)
          problems.push(
            `"${layout}" came here ${shown === undefined ? "never" : `${shown - at} ms late`}`,
          );
      }
      await remote("empty()");
      await delay(RTT_MS * 2 + 1_000);
    }
  } finally {
    await viewer.close();
  }
  return problems.map((problem) => `${device}, by ${how}: ${problem}`);
}

try {
  const runs = [run("phone", "place"), run("phone", "class"), run("computer", "place")];
  assert.deepEqual((await Promise.all(runs)).flat(), []);
  console.log("ok  a composer that changes its layout stays, keeps up, and loses no letter");
} finally {
  clearTimeout(timer);
  await gateway.stop();
  site.close();
}
process.exit(0);
