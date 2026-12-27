/**
 * Live acceptance for the zoom of a single tab: a real page, the real extension, and a reader who is
 * somewhere in a long text when a picture of it begins and ends.
 *
 * Run from the repository root:
 *   pnpm -F @mirror/gateway exec tsx src/browser/browser-zoom.accept.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { callInBridgeWorld } from "./bridge";
import { createBrowserZoom } from "./browser-zoom";
import { installExtension } from "./extension";
import { launchBrowser } from "./launch";
import { ScratchDirectory } from "./scratch-directory.test-util";

const [WIDTH, HEIGHT, ZOOM] = [390, 755, 1.75];
const PARAGRAPHS = 120;
/** Its lines break elsewhere at every width, as those of a conversation. */
const CONVERSATION = `<!doctype html><body style="margin:0">
  <div id="scroller" style="position:absolute;inset:0;overflow-y:auto;scroll-behavior:smooth;overflow-anchor:none">
    ${Array.from({ length: PARAGRAPHS }, (_, n) => `<p>${n} ${"some words of an answer ".repeat(4 + (n % 9))}</p>`).join("")}
  </div>`;

async function until(what: string, answer: () => Promise<unknown>): Promise<void> {
  for (const end = Date.now() + 20_000; !(await answer().catch(() => false));) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function main(): Promise<void> {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(CONVERSATION);
  }).listen(0, "127.0.0.1");
  const profile = await ScratchDirectory.make("mirror-browser-zoom");
  const browser = await launchBrowser({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    headful: false,
    enableExtensions: true,
    userDataDir: join(profile.path, "profile"),
  });
  try {
    const page = await new Promise<{ targetId: string; sessionId: string }>((attached) =>
      browser.onAttached((target) => target.type === "page" && attached(target)),
    );
    const { attach } = await installExtension(browser, join(profile.path, "extension"));
    await until("the extension", attach);
    const { jsVersion } = (await browser.sendBrowser!("Browser.getVersion")) as {
      jsVersion: string;
    };
    const zoom = createBrowserZoom({
      v8: jsVersion,
      attach,
      send: browser.send,
      inPage: (session, source, options) => callInBridgeWorld(browser, session, source, options),
    });
    const evaluate = async <T>(expression: string): Promise<T> =>
      (
        (await browser.send(page.sessionId, "Runtime.evaluate", {
          expression,
          returnByValue: true,
        })) as { result: { value: T } }
      ).result.value;
    const size = (scale: number) =>
      browser.send(page.sessionId, "Emulation.setDeviceMetricsOverride", {
        width: Math.round(WIDTH * scale),
        height: Math.round(HEIGHT * scale),
        deviceScaleFactor: 1,
        mobile: false,
      });
    /** As a picture begins and ends: the page is wide for a moment, and its place is lost. */
    const change = async (level: number) => {
      await zoom.notePlace(page);
      await size(ZOOM);
      await zoom.set(page, level);
      await size(level);
      await zoom.drawn(page, 2, level);
      await zoom.takePlace(page);
      assert.equal(await evaluate("innerWidth"), WIDTH);
    };
    await size(1);
    const { port } = server.address() as AddressInfo;
    await browser.send(page.sessionId, "Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await until("the conversation", () =>
      evaluate("document.readyState === 'complete' && scroller"),
    );
    const at = (top: string) =>
      evaluate(`scroller.scrollTo({ top: ${top}, behavior: "instant" }); undefined`);
    const read = () =>
      evaluate<string>(`(() => {
        const text = document.elementFromPoint(${WIDTH / 2}, ${HEIGHT * 0.4}).closest("p");
        return parseInt(text.textContent) + " at " + Math.round(text.getBoundingClientRect().top);
      })()`);
    const left = () =>
      evaluate<number>("scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop");

    for (const place of ["0", "2000", "scroller.scrollHeight * 0.7"]) {
      await at(place);
      const before = await read();
      await change(ZOOM);
      assert.equal(await read(), before, `entered from ${place}`);
      await change(1);
      assert.equal(await read(), before, `left again at ${place}`);
    }
    await at("scroller.scrollHeight");
    for (const level of [ZOOM, 1]) {
      await change(level);
      assert(Math.abs(await left()) < 2, `the end at ${level}`);
    }

    // A wheel takes the page as far as it says, whichever pixels this browser counts it in.
    for (const level of [ZOOM, 1]) {
      await change(level);
      await at("3000");
      await browser.send(page.sessionId, "Input.dispatchMouseEvent", {
        ...{ type: "mouseWheel", x: 100, y: 100 },
        ...{ deltaX: 0, deltaY: 200 * zoom.wheelScale(level) },
      });
      await until("the wheel", async () => (await evaluate("scroller.scrollTop")) !== 3000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const gone = (await evaluate<number>("scroller.scrollTop")) - 3000;
      assert(Math.abs(gone - 200) < 2, `a wheel of 200 went ${gone} at ${level}`);
    }

    // The innermost element is gone by then, as from a list that keeps only what is near.
    await at("3000");
    await zoom.notePlace(page);
    await evaluate(`(() => {
      const text = document.elementFromPoint(${WIDTH / 2}, ${HEIGHT * 0.4}).closest("p");
      text.replaceWith(text.cloneNode(true));
    })()`);
    await zoom.takePlace(page);
    assert.equal(await evaluate("scroller.scrollTop"), 3000);
    console.log(
      "Browser zoom: one tab alone, its reader stays, and a wheel goes as far as it says.",
    );
  } finally {
    await browser.close();
    server.close();
    await profile.remove();
  }
}

await main();
process.exit(0);
