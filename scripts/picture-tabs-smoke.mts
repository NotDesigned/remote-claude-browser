// The picture and the tabs a page opens: a real gateway whose browser is read off its display, and the
// real viewer. A link pressed in the picture opens a tab that is in the picture too, and the tab it
// came from is as it was on every way back. Both used to share one window: the new tab's page mode
// shrank it under the picture that ran, which then showed the display around it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { ownDisplay } from "../packages/gateway/src/browser/own-display.test-util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { screenshot } from "./lib/artifacts.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(120_000);
const passed = (what: string) => console.log(`ok  ${what}`);

const FIRST = "#bfe3c0";
const SECOND = "#c0a0ff";
/** Marks as far from the page's sides as these, in black; around them the page has its own colour. */
const INSET = 20;
const MARK = 12;
const SLOW_MS = 1_000;
const site = createServer(async (request, response) => {
  if (request.url!.includes("slow")) await delay(SLOW_MS);
  const colour = `#${new URL(request.url!, "http://site").searchParams.get("colour") ?? FIRST.slice(1)}`;
  const mark = (sides: string) =>
    `<i style="${sides
      .split(" ")
      .map((side) => `${side}:${INSET}px`)
      .join(";")}"></i>`;
  // The words wrap at every width, so a page that was any other is at another line afterwards.
  const words = "a page that was given another width is at another line of it afterwards ".repeat(
    4,
  );
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    .end(`<!doctype html><html data-page="${colour}"><title>${colour}</title><style>
html{scrollbar-width:none;background:${colour}}body{margin:0 100px;font:16px/20px sans-serif}
i{position:fixed;width:${MARK}px;height:${MARK}px;background:#000}
nav{position:fixed;top:60px;left:200px;background:#fff}nav *{display:block;width:120px;height:40px}</style>
${mark("top left")}${mark("top right")}${mark("bottom left")}${mark("bottom right")}
<nav><a id="link" target="_blank" href="/?colour=${SECOND.slice(1)}">link</a>
<button id="sized" onclick="window.open(document.getElementById('link').href, '', 'width=420,height=320')">window</button>
<button id="press" onclick="presses++">press</button>
<a id="slow" target="_blank" href="/?slow&colour=${SECOND.slice(1)}">slow</a><input id="field"></nav>
${Array.from({ length: 200 }, (_, line) => `<p>${line} ${words}</p>`).join("")}
<script>presses = 0; sizes = []; addEventListener("resize", () => sizes.push(innerWidth + "x" + innerHeight));
drawn = 0; animate = () => { document.getElementById("press").textContent = ++drawn; requestAnimationFrame(animate) }</script></html>`);
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));

