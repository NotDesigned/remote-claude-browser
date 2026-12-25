/**
 * Live acceptance for how often a display is drawn: Chromium follows each change at once, also when
 * somebody comes back at that moment, the page hears nothing of it, and only the pace of its frames
 * is another.
 *
 * Run from the repository root (CHROME_PATH names the browser):
 *   pnpm -F @mirror/gateway exec tsx src/browser/display-rate.accept.ts
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { createDisplayRate, SEEN_HZ, UNSEEN_HZ } from "./display-rate";
import { launchBrowser } from "./launch";
import { ownDisplay } from "./own-display.test-util";
import { ScratchDirectory } from "./scratch-directory.test-util";

const LOWERED_AFTER_MS = 500;
/** A frame at the lowest rate is still on its way when the display changes, and one is drawn after. */
const FOLLOWED_MS = 500;

const PAGE = `data:text/html,<title>Rate</title><p>Text</p><script>
  let frames = [];
  const heard = [];
  requestAnimationFrame(function frame() { frames.push(performance.now()); requestAnimationFrame(frame); });
  const at = (target, ...types) => types.forEach((type) => target.addEventListener(type, () => heard.push(type)));
  at(window, "resize", "focus", "blur");
  at(document, "visibilitychange");
  at(screen, "change");
  const facts = () => [screen.width, screen.height, screen.availWidth, screen.availHeight,
    screen.isExtended, screenX, screenY, innerWidth, innerHeight, devicePixelRatio].join();
</script>`;

async function main(): Promise<void> {
  const profile = await ScratchDirectory.make("mirror-display-rate");
  const display = await ownDisplay();
  const browser = await launchBrowser({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    headful: true,
    args: [encodeURI(PAGE)],
    userDataDir: profile.path,
  });
  const rate = createDisplayRate(
    "test",
    { display: display.name },
    { loweredAfterMs: LOWERED_AFTER_MS },
  );
  try {
    const session = await new Promise<string>((resolve) =>
      browser.onAttached((target) => {
        if (target.type === "page") resolve(target.sessionId);
        void browser.send(target.sessionId, "Runtime.runIfWaitingForDebugger").catch(() => {});
      }),
    );
    const evaluate = async (expression: string) =>
      (
        (await browser.send(session, "Runtime.evaluate", {
          expression,
          returnByValue: true,
        })) as { result: { value: unknown } }
      ).result.value;
    /** Frames a second from now on, by the middle one of the gaps between them. */
    const pace = async () => {
      await evaluate("frames = [], 0");
      await delay(1_000);
      return (await evaluate(
        "(() => { const gaps = frames.slice(1).map((at, i) => at - frames[i]).sort((a, b) => a - b); return 1000 / gaps[gaps.length >> 1]; })()",
      )) as number;
    };
    const drawn = async (hz: number, when: string) => {
      await delay(FOLLOWED_MS);
      const found = await pace();
      console.log(`${when}: ${found.toFixed(0)} frames a second`);
      assert(Math.abs(found - hz) < hz * 0.25, `${when}: ${found} frames a second, not ${hz}`);
    };
    await delay(1_000);
    await drawn(SEEN_HZ, "a display that says nothing");
    const facts = await evaluate("heard.length = 0, facts()");
    for (let round = 0; round < 3; round++) {
      rate.setSeen(false);
      await delay(LOWERED_AFTER_MS);
      await drawn(UNSEEN_HZ, "while nobody looks");
      assert.equal(await evaluate("facts()"), facts);
      rate.setSeen(true);
      await drawn(SEEN_HZ, "somebody is back");
      rate.setSeen(false);
      await delay(LOWERED_AFTER_MS);
      rate.setSeen(true);
      await drawn(SEEN_HZ, "somebody is back as it is lowered");
    }
    assert.equal(await evaluate("facts()"), facts);
    assert.equal(await evaluate("heard.join()"), "", "the page heard of a change");
  } finally {
    rate.close();
    await browser.close();
    display.close();
    await profile.remove();
  }
}

await main();
console.log("display accept: OK");
