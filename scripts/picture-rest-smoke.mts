// The page under its picture while nobody does anything: what changes there waits here and is applied together
// (mirror-parts.ts), which nobody is to notice. For each thing that somebody does, a change of the page is held
// back first; then it has to be there by the time that what they do is taken for something. The worst that could
// come of it is a press that is taken for one on what was there before: the button that sends stands where another
// one stood.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devices } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(240_000);
const RTT_MS = 40;
/** A row of the page: what comes above the buttons moves each to the place of the next one. */
const ROW_PX = 48;
const site = createServer(({ url }, response) =>
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    .end(`<!doctype html><html data-page="${url === "/b" ? "b" : "a"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>rest</title><style>
body{margin:0;font:16px/24px sans-serif}button,select{display:block;width:200px;height:${ROW_PX}px}
#field{border:1px solid #777;height:${ROW_PX}px;margin:8px}#thread{height:3000px}</style>
<div id="over"></div><div id="field" contenteditable="true"><p><br></p></div><div id="above"></div>
<button id="other">other</button><button id="send" aria-label="Send message">send</button>
<select id="list"><option>one<option>two</select>
<div id="marks"></div><div id="thread">text</div><script>
const got = [];
for (const button of document.querySelectorAll("button")) button.onclick = () => got.push(button.id);
/** One more word below the buttons, and a row more in the box that is named. */
window.change = (word, box) => {
  document.getElementById("marks").append(word);
  if (box) document.getElementById(box).append(Object.assign(document.createElement("div"), { style: "height:${ROW_PX}px" }));
};
window.many = (count) => document.getElementById("marks").append(...Array.from({ length: count }, () => document.createElement("i")));
</script></html>`),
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
    await delay(500);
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
    await delay(1_000);
    await change("b");
    await type("x");
    await isThere("a letter");
    await waitFor("the text", async () => (await field()).trim() === "hellox" || undefined, {
      timeoutMs: 2_000,
      pollMs: 20,
    });

    // What this browser finds or copies in the page begins with a key, and with this one alone.
    await delay(1_000);
    await change("s");
    await page.keyboard.down("Control");
    await isThere("the key of a shortcut");
    await page.keyboard.up("Control");

    // The field is seen through the picture: what the page does in it is seen at once, and nothing out of its turn.
    await delay(1_000);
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

    // The field itself has moved: what is typed after a press on it goes there.
    await delay(2_000);
    const had = String(await remote(`document.querySelector("#field").innerText.trim()`));
    await change("m", "over");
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

    await delay(1_000);
    await change("e");
    const box = (await canvas.boundingBox())!;
    const [x, y] = [box.x + 300, box.y + 500];
    if (device === "phone") {
      const cdp = await page.context().newCDPSession(page);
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
    await delay(4_000);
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

    await delay(1_500);
    await change("g");
    await viewer.send({ t: "nav", tab, action: "newtab", url: `${origin}/b` });
    await viewer.shows("b");
    await delay(1_000);
    await page.locator(".tab-activate").first().click();
    await viewer.shows("a");
    await isThere("another tab, and back");

    await delay(1_500);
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
