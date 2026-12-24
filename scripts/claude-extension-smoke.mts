// The Claude extension's panel in the workbench: a real gateway with its Chromium, and people in the
// built workbench. In a deployment the browser gets Anthropic's extension from the Chrome Web Store
// (smoke:browser-filesystem has its policy); here one that asks for the same permissions and opens its
// panel the same way stands in for it (fixtures/side-panel-extension).
//
// REMOTE_CHROME_PATH is the gateway's Chromium when that is not the person's (CHROME_PATH), as in
// passkey-smoke.mts.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { screenshot } from "./lib/artifacts.mjs";
import { chromePath, launchBrowser } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { person } from "./lib/person.mts";
import { waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(270_000);
const passed = (what: string) => console.log(`ok  ${what}`);

const PANEL = "Stand-in panel";
/** Every page counts the presses on its button, and how often its size changed. */
const site = createServer((request, response) => {
  const name = /\w+/.exec(request.url ?? "")?.[0] ?? "Shop";
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    name === "chat"
      ? `<!doctype html><title>Chat</title>
<input aria-label="Message" style="float: right" onkeydown="if (event.key === 'Enter') said.textContent = 'You said ' + value">
<p id="said"></p>`
      : `<!doctype html><title>${name}</title><h1>This is ${name}</h1>
<button onclick="this.textContent = 'Bought ' + ++bought">Buy</button><p id="sizes"></p>
<script>let bought = 0, sizes = 1;
const size = () => (document.querySelector("#sizes").textContent = sizes++ + ": " + [innerWidth, outerWidth]);
size(); addEventListener("resize", size);</script>`,
  );
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));

