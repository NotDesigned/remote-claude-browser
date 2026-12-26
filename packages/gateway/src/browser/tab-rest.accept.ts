/**
 * Live acceptance for background tabs put to sleep: a real Chromium, the client scope, the tab
 * lifecycle and the recorder, as a session runs them.
 *
 * Run from the repository root (CHROME_PATH names the browser):
 *   pnpm run test:tab-rest
 *
 * It checks that resting a background tab closes its page, without the question that the page has
 * before it is left, and frees its renderer while the tab keeps its place, address and title; that activating it opens the address again in that place,
 * recorded and mirrored; that a tab added asleep (a slept session coming back) opens only when
 * activated; and that a page tells its title and icon itself, so that no list asks the pages.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import type { Down } from "@mirror/protocol";

import { openAssetToken } from "../assets/token";

import { createTabLifecycle } from "../session/tabs";
import { createAgentLink } from "./agentlink";
import { createClientBrowserPool } from "./client-scope";
import { launchBrowser } from "./launch";
import { ScratchDirectory } from "./scratch-directory.test-util";

const TIMEOUT_MS = 20_000;

async function waitFor<T>(
  description: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function fixture(seen: string[]): Server {
  return createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
    if (path.startsWith("/icon")) return void response.writeHead(404).end();
    seen.push(path);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><title>Page ${path}</title>
<link rel="icon" href="/icon${path}.png"><main>fixture-page ${path}</main>
<script>onbeforeunload = (event) => event.preventDefault()</script>`);
  });
}

async function main(): Promise<void> {
  const profile = await ScratchDirectory.make("mirror-tab-rest");
  const seen: string[] = [];
  const server = fixture(seen);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const browser = await launchBrowser({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    headful: false,
    userDataDir: profile.path,
  });
  const agent = createAgentLink(browser);
  const scope = createClientBrowserPool(browser).scope("session-a");
  const published: Down[] = [];
  let clock = Date.now();
  let asked = 0;
  const assetTokenKey = randomBytes(32);
  const tabs = createTabLifecycle({
    browser: {
      ...scope,
      send(sessionId, method, params) {
        if (method === "Runtime.evaluate") asked++;
        return scope.send(sessionId, method, params);
      },
    },
    agentLink: agent,
    sessionId: "session-a",
    assetTokenKey,
    publish: (message) => published.push(message),
    onError: (error) => console.warn("tab:", (error as Error).message),
    now: () => clock,
  });
  const requests = (path: string) => seen.filter((item) => item === path).length;
  const mirrored = (tab: string, text: string) =>
    waitFor(`a mirrored snapshot of ${tab} showing ${text}`, () =>
      published.some(
        (message) =>
          message.t === "snapshot" && message.tab === tab && JSON.stringify(message).includes(text),
      ),
    );
  const open = async (path: string) => {
    await tabs.handle({ t: "nav", tab: "", action: "newtab", url: `${base}${path}` });
    const tab = tabs.activeTabId!;
    await mirrored(tab, `fixture-page ${path}`);
    return tab;
  };
  const pages = async () =>
    (
      (await browser.sendBrowser!("Target.getTargets")) as {
        targetInfos: { targetId: string; type: string; url: string }[];
      }
    ).targetInfos.filter((target) => target.type === "page");
  const renderers = async () =>
    (
      (await browser.sendBrowser!("SystemInfo.getProcessInfo")) as {
        processInfo: { type: string; id: number }[];
      }
    ).processInfo.flatMap(({ type, id }) => (type === "renderer" ? [id] : []));

  try {
    const questions: unknown[] = [];
    scope.onSessionEvent("Page.javascriptDialogOpening", (_, question) => questions.push(question));
    const shown = await open("/shown");
    const resting = await open("/resting");
    // Only a page that somebody has used may ask.
    const { sessionId } = scope.targets().find(({ targetId }) => targetId === resting)!;
    await waitFor("the resting page to be used", async () => {
      for (const type of ["mousePressed", "mouseReleased"])
        await scope.send(sessionId, "Input.dispatchMouseEvent", {
          type,
          x: 5,
          y: 5,
          button: "left",
          clickCount: 1,
        });
      const { result } = (await scope.send(sessionId, "Runtime.evaluate", {
        expression: "navigator.userActivation.hasBeenActive",
      })) as { result: { value: boolean } };
      return result.value;
    });
    await tabs.handle({ t: "nav", tab: shown, action: "activate" });
    // Titles arrive with the target's metadata.
    await waitFor("the resting tab's title", async () =>
      (await tabs.tabsMessage()).tabs.some((tab) => tab.title === "Page /resting"),
    );
    assert.deepEqual(tabs.restCandidates(60_000), []);
    clock += 60_000;
    assert.deepEqual(tabs.restCandidates(60_000), [resting]);

    const before = await renderers();
    assert.equal(await tabs.rest(resting), true);
    await waitFor("the resting page to close", async () =>
      (await pages()).every((page) => page.targetId !== resting),
    );
    // By its process, not by their number: Chromium starts a spare one whenever it likes.
    await waitFor("its renderer to exit", async () => {
      const now = await renderers();
      return before.some((id) => !now.includes(id));
    });
    assert.deepEqual(questions, []);
    assert.deepEqual(
      (await tabs.tabsMessage()).tabs.map(({ id, title, url, active, asleep }) => ({
        id,
        title,
        url,
        active,
        asleep: asleep === true,
      })),
      [
        { id: shown, title: "Page /shown", url: `${base}/shown`, active: true, asleep: false },
        {
          id: resting,
          title: "Page /resting",
          url: `${base}/resting`,
          active: false,
          asleep: true,
        },
      ],
    );

    // Activating it opens the address again, in its place, recorded and mirrored as before.
    const loads = requests("/resting");
    await tabs.handle({ t: "nav", tab: resting, action: "activate" });
    const woken = tabs.activeTabId!;
    assert.notEqual(woken, resting);
    await mirrored(woken, "fixture-page /resting");
    assert.equal(requests("/resting"), loads + 1);
    assert.equal((await agent.sendCmd(woken, { cmd: "ping" })).ok, true);
    const listed = (await tabs.tabsMessage()).tabs;
    assert.deepEqual(
      listed.map((tab) => [tab.id, tab.active, tab.asleep === true]),
      [
        [shown, false, false],
        [woken, true, false],
      ],
    );

    // A slept session's other tab comes back asleep and loads nothing until it is activated.
    const later = tabs.addAsleep(`${base}/later`, "Later");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(requests("/later"), 0);
    await tabs.handle({ t: "nav", tab: later, action: "activate" });
    await mirrored(tabs.activeTabId!, "fixture-page /later");
    assert.deepEqual(
      (await tabs.tabsMessage()).tabs.map((tab) => tab.url),
      [`${base}/shown`, `${base}/resting`, `${base}/later`],
    );

    // A page tells what the strip shows of it: nobody asks it, or the others, as that changes.
    const inPage = (expression: string) =>
      scope.send(
        scope.targets().find(({ targetId }) => targetId === tabs.activeTabId)!.sessionId,
        "Runtime.evaluate",
        { expression },
      );
    const strip = (title: string, icon: string) =>
      waitFor(`the strip to show ${title} with ${icon}`, async () => {
        const list = published.filter((message) => message.t === "tabs").at(-1);
        const shown = list?.tabs.find((tab) => tab.active);
        return (
          shown?.title === title &&
          openAssetToken(shown.favicon!.split("/").at(-1)!, assetTokenKey).url === base + icon
        );
      });
    await strip("Page /later", "/icon/later.png");
    asked = 0;
    const lists = published.length;
    await inPage(`for (let n = 1; n <= 20; n++) setTimeout(() => (document.title = "step " + n), n * 50);
      setTimeout(() => (document.querySelector("link").href = "/icon/done.png"), 1100)`);
    await strip("step 20", "/icon/done.png");
    assert(published.slice(lists).filter(({ t }) => t === "tabs").length > 3);
    assert.equal(asked, 0);
    await inPage(`location.href = "/elsewhere"`);
    await strip("Page /elsewhere", "/icon/elsewhere.png");
    await inPage("history.back()");
    await waitFor("the page before", async () =>
      (await tabs.tabsMessage()).tabs.some((tab) => tab.active && tab.url === `${base}/later`),
    );
    // From the page cache as it was left, or loaded again.
    await waitFor("its title and icon", async () => {
      const shown = (await tabs.tabsMessage()).tabs.find((tab) => tab.active)!;
      const icon = openAssetToken(shown.favicon!.split("/").at(-1)!, assetTokenKey).url;
      return (
        (shown.title === "step 20" && icon === `${base}/icon/done.png`) ||
        (shown.title === "Page /later" && icon === `${base}/icon/later.png`)
      );
    });
    console.log(JSON.stringify({ ok: true, renderersBefore: before.length }, null, 2));
  } finally {
    tabs.dispose();
    await browser.close().catch(() => undefined);
    server.close();
    await profile.remove();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