const display = await ownDisplay();
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("picture-tabs"),
  password: "picture-tabs-only",
  env: {
    MIRROR_START_URL: `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
    CHROME_HEADFUL: "1",
    MIRROR_E2E_CLAUDE_EXTENSION: fileURLToPath(
      new URL("fixtures/side-panel-extension", import.meta.url),
    ),
  },
});
let viewer: Awaited<ReturnType<typeof openViewer>> | undefined;
try {
  await gateway.ready(60_000);
  const link = { rttMs: 40, jitterMs: 0, stallRate: 0, lossRate: 0 };
  const context = { viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 };
  viewer = await openViewer({ gateway, link, owner: "picture-tabs", context });
  const { page, tabs, remote } = viewer;
  /** The page itself, which lies under its picture until that is gone. */
  const shows = async (colour: string) => {
    await viewer!.shows(colour);
    await page.locator("#mirror-host canvas.px-canvas").waitFor({ state: "detached" });
  };
  const host = (await page.locator("#mirror-host").boundingBox())!;
  /** The four marks, and the page's colour beside each, by the page's own coordinates. */
  const middle = INSET + MARK / 2;
  const spots = [middle, host.width - middle].flatMap((x) =>
    [middle, host.height - middle].flatMap((y) =>
      [0, -MARK, MARK].map((off) => ({ x, y: y + off, ink: off === 0 })),
    ),
  );
  /** Until the picture is of the page in this colour, all of it, at its size and zoom. */
  const pictured = (colour: string) =>
    page
      .waitForFunction(
        ({ spots, width, rgb }) => {
          const canvas = document.querySelector<HTMLCanvasElement>("#mirror-host canvas.px-canvas");
          if (canvas === null) return false;
          const scale = canvas.width / width;
          return spots.every(({ x, y, ink }) => {
            const [left, top] = [Math.round(x * scale), Math.round(y * scale)];
            const seen = canvas.getContext("2d")!.getImageData(left, top, 1, 1).data;
            return rgb.every((value, index) => Math.abs((ink ? 0 : value) - seen[index]!) < 24);
          });
        },
        {
          spots,
          width: host.width,
          rgb: [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16)),
        },
        { timeout: 15_000, polling: 50 },
      )
      .catch((error: Error) =>
        assert.fail(`no picture of the page in ${colour}: ${error.message}`),
      );
  const press = async (tab: string, id: string, button: "left" | "middle" = "left") => {
    const at = `(() => { const { x, y } = document.getElementById("${id}").getBoundingClientRect(); return [x, y] })()`;
    const [x, y] = (await remote(tab, at)) as [number, number];
    await page.mouse.click(host.x + x + 20, host.y + y + 20, { button });
  };
  /** A tab shows its last picture at once, and takes a press once the next one is here. */
  const reached = async (tab: string) => {
    const before = (await remote(tab, "presses")) as number;
    await waitFor(
      "a press to reach the page",
      async () => {
        await press(tab, "press");
        return ((await remote(tab, "presses")) as number) > before || undefined;
      },
      { timeoutMs: 5_000, pollMs: 50 },
    );
  };
  /** Typed into the field of the page itself, which is seen through its picture. */
  const typed = async (tab: string, text: string, whole: string) => {
    const field = viewer!.mirror.locator("#field");
    await waitFor(
      "the field to be seen through the picture",
      async () => {
        const { x, y, width, height } = (await field.boundingBox())!;
        const at = [x + width / 2, y + height / 2];
        return page.evaluate(
          ([x, y]) => document.elementFromPoint(x!, y!)?.tagName === "IFRAME" || undefined,
          at,
        );
      },
      { timeoutMs: 5_000, pollMs: 50 },
    );
    const { x, y, width, height } = (await field.boundingBox())!;
    await page.mouse.click(x + width - 8, y + height / 2);
    await page.keyboard.type(text);
    // Here it shows what the page has heard of it once that has said so, a round trip later.
    await waitFor(
      "the text to reach the page, and to show here",
      async () =>
        (await remote(tab, "document.getElementById('field').value")) === whole &&
        (await field.inputValue()) === whole,
      { timeoutMs: 5_000, pollMs: 50 },
    );
    // Off the links: over one, the browser says in the corner of the picture where it goes.
    await page.mouse.move(host.x + host.width / 2, host.y + host.height / 2);
  };
  /** What is seen in the next frame once a tab was chosen, and which page lies under it. */
  const atOnce = (tab: "first" | "last") =>
    page.evaluate(async (tab) => {
      const tabs = [...document.querySelectorAll<HTMLElement>(".tab-activate")];
      tabs.at(tab === "first" ? 0 : -1)!.click();
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const canvas = document.querySelector<HTMLCanvasElement>("#mirror-host canvas.px-canvas");
      const seen = canvas?.getContext("2d")!.getImageData(4, 4, 1, 1).data;
      const copy = document.querySelector<HTMLIFrameElement>(
        "#mirror-host .mirror-stage:not([data-parked]) iframe",
      );
      const { page } = copy!.contentDocument!.documentElement.dataset;
      const isPicture = [1, 3, 5].every(
        (at, index) =>
          Math.abs(parseInt(page!.slice(at, at + 2), 16) - (seen?.[index] ?? NaN)) < 24,
      );
      return { page, isPicture };
    }, tab);
  const opened = () =>
    waitFor("the new tab", async () => (await tabs()).find((tab) => tab !== first), {
      timeoutMs: 10_000,
      pollMs: 20,
    });
  const strip = page.locator(".tab-activate");
  const mode = (name: "dom" | "px") =>
    page.locator(`#shell-bar [data-view-mode="${name}"]`).click();
  const current = page.locator("#shell-bar [data-current=true]");
  /** A link pressed with the middle button is listed behind its page, which stays in view. */
  const behind = async (what: string) => {
    await reached(first);
    await press(first, "link", "middle");
    await opened();
    await strip.nth(1).waitFor();
    assert.equal(await strip.first().getAttribute("aria-selected"), "true");
    await page.locator(".tab-close").last().click();
    await waitFor("it to close", async () => (await tabs()).length === 1 || undefined, {
      timeoutMs: 5_000,
      pollMs: 20,
    });
    passed(what);
  };

  await shows(FIRST);
  const [first] = (await tabs()) as [string];
  await behind("a link pressed with the middle button opens a tab behind the page");
  await press(first, "slow");
  let second = await opened();
  await delay(SLOW_MS / 4);
  await mode("px");
  await pictured(SECOND);
  await reached(second);
  passed("the picture asked for while a page still loads takes presses");
  await mode("dom");
  await remote(second, "setTimeout(close, 0); 0");
  await shows(FIRST);
  await remote(first, "scrollTo(0, 3000); 0");
  await mode("px");
  await pictured(FIRST);
  const place = () => remote(first, "JSON.stringify([scrollY, sizes])");
  await remote(first, "sizes.length = 0; 0");
  const before = await place();
  const back = async (how: string) => {
    await pictured(FIRST);
    await reached(first);
    await pictured(FIRST);
    assert.equal(await place(), before, `${how}: the page saw other sizes, or scrolled`);
    passed(how);
  };

  await behind("and so it does in the picture");
  await remote(first, "animate()");
  await press(first, "link");
  second = await opened();
  await pictured(SECOND);
  await reached(second);
  passed("a link pressed in the picture opens a tab in the picture");
  const frames = (await remote(first, "drawn")) as number;
  await delay(1_000);
  assert(((await remote(first, "drawn")) as number) - frames < 5);
  assert.equal(await remote(first, "document.visibilityState"), "visible");
  passed("the page behind it draws nothing, and is told nothing of that");
  await remote(second, "setTimeout(close, 0); 0");
  await back("the tab before is as it was when the new one has closed itself");

  await press(first, "sized");
  second = await opened();
  await pictured(SECOND);
  await page.locator(".tab-close").last().click();
  await back("and when the person has closed a window with a size");

  await typed(first, "one", "one");
  await press(first, "link");
  second = await opened();
  await pictured(SECOND);
  await typed(second, "two", "two");
  assert.deepEqual(await atOnce("first"), { page: FIRST, isPicture: true });
  await typed(first, "more", "onemore");
  await back("and when the new one stays");
  assert.deepEqual(await atOnce("last"), { page: SECOND, isPicture: true });
  await typed(second, "more", "twomore");
  await pictured(SECOND);
  passed("each tab is there at once: its last picture, and its own page under that to type in");

  await mode("dom");
  await shows(SECOND);
  await strip.first().click();
  await shows(FIRST);
  assert.deepEqual(await remote(first, "[innerWidth, innerHeight]"), [host.width, host.height]);
  passed("page mode chosen in one tab is that of the others");
  await strip.last().click();
  await shows(SECOND);
  await mode("px");
  await pictured(SECOND);
  await page.evaluate(`said = [];
    new MutationObserver(() => said.push(document.querySelector("#shell-bar [data-current=true]").dataset.viewMode))
      .observe(document.getElementById("shell-bar"), { attributes: true, subtree: true })`);
  await strip.first().click();
  await pictured(FIRST);
  assert.deepEqual(await page.evaluate("said.filter((mode) => mode !== 'px')"), []);
  passed(
    "the picture button works in a tab opened in page mode, and says so on the way to another",
  );

  await strip.last().click();
  await pictured(SECOND);
  await page.locator(".tab-close").last().click();
  await mode("dom");
  await shows(FIRST);
  await delay(500);
  assert.equal(await current.getAttribute("data-view-mode"), "dom");
  passed("page mode chosen as the tab in front closes counts");

  // A tab that leaves its group leaves Claude's hands (side-panel-extension stands in for it).
  await viewer.close();
  const switched = await fetch(`${gateway.origin}/api/accounts/default/claude-extension`, {
    method: "PATCH",
    headers: { "x-mirror-e2e-owner": "picture-tabs", "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert(switched.ok, await switched.text());
  viewer = await openViewer({ gateway, link, owner: "picture-tabs", context });
  const claude = viewer;
  await claude.shows(FIRST);
  await claude.page.getByRole("button", { name: "打开 Claude 面板" }).click();
  await claude.mirror.getByRole("button", { name: "Work for a program" }).click();
  const grouped = claude.page.locator("#tabstrip [data-group] .tab-title");
  await grouped.nth(2).waitFor();
  await claude.page.getByRole("button", { name: "Close Stand-in panel", exact: true }).click();
  await claude.shows(FIRST);
  await claude.page.locator(`#shell-bar [data-view-mode="px"]`).click();
  for (const tab of [0, 1, 0]) {
    await claude.page.locator(".tab-activate").nth(tab).click();
    await claude.page.locator("#mirror-host canvas.px-canvas").waitFor();
    await delay(1_000);
  }
  assert.equal(await grouped.count(), 2);
  assert.equal(await claude.page.locator(".tab-group").count(), 2);
  passed("the picture leaves the tab groups whole");
} catch (error) {
  if (viewer) await screenshot(viewer.page, "picture-tabs-failed.png");
  console.log(gateway.logs().slice(-4_000));
  throw error;
} finally {
  clearTimeout(timer);
  await viewer?.close();
  await gateway.stop();
  display.close();
  site.close();
}
