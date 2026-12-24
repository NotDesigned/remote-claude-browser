/**
 * Live acceptance for temporary tabs: a real Chromium, the client scope, the tab lifecycle and
 * the recorder, as a session runs them.
 *
 * Run from the repository root (CHROME_PATH names the browser):
 *   pnpm run test:temporary-tabs
 *
 * It checks that a temporary tab is recorded and mirrored like any other, sends what the profile's
 * own tabs send (user agent, language, client address, time zone) but none of their cookies or
 * storage, keeps its own cookie away from the profile's jar, leaves the profile's downloads
 * announced, and that its context goes with its last tab and with the session. The exit through the
 * profile's network namespace is checked by the profile egress smoke
 * (scripts/profile-egress-smoke.mjs), where the context runs in a real one.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import type { Down } from "@mirror/protocol";

import { createAssetFetcher } from "../assets/fetch";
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

interface Seen {
  path: string;
  cookie: string;
  userAgent: string;
  language: string;
  address: string;
}

function fixture(seen: Seen[]): Server {
  return createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    if (url.pathname === "/favicon.ico") return void response.writeHead(404).end();
    seen.push({
      path: `${url.pathname}${url.search}`,
      cookie: request.headers.cookie ?? "",
      userAgent: request.headers["user-agent"] ?? "",
      language: request.headers["accept-language"] ?? "",
      address: request.socket.remoteAddress ?? "",
    });
    const name = url.searchParams.get("name");
    if (url.pathname === "/set" && name)
      response.setHeader("Set-Cookie", `${name}=kept; Path=/; Max-Age=3600`);
    response.setHeader("Cache-Control", "no-store");
    if (url.pathname === "/file")
      return void response
        .writeHead(200, { "Content-Disposition": "attachment; filename=file.bin" })
        .end("file");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><title>${url.pathname}</title>
      <main id="marker">fixture-page ${url.pathname}${url.search}</main>`);
  });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function main(): Promise<void> {
  const profile = await ScratchDirectory.make("mirror-temporary-tabs");
  const seen: Seen[] = [];
  const server = fixture(seen);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const browser = await launchBrowser({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    headful: false,
    userDataDir: profile.path,
  });
  const agent = createAgentLink(browser);
  const pool = createClientBrowserPool(browser);
  const scope = pool.scope("session-a");
  const published: Down[] = [];
  const tabs = createTabLifecycle({
    browser: scope,
    agentLink: agent,
    sessionId: "session-a",
    assetTokenKey: randomBytes(32),
    publish: (message) => published.push(message),
    onError: (error) => console.warn("tab:", (error as Error).message),
  });
  const contexts = async () =>
    (
      (await browser.sendBrowser!("Target.getBrowserContexts")) as {
        browserContextIds: string[];
      }
    ).browserContextIds;
  const sessionOf = (tab: string) =>
    scope.targets().find((target) => target.targetId === tab)?.sessionId;
  const evaluate = async (tab: string, expression: string): Promise<unknown> => {
    const session = await waitFor(`session of ${tab}`, () => sessionOf(tab));
    const result = (await scope.send(session, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    assert.equal(result.exceptionDetails, undefined, `evaluation failed: ${expression}`);
    return result.result?.value;
  };
  const request = (path: string) =>
    waitFor(`request for ${path}`, () => seen.find((item) => item.path === path));
  const mirrored = (tab: string, text: string) =>
    waitFor(`a mirrored snapshot of ${tab} showing ${text}`, () =>
      published.some(
        (message) =>
          message.t === "snapshot" && message.tab === tab && JSON.stringify(message).includes(text),
      ),
    );
  const open = async (path: string, temp: boolean) => {
    await tabs.handle({ t: "nav", tab: "", action: "newtab", url: `${base}${path}`, temp });
    const tab = tabs.activeTabId!;
    await request(path);
    return tab;
  };
  const identity = (tab: string) =>
    evaluate(
      tab,
      `({ ua: navigator.userAgent, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          languages: navigator.languages.join(","), webdriver: navigator.webdriver })`,
    );

  try {
    await browser.sendBrowser!("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: profile.path,
      eventsEnabled: true,
    });
    // The profile's own tab, with a cookie and website storage of its own.
    const own = await open("/set?name=profile", false);
    // Mirrored first: until the page has loaded, its script runs in about:blank, without storage.
    await mirrored(own, "fixture-page /set?name=profile");
    await evaluate(own, "localStorage.setItem('owner', 'profile'), true");
    assert.equal(scope.isTemporary(own), false);

    const before = await contexts();
    const temp = await open("/show?first", true);
    assert.equal(scope.isTemporary(temp), true, "the tab is not in a temporary context");
    const [context] = (await contexts()).filter((id) => !before.includes(id));
    assert(context, "no browser context was created");
    assert.equal(pool.isTemporaryContext(context), true);
    const listed = await tabs.tabsMessage();
    assert.equal(listed.tabs.find((tab) => tab.id === temp)?.temp, true);
    assert.equal(listed.tabs.find((tab) => tab.id === own)?.temp, undefined);

    // Recorded and mirrored as any tab is.
    await mirrored(temp, "fixture-page /show?first");
    const pong = await agent.sendCmd(temp, { cmd: "ping" });
    assert.equal(pong.ok, true, "the recorder in the temporary tab does not answer");

    // The same identity and client, none of the profile's cookies or storage.
    const profileRequest = await request("/set?name=profile");
    const tempRequest = await request("/show?first");
    assert.equal(tempRequest.cookie, "", "the temporary tab sent the profile's cookie");
    assert.equal(tempRequest.userAgent, profileRequest.userAgent);
    assert.equal(tempRequest.language, profileRequest.language);
    assert.equal(tempRequest.address, profileRequest.address);
    assert.deepEqual(await identity(temp), await identity(own));
    assert.equal(await evaluate(temp, "document.cookie"), "");
    assert.equal(await evaluate(temp, "localStorage.getItem('owner')"), null);
    assert.equal(await evaluate(own, "localStorage.getItem('owner')"), "profile");

    // A cookie set in the temporary tab stays out of the profile's jar.
    await scope.send(sessionOf(temp)!, "Page.navigate", { url: `${base}/set?name=temporary` });
    await request("/set?name=temporary");
    await waitFor("the temporary cookie", async () =>
      ((await evaluate(temp, "document.cookie")) as string).includes("temporary=kept"),
    );
    const jar = (
      (await browser.sendBrowser!("Storage.getCookies")) as { cookies: { name: string }[] }
    ).cookies.map((cookie) => cookie.name);
    assert(jar.includes("profile"), "the profile's cookie is missing from its jar");
    assert(!jar.includes("temporary"), "the temporary tab's cookie reached the profile's jar");
    await scope.send(sessionOf(own)!, "Page.navigate", { url: `${base}/show?own` });
    assert.equal((await request("/show?own")).cookie, "profile=kept");

    // The mirror's assets load through each tab's own frame, so with that tab's cookies.
    const assets = createAssetFetcher({
      send: scope.send,
      sessionsFor: (ref) => ({ page: sessionOf(ref.tabId)!, others: [] }),
      directFallback: "off",
    });
    for (const [tab, name, cookie] of [
      [temp, "temp", "temporary=kept"],
      [own, "own", "profile=kept"],
    ] as const) {
      const fetched = await assets.fetch({
        ref: { url: `${base}/asset?${name}`, sessionId: "session-a", tabId: tab },
      });
      assert.equal(fetched.lane, "cdp");
      for await (const chunk of fetched.body) void chunk;
      assert.equal((await request(`/asset?${name}`)).cookie, cookie, `the ${name} asset's cookie`);
    }

    // The profile's downloads are still announced (gateway/src/downloads.ts lets it have them).
    const downloads: string[] = [];
    browser.onBrowserEvent!("Browser.downloadWillBegin", ({ url }) => downloads.push(url));
    await evaluate(own, `void (location.href = "${base}/file")`);
    await waitFor("the profile's download", () => downloads.includes(`${base}/file`));

    // Closing the last temporary tab disposes of its context, and its cookie with it.
    await tabs.handle({ t: "nav", tab: temp, action: "close" });
    await waitFor("the context to go", async () => !(await contexts()).includes(context));
    assert.equal(pool.isTemporaryContext(context), false);
    const again = await open("/show?again", true);
    assert.equal(scope.isTemporary(again), true);
    assert.equal((await request("/show?again")).cookie, "", "the old context's cookie survived");
    const [second] = (await contexts()).filter((id) => !before.includes(id));
    assert(second && second !== context, "the second temporary tab reused the old context");
    await mirrored(again, "fixture-page /show?again");

    // Ending the session disposes of whatever temporary context it still has.
    tabs.dispose();
    await scope.close();
    await waitFor("the session's context to go", async () => !(await contexts()).includes(second));
    console.log(
      "Temporary tabs: mirrored, same identity and client, no profile cookies or storage, " +
        "own cookie kept apart, context disposed with its last tab and with the session.",
    );
  } finally {
    pool.dispose();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await profile.remove();
  }
}

await main();
