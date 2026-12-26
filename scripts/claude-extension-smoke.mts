// The Claude extension's panel in the workbench: a real gateway with its Chromium, and people in the
// built workbench. In a deployment the browser gets Anthropic's extension from the Chrome Web Store
// (smoke:browser-filesystem has its policy); here one that asks for the same permissions and opens its
// panel the same way stands in for it (fixtures/side-panel-extension).
//
// REMOTE_CHROME_PATH is the gateway's Chromium when that is not the person's (CHROME_PATH), as in
// passkey-smoke.mts. With MIRROR_BROWSER_ENGINE=aliasmode, and the kernel in its place, the profile has
// a system identity: only then is it the browser that says what screen a page is on.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AccountList } from "../packages/protocol/src/index";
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
const IDLE_GRACE_MS = 600_000;
const kernel = process.env.MIRROR_BROWSER_ENGINE === "aliasmode";
/**
 * Every page counts the presses on its button, and says how large it is. `told` is what it is told of
 * the screen and its window, and what its frame of another site is.
 */
const site = createServer((request, response) => {
  const name = /\w+/.exec(request.url ?? "")?.[0] ?? "Shop";
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    name === "chat"
      ? `<!doctype html><title>Chat</title>
<input aria-label="Message" style="float: right" onkeydown="if (event.key === 'Enter') said.textContent = 'You said ' + value">
<p id="said"></p>`
      : `<!doctype html><title>${name}</title><h1>This is ${name}</h1>
<script>const own = () => ({ screen: [screen.width, screen.height, screen.availWidth, screen.availHeight], window: [outerWidth, outerHeight] });</script>
${
  name === "frame"
    ? `<script>onmessage = () => parent.postMessage(own(), "*")</script>`
    : `<button onclick="this.textContent = 'Bought ' + ++bought">Buy</button><p id="size"></p>
<iframe src="http://localhost:${(site.address() as AddressInfo).port}/frame"></iframe>
<script>let bought = 0;
const size = () => (document.querySelector("#size").textContent = innerWidth + "x" + innerHeight);
size(); addEventListener("resize", size);
const told = () => new Promise((resolve) => {
  // Again until it answers: the frame may still be loading.
  const asking = setInterval(() => frames[0].postMessage("", "*"), 50);
  onmessage = ({ data }) => {
    clearInterval(asking);
    resolve({ page: own(), frame: data });
  };
});</script>`
}`,
  );
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));

