// The page under its picture while nobody does anything: what changes there waits here and is applied together
// (mirror-parts.ts), which nobody is to notice. For each thing that somebody does, a change of the page is held
// back first; then it has to be there by the time that what they do is taken for something. The worst that could
// come of it is a press that is taken for one on what was there before: the button that sends stands where another
// one stood. What the page changes beside a field, which is seen through the picture, does not wait at all.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devices } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(360_000);
const RTT_MS = 40;
/** Nothing waits before somebody has been still for so long. */
const STILL_MS = 2_100;
/** A row of the page: what comes above the buttons moves each to the place of the next one. */
const ROW_PX = 48;
/** A conversation: a card with a field, a button over that and a note under it, and a menu for the field. */
const CARD = `<!doctype html><html data-page="card"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>card</title><style>
*{box-sizing:border-box}body{margin:0;height:100vh;font:16px/24px sans-serif;overflow:hidden}button{display:block;width:100%;height:36px}
#card{position:fixed;left:8px;right:8px;bottom:12px;border:1px solid #777;background:#fafafa}
#edit{display:block;width:100%;height:60px;border:0}#note{height:24px}#thread{height:400px}
#menu{position:fixed;left:40px;width:120px;bottom:20px;height:70px;display:none}#item{height:100%}</style>
<div id="thread">text</div><div id="card"><button id="up">up</button>
<div><textarea id="edit">field</textarea></div><button id="note">note</button></div>
<div id="menu"><button id="item">item</button></div><script>
const got = [];
addEventListener("mousedown", ({ target }) => got.push(target.closest("[id]").id), true);
/** By itself: the note gets a line more, or the menu opens over a part of the field. */
window.change = (what, on) => {
  if (what === "note") note.style.height = on ? "46px" : "";
  else menu.style.display = on ? "block" : "";
};
</script></html>`;
const site = createServer(({ url }, response) =>
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
    url === "/card"
      ? CARD
      : `<!doctype html><html data-page="${url === "/b" ? "b" : "a"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>rest</title><style>
body{margin:0;font:16px/24px sans-serif}button,select{display:block;width:200px;height:${ROW_PX}px}
#field{border:1px solid #777;height:${ROW_PX}px;margin:8px}#thread{height:3000px}</style>
<div><div id="over"></div></div><div><div id="field" contenteditable="true"><p><br></p></div></div>
<div><div id="above"></div><button id="other">other</button>
<button id="send" aria-label="Send message">send</button><select id="list"><option>one<option>two</select>
<div id="marks"></div></div><div id="thread">text</div><script>
const got = [];
for (const button of document.querySelectorAll("button")) button.onclick = () => got.push(button.id);
/** One more word below the buttons, and a row more in the box that is named. */
window.change = (word, box) => {
  document.getElementById("marks").append(word);
  if (box) document.getElementById(box).append(Object.assign(document.createElement("div"), { style: "height:${ROW_PX}px" }));
};
window.many = (count) => document.getElementById("marks").append(...Array.from({ length: count }, () => document.createElement("i")));
</script></html>`,
  ),
);
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("picture-rest"),
  password: "picture-rest-only",
  env: { MIRROR_START_URL: `${origin}/a` },
});
await gateway.ready(60_000);
const { defaultBrowserType: _, ...phone } = devices["Pixel 7"]!;