const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("claude-extension-smoke"),
  password: "claude-extension-smoke-only",
  env: {
    CHROME_PATH: process.env.REMOTE_CHROME_PATH || chromePath(),
    CHROME_HEADFUL: "0",
    MIRROR_DISABLE_RTC: "1",
    MIRROR_START_URL: `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
    MIRROR_IDLE_GRACE_MS: "600000",
    MIRROR_E2E_CLAUDE_EXTENSION: fileURLToPath(
      new URL("fixtures/side-panel-extension", import.meta.url),
    ),
  },
});
const browser = await launchBrowser();
const people: Awaited<ReturnType<typeof person>>[] = [];

/** Somebody at the shop in the workbench. */
async function visitor(owner: string) {
  const who = await person(gateway, browser, owner);
  people.push(who);
  const { page, remote, press } = who;
  const strip = page.locator("#tabstrip");
  return {
    ...who,
    open: page.getByRole("button", { name: "打开 Claude 面板" }),
    async visit() {
      await who.visit();
      await who.reads("This is Shop");
    },
    /** The strip shows these tabs, the first of them (or `front`) in front. */
    async sees(titles: string[], front = titles[0]) {
      const shown = async () => [
        ...(await strip.locator(".tab-title").allTextContents()),
        await strip.locator("[aria-selected=true] .tab-title").textContent(),
      ];
      const wanted = [...titles, front];
      await waitFor(
        `${owner} to see ${wanted}`,
        async () => {
          const now = await shown();
          if (JSON.stringify(now) !== JSON.stringify(wanted)) throw new Error(`sees ${now}`);
          return true;
        },
        { timeoutMs: 20_000, pollMs: 50 },
      );
    },
    goTo: (title: string) => strip.getByRole("tab", { name: title, exact: true }).click(),
    close: (title: string) =>
      strip.getByRole("button", { name: `Close ${title}`, exact: true }).click(),
    /** In the page the workbench shows. */
    button: (name: string) => press(remote.getByRole("button", { name, exact: true })),
    sizes: () => remote.locator("#sizes").textContent(),
  };
}
const setExtension = async (enabled: boolean) => {
  const answer = await fetch(`${gateway.origin}/api/accounts/default/claude-extension`, {
    method: "PATCH",
    headers: { "x-mirror-e2e-owner": "ada", "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  assert.equal(await answer.text(), JSON.stringify({ enabled }));
};

let failure: unknown;
try {
  await gateway.ready(60_000);
  const before = await visitor("ada");
  await before.visit();
  assert.equal(await before.open.count(), 0);
  await before.leave();
  await setExtension(true);
  passed("no button without the extension");

  // ---------------------------------------------------------------- the panel
  const ada = await visitor("ada");
  await ada.visit();
  const sizes = await ada.sizes();
  await ada.open.click();
  await ada.sees(["Shop", PANEL], PANEL);
  await ada.reads("Works on Shop");
  assert.equal(await ada.open.isDisabled(), true);
  // Its own stylesheet and picture, which only its own page may open.
  const body = ada.remote.locator("body");
  assert.equal(
    await body.evaluate((element) => getComputedStyle(element).backgroundColor),
    "rgb(250, 240, 230)",
  );
  await waitFor(
    "the panel's picture",
    () => ada.remote.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth > 0),
    { timeoutMs: 10_000, pollMs: 50 },
  );
  await screenshot(ada.page, "claude-panel.png");
  const chat = ada.remote.frameLocator("iframe");
  await ada.press(chat.getByLabel("Message"));
  await ada.page.keyboard.type("hello");
  await ada.page.keyboard.press("Enter");
  await chat.getByText("You said hello").waitFor();
  passed("the button opens the panel of the tab in front, and the person talks to it");

  await ada.button("Press on the page");
  await ada.reads("Pressed");
  await ada.goTo("Shop");
  await ada.reads("Bought 1");
  // The panel took a third of its window, and an unpacked extension has a bar above it.
  assert.equal(await ada.sizes(), sizes);
  await ada.button("Bought 1");
  await ada.reads("Bought 2");
  await ada.open.click();
  await ada.sees(["Shop", PANEL], PANEL);
  passed("it works on that tab, which keeps its size and goes on listening to the person");

  // ---------------------------------------------------------------- what it opens
  await ada.button("Open a tab to work in");
  await ada.sees(["Shop", PANEL, "work"], PANEL);
  await ada.button("Open a tab to show");
  await ada.reads("This is shown");
  await ada.sees(["Shop", PANEL, "work", "shown"], "shown");
  await ada.close("shown");
  await ada.sees(["Shop", PANEL, "work"], PANEL);
  await ada.button("Open a window");
  await ada.reads("This is window");
  await ada.close("window");
  await ada.goTo("work");
  await ada.reads("This is work");
  await ada.button("Buy");
  await ada.reads("Bought 1");
  passed("its tabs and windows are the session's; what it works in stays behind");

  // ---------------------------------------------------------------- two sessions, one browser
  const bob = await visitor("bob");
  await bob.visit();
  await bob.sees(["Shop"]);
  await bob.open.click();
  await bob.reads("Works on Shop");
  await bob.button("Press on the page");
  await bob.reads("Pressed");
  await bob.button("Open a tab to work in");
  await bob.sees(["Shop", PANEL, "work"], PANEL);
  await bob.button("Open a window");
  await bob.sees(["Shop", PANEL, "work", "window"], "window");
  await ada.sees(["Shop", PANEL, "work"], "work");
  await bob.goTo("Shop");
  await bob.reads("Bought 1");
  await ada.goTo("Shop");
  await ada.reads("Bought 2");
  passed("each of two sessions on one browser has its own panel, on its own tab");

  // ---------------------------------------------------------------- its end
  await ada.page.getByRole("button", { name: "新建临时标签页" }).click();
  await ada.page.locator("[data-temp][data-active]").waitFor();
  assert.equal(await ada.open.isDisabled(), true);
  await ada.goTo("Shop");
  await ada.close("Shop");
  await waitFor(
    "the panel to go with its tab",
    async () => (await ada.page.locator(".tab-title", { hasText: PANEL }).count()) === 0,
    { timeoutMs: 10_000, pollMs: 50 },
  );
  passed("a temporary tab has none, and the panel goes with its tab");

  for (const who of [ada, bob]) await who.leave();
  await setExtension(false);
  const after = await visitor("ada");
  await after.visit();
  assert.equal(await after.open.count(), 0);
  passed("switched off, it is gone");
  assert.deepEqual(
    people.flatMap((who) => who.errors),
    [],
  );
} catch (error) {
  failure = error;
  console.error(gateway.logs().slice(-6000));
  for (const [index, who] of people.entries())
    if (!who.page.isClosed()) await screenshot(who.page, `claude-extension-failed-${index}.png`);
} finally {
  await browser.close();
  await gateway.stop();
  site.close();
  clearTimeout(timer);
}
if (failure) throw failure;