const scratch = await ScratchDirectory.make("claude-extension-smoke");
if (kernel) {
  const identity = {
    screen: { width: 1920, height: 1080 },
    missingFonts: [],
    rendering: { hintstyle: "hintslight", antialias: true, autohint: false },
    fingerprint: { engine: "aliasmode", seed: "0123456789abcdef".repeat(2), platform: "macos" },
  };
  await mkdir(join(scratch.path, "profile"), { mode: 0o700 });
  await writeFile(
    join(scratch.path, "profile/accounts.json"),
    JSON.stringify([{ id: "default", name: "Shopping", createdAt: 0, identity }]),
  );
}
const gateway = await startE2EGateway({
  scratch,
  password: "claude-extension-smoke-only",
  env: {
    CHROME_PATH: process.env.REMOTE_CHROME_PATH || chromePath(),
    CHROME_HEADFUL: "0",
    MIRROR_DISABLE_RTC: "1",
    MIRROR_START_URL: `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
    MIRROR_IDLE_GRACE_MS: String(IDLE_GRACE_MS),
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
    /** The strip shows these tab groups: the title of each, before its tabs. */
    async groups(...wanted: [title: string, ...tabs: string[]][]) {
      const parts = strip.locator(".tab-group-title, .browser-tab[data-group] .tab-title");
      await waitFor(
        `${owner} to see the groups ${JSON.stringify(wanted)}`,
        async () => {
          const now = await parts.allTextContents();
          if (JSON.stringify(now) === JSON.stringify(wanted.flat())) return true;
          throw new Error(`sees ${now}`);
        },
        { timeoutMs: 5_000, pollMs: 20 },
      );
    },
    endGroup: (name: string) =>
      strip.getByRole("button", { name: `取消标签页组 ${name}`, exact: true }).click(),
    /** What a screen reader says of a tab, beside its name. */
    async hears(tab: string) {
      const cdp = await page.context().newCDPSession(page);
      const { nodes } = await cdp.send("Accessibility.getFullAXTree");
      await cdp.detach();
      return nodes.find(({ role, name }) => role?.value === "tab" && name?.value === tab)
        ?.description?.value as string;
    },
    goTo: (title: string) => strip.getByRole("tab", { name: title, exact: true }).click(),
    close: (title: string) =>
      strip.getByRole("button", { name: `Close ${title}`, exact: true }).click(),
    /** In the page the workbench shows. */
    button: (name: string) => press(remote.getByRole("button", { name, exact: true })),
    size: () => remote.locator("#size").textContent(),
    /** What the first page of theirs, and its frame, are told of the screen and the window. */
    told: async () =>
      ((await ask(owner, "/__e2e/evaluate", { sid: who.sid, expression: "told()" })) as Told).value,
  };
}
interface Told {
  value: Record<"page" | "frame", { screen: number[]; window: number[] }>;
}
async function ask(owner: string, path: string, body?: object, method = "POST"): Promise<unknown> {
  const answer = await fetch(gateway.origin + path, {
    method,
    headers: { "x-mirror-e2e-owner": owner, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal(answer.status, 200, `${path}: ${answer.status}`);
  return answer.json();
}
const setExtension = async (enabled: boolean) => {
  const path = "/api/accounts/default/claude-extension";
  assert.deepEqual(await ask("ada", path, { enabled }, "PATCH"), { enabled });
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
  const size = await ada.size();
  const alone = await ada.told();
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
  // The panel stands beside it in its window, and an unpacked extension has a bar above both.
  await ada.reads(size!);
  const beside = await ada.told();
  assert.deepEqual(
    [beside.page.screen, beside.frame.screen],
    [alone.page.screen, alone.frame.screen],
  );
  if (kernel) {
    assert.deepEqual(beside.frame, beside.page);
    assert.ok(beside.page.window[0]! > alone.page.window[0]!);
  }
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
  // Its window is not as wide without the panel, which works on another tab.
  await ada.reads(size!);
  await ada.button("Buy");
  await ada.reads("Bought 1");
  passed("its tabs and windows are the session's; what it works in stays behind");

  await ada.open.click();
  await ada.sees(["Shop", PANEL, "work", PANEL], PANEL);
  await ada.reads("Works on work");
  await ada.page
    .getByRole("button", { name: `Close ${PANEL}`, exact: true })
    .nth(1)
    .click();
  await ada.sees(["Shop", PANEL, "work"], "work");
  passed("a second panel stands beside the tab that it works on");

  // ---------------------------------------------------------------- its tab group
  await ada.goTo(PANEL);
  await ada.groups(["Claude", "Shop", PANEL, "work"]);
  for (const [title, heard] of [
    ["⌛Claude", "标签页组 Claude 进行中"],
    ["🔔Claude", "标签页组 Claude 等你处理"],
    ["✅Raincoats compared", "标签页组 Raincoats compared 已完成"],
  ] as const) {
    await ada.button("Get on");
    await ada.groups([title, "Shop", PANEL, "work"]);
    assert.equal(await ada.hears(PANEL), heard);
  }
  await screenshot(ada.page, "claude-group.png");
  await ada.button("Open a window");
  await ada.reads("This is window");
  await ada.goTo(PANEL);
  await ada.button("Work for a program");
  await ada.button("Open a tab to work in");
  // What it opens comes to its own, before the tabs that are none of its.
  await ada.sees(["Shop", PANEL, "work", "work", "window", "program"], PANEL);
  const program = ["Claude (MCP)", "program"] as const;
  await ada.groups(["✅Raincoats compared", "Shop", PANEL, "work", "work"], [...program]);
  await ada.button("Let go of the page");
  await ada.groups(["✅Raincoats compared", "work", "work"], [...program]);
  await ada.close("program");
  await ada.groups(["✅Raincoats compared", "work", "work"]);
  await ada.close("window");
  await ada.goTo("Shop");
  await ada.page.keyboard.press("Control+Shift+Backslash");
  await ada.page.locator("#ball > button").click();
  await ada.groups(["✅Raincoats compared", "work", "work"]);
  // Nothing lies over the button.
  await ada.open.click({ trial: true });
  await ada.page.keyboard.press("Control+Shift+Backslash");
  await ada.page.getByRole("button", { name: "Close work", exact: true }).nth(1).click();
  await ada.sees(["Shop", PANEL, "work"], "Shop");
  await ada.goTo("work");
  passed("the tabs it works in stand together, under a title that says how it gets on");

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
  await bob.groups(["Claude", "Shop", PANEL, "work"]);
  await ada.groups(["✅Raincoats compared", "work"]);
  await ada.endGroup("Raincoats compared");
  await ada.groups();
  await bob.endGroup("Claude");
  await bob.groups();
  await bob.sees(["Shop", PANEL, "work"], PANEL);
  await bob.goTo("Shop");
  await bob.open.click();
  await bob.groups(["Claude", "Shop", PANEL]);
  passed("a person can end a group, whose tabs stay, and have Claude start another");

  await bob.button("Open a window");
  await bob.sees(["Shop", PANEL, "work", "window"], "window");
  await ada.sees(["Shop", PANEL, "work"], "work");
  await bob.goTo("Shop");
  await bob.reads("Bought 1");
  await ada.goTo("Shop");
  await ada.reads("Bought 2");
  await ada.goTo(PANEL);
  await ada.button("Open a window");
  await ada.sees(["Shop", PANEL, "work", "window"], "window");
  await bob.sees(["Shop", PANEL, "work", "window"], "Shop");
  passed("each of two sessions on one browser has its own panel, on its own tab");

  // ---------------------------------------------------------------- asleep
  await ada.goTo(PANEL);
  await ada.reads("Works on Shop");
  await bob.leave();
  await ada.page.goto("about:blank");
  await waitFor(
    "both sessions to sleep, and the browser to close",
    async () => {
      await ask("ada", "/__e2e/advance-idle", { milliseconds: IDLE_GRACE_MS });
      const { accounts } = (await ask("ada", "/api/accounts", undefined, "GET")) as AccountList;
      return accounts.every(({ running }) => !running);
    },
    { timeoutMs: 20_000, pollMs: 200 },
  );
  await ada.visit();
  await ada.sees(["Shop", "work", "window"]);
  await ada.groups();
  await ada.open.click();
  await ada.sees(["Shop", PANEL, "work", "window"], PANEL);
  await ada.groups(["Claude", "Shop", PANEL]);
  passed("with everybody gone Claude stops, and the tabs come back without its panel");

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