async function work(device: "phone" | "computer"): Promise<void> {
  const viewer = await openViewer({
    gateway,
    owner: `picture-rest-${device}`,
    link: { rttMs: RTT_MS, jitterMs: 0, stallRate: 0, lossRate: 0 },
    context: device === "phone" ? phone : { viewport: { width: 900, height: 700 } },
    picture: true,
  });
  const { page, mirror } = viewer;
  const [tab] = (await viewer.tabs()) as [string];
  const remote = (expression: string) => viewer.remote(tab, expression);

  /** What the copy under the picture has below its buttons, now. */
  const marks = () => mirror.locator("#marks").first().textContent();
  const field = () => mirror.locator("#field").innerText();
  let said = "";
  /** The page changes, and that is held back here; and what comes after the box that is named moves down. */
  const change = async (word: string, box = "") => {
    await delay(STILL_MS);
    await remote(`change("${word}", "${box}")`);
    await delay(RTT_MS + 250);
    assert.equal(await marks(), said, `"${word}" is not held back`);
    said += word;
  };
  const isThere = async (what: string) => {
    assert.equal(await marks(), said, `${what}: the page's change is not there`);
    console.log(`ok   ${device}, ${what}`);
  };
  const canvas = page.locator("canvas.px-canvas").first();
  const cdp = await page.context().newCDPSession(page);
  /** In the picture, where the page has it. */
  const press = async (selector: string) => {
    const box = (await canvas.boundingBox())!;
    const [x, y] = (await remote(
      `(({ x, y, height }) => [x + 100, y + height / 2].map((at) => (at * ${box.width}) / innerWidth))(document.querySelector("${selector}").getBoundingClientRect())`,
    )) as [number, number];
    const at = [box.x + x, box.y + y] as const;
    await (device === "phone" ? page.touchscreen.tap(...at) : page.mouse.click(...at));
  };
  /** A phone's keyboard names no keys. */
  const type = (text: string) =>
    device === "phone" ? page.keyboard.insertText(text) : page.keyboard.type(text);
  /** The picture has a hole over the field. */
  const isOpen = () =>
    page.locator(".px-glass").evaluate((glass: HTMLElement) => glass.style.clipPath !== "");
  const decided = () =>
    page.evaluate(() => {
      const { hybrid } = (window as any).__mirrorInputLab;
      return hybrid.lab.changes.splice(0).filter((it: string) => /^(send|control) /.test(it));
    }) as Promise<string[]>;

  /**
   * What the page changes by itself beside a field: the card that the field is on moves up as its note gets
   * higher, or a menu opens over a part of it. A moment later one presses what one sees there.
   */
  const beside = async () => {
    await viewer.send({ t: "nav", tab, action: "newtab", url: `${origin}/card` });
    await viewer.shows("card");
    const [card] = (await viewer.tabs()).slice(-1) as [string];
    const there = (expression: string) => viewer.remote(card, expression);
    const boxOf = "(({ x, y, width, height }) => [x, y, width, height])";
    for (const [what, seen, on] of [
      ["note", "#note", "note"],
      ["menu", "#item", "item"],
    ] as const)
      for (const waitMs of [300, 600, 900]) {
        await there(`change("${what}", false); got.length = 0; document.activeElement.blur(); 0`);
        await delay(STILL_MS + 300);
        assert(await isOpen(), "the field is not seen through the picture");
        await there(`change("${what}", true); 0`);
        await delay(waitMs);
        const box = (await canvas.boundingBox())!;
        // Near its upper end: that is where something else was before.
        const [x, y, width] = (await there(
          `${boxOf}(document.querySelector("${seen}").getBoundingClientRect()).map((at) => (at * ${box.width}) / innerWidth)`,
        )) as [number, number, number];
        const at = [box.x + x + width / 2, box.y + y + 6] as const;
        // The copy, where that is seen; what the picture shows is the page's.
        const seenThere = await page.evaluate(([x, y]) => {
          const hit = document.elementFromPoint(x, y) as HTMLIFrameElement;
          const { left, top } = hit.getBoundingClientRect();
          const inside = hit.contentDocument?.elementFromPoint(x - left, y - top);
          return inside ? inside.closest("[id]")?.id : "picture";
        }, at);
        await (device === "phone" ? page.touchscreen.tap(...at) : page.mouse.click(...at));
        await delay(RTT_MS + 250);
        const when = `${device}, ${what}, ${waitMs} ms after the change`;
        assert(["picture", on].includes(seenThere!), `${when}: one sees "${seenThere}" at "${on}"`);
        assert.deepEqual(await there("got"), [on], `${when}: a press on "${on}"`);
      }
    console.log(`ok   ${device}, a press beside the field, after a change there`);
    if (device === "phone") {
      await there(`change("menu", false); edit.value = "line\\n".repeat(40); 0`);
      await delay(RTT_MS + 500);
      const { x, y } = (await mirror.locator("#edit").boundingBox())!;
      const middle = { x: x + 150, y: y + 30 };
      /** Fingers that begin and end so far from the middle of the field, across and down. */
      const draw = async (
        ...fingers: [across: number, down: number, to: number, end: number][]
      ) => {
        const at = (share: number) =>
          fingers.map(([across, down, to, end], id) => ({
            ...{ id, x: middle.x + across + (to - across) * share },
            y: middle.y + down + (end - down) * share,
          }));
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
        for (let step = 1; step <= 10; step++) {
          await cdp.send("Input.dispatchTouchEvent", {
            ...{ type: "touchMove", touchPoints: at(step / 10) },
          });
          await delay(16);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await delay(500);
      };
      await draw([0, 25, 0, -100]);
      const scrolled = () => mirror.locator("#edit").evaluate((edit) => edit.scrollTop);
      assert((await scrolled()) > 40, `the text in the field went ${await scrolled()} px up`);
      await draw([-30, 0, -110, 0], [30, 0, 110, 0]);
      assert.equal(await page.evaluate(() => visualViewport!.scale), 1, "the workbench is zoomed");
      console.log(`ok   ${device}, fingers in the field`);
    }
    await page.locator(".tab-activate").first().click();
    await viewer.shows("a");
  };

  try {
    await viewer.shows("a");
    await canvas.waitFor();
    await delay(1_500);

    await change("a");
    await waitFor("the change", async () => (await marks()) === said || undefined, {
      timeoutMs: 1_500,
      pollMs: 20,
    });
    await isThere("by itself, a while later");

    await remote("many(500)");
    await delay(RTT_MS + 250);
    assert.equal(await mirror.locator("#marks i").count(), 500, "many changes wait");
    console.log(`ok   ${device}, a change of many nodes, at once`);

    await press("#field p");
    await delay(300);
    await type("hello");
    await change("b");
    await type("x");
    await isThere("a letter");
    await waitFor("the text", async () => (await field()).trim() === "hellox" || undefined, {
      timeoutMs: 2_000,
      pollMs: 20,
    });

    // What this browser finds or copies in the page begins with a key, and with this one alone.
    await change("s");
    await page.keyboard.down("Control");
    await isThere("the key of a shortcut");
    await page.keyboard.up("Control");

    // The field is seen through the picture: what the page does in it is seen at once, and nothing out of its turn.
    await change("p");
    await remote(`document.querySelector("#field p").textContent = "hello page"`);
    await delay(RTT_MS + 250);
    assert.equal((await field()).trim(), "hello page");
    await isThere("the page writes in the field");
    // Its copy is asked for, as nobody typed that, and all that waits is there with it.
    await delay(1_000);

    // The other button is now where the copy that waits has the one that sends.
    await decided();
    await change("c", "above");
    await press("#other");
    await isThere("a press");
    await delay(300);
    assert.deepEqual(await remote("got"), ["other"]);
    assert.deepEqual(
      (await decided()).filter((it) => it.startsWith("send")),
      [],
      "a press beside the button that sends is taken for one on it",
    );
    assert.equal((await field()).trim(), "hello page");
    // Into the field again, which that press has left.
    await press("#field p");
    await delay(300);
    await type("y");
    await delay(1_000);
    await decided();
    await change("d", "above");
    await press("#send");
    assert.equal((await decided()).filter((it) => it.startsWith("send")).length, 1);
    await isThere("a press on the button that sends");
    await delay(300);
    assert.deepEqual(await remote("got"), ["other", "send"]);

    // The list that the page's browser draws over all else is where the copy that waits has nothing to press.
    await delay(1_000);
    assert(await isOpen(), "the field is not seen through the picture");
    await change("l", "above");
    await press("#list");
    await isThere("a press on a list");
    assert(!(await isOpen()), "the field lies over the list");
    await remote("document.activeElement.blur()");

    // The field itself moves: that is here as soon as the page says where it is.
    await delay(STILL_MS);
    await remote(`change("n", "over")`);
    said += "n";
    await delay(RTT_MS + 300);
    await isThere("the field moves, by itself");
    // And what is typed after a press on it goes there, however soon that comes.
    const had = String(await remote(`document.querySelector("#field").innerText.trim()`));
    await delay(STILL_MS);
    await remote(`change("m", "over")`);
    said += "m";
    await delay(RTT_MS + 50);
    await press("#field p");
    await isThere("a press on the field, which has moved");
    await delay(300);
    await type("z");
    await waitFor(
      "the letter",
      async () =>
        ((await remote(`document.querySelector("#field").innerText.trim()`)) as string).length ===
          had.length + 1 || undefined,
      { timeoutMs: 2_000, pollMs: 20 },
    );
    await delay(RTT_MS + 250);
    assert.equal(
      (await field()).trim(),
      await remote(`document.querySelector("#field").innerText.trim()`),
    );

    await change("e");
    const box = (await canvas.boundingBox())!;
    const [x, y] = [box.x + 300, box.y + 500];
    if (device === "phone") {
      const touch = (kind: "Start" | "Move", at: number) =>
        cdp.send("Input.dispatchTouchEvent", { type: `touch${kind}`, touchPoints: [{ x, y: at }] });
      await touch("Start", y);
      for (let step = 1; step <= 6; step++) await touch("Move", y - 20 * step);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, 120);
    }
    // The picture first, and then the page under it, before that is looked at.
    await delay(100);
    await isThere("a scroll");

    // A picture that a finger throws glides for a while.
    await delay(2_000);
    await change("f");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await isThere("the page goes out of sight");
    await page.evaluate(() => {
      delete (document as { hidden?: boolean }).hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await change("g");
    await viewer.send({ t: "nav", tab, action: "newtab", url: `${origin}/b` });
    await viewer.shows("b");
    await delay(1_000);
    await page.locator(".tab-activate").first().click();
    await viewer.shows("a");
    await isThere("another tab, and back");

    await beside();

    await change("h");
    await page.locator('[data-view-mode="dom"]').first().dispatchEvent("click");
    await canvas.waitFor({ state: "detached" });
    await isThere("back to page mode");
    assert.equal(await remote("document.getElementById('marks').textContent"), said);
  } finally {
    await viewer.close();
  }
}

try {
  for (const device of ["phone", "computer"] as const) await work(device);
} finally {
  clearTimeout(timer);
  await gateway.stop();
  site.close();
}
process.exit(0);
