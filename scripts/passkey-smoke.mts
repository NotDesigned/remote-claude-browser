// Passkeys end to end: a site in the remote browser asks for one, a person answers in the workbench
// and the site checks what it gets. Everything is real but for the site (lib/relying-party.mts): a
// gateway of its own with its Chromium, and the built workbench in a second one.
//
// REMOTE_CHROME_PATH is the gateway's Chromium when that is not the person's (CHROME_PATH). For the
// kernel of production, a script that adds --fingerprint=1 --fingerprint-platform=macos and a
// screen as large as the window: as Windows, it runs an extension only from a C: drive.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devices, type BrowserContextOptions, type Locator } from "playwright";
import type { Down, SavedPasskey } from "../packages/protocol/src/index";
import { screenshot } from "./lib/artifacts.mjs";
import { chromePath, launchBrowser } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { ACCOUNT, relyingParty, type Outcome } from "./lib/relying-party.mts";
import { waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(270_000);
const passed = (what: string) => console.log(`ok  ${what}`);

const temp = await mkdtemp(join(tmpdir(), "passkey-smoke-"));
const site = await relyingParty();
const gateway = await startE2EGateway({
  temp,
  password: "passkey-smoke-only",
  env: {
    CHROME_PATH: process.env.REMOTE_CHROME_PATH || chromePath(),
    CHROME_HEADFUL: "0",
    MIRROR_DISABLE_RTC: "1",
    MIRROR_START_URL: `${site.origin}/`,
    MIRROR_IDLE_GRACE_MS: "600000",
  },
});
const browser = await launchBrowser();
const pageErrors: string[] = [];

/** Somebody in the workbench. What they do and see there, and in the site it shows. */
async function person(owner: string, options: BrowserContextOptions = {}) {
  const headers = { "x-mirror-e2e-owner": owner };
  // A browser that just died may still be in the way of the next one.
  const { sid } = await waitFor(
    `a session for ${owner}`,
    async () => {
      const answer = await fetch(`${gateway.origin}/api/client/session`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ clientKey: randomUUID(), account: "default" }),
      });
      if (!answer.ok) throw new Error(await answer.text());
      return (await answer.json()) as { sid: string };
    },
    { timeoutMs: 60_000, pollMs: 500 },
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    extraHTTPHeaders: headers,
    ...options,
  });
  context.setDefaultTimeout(30_000);
  // Who a person is; a WebSocket sends no extra headers.
  await context.addInitScript((name) => {
    if (window !== top) return;
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const address = new URL(url, location.href);
        address.searchParams.set("e2e-owner", name);
        super(address, protocols);
      }
    };
  }, owner);
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(`${owner}: ${error.message}`));
  /** Every request this workbench was asked to answer. */
  const asks: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const message = JSON.parse(payload) as Down;
      if (message.t === "passkey-ask") asks.push(message.id);
    }),
  );
  const remote = page.frameLocator("#mirror-host iframe >> visible=true");
  const card = page.locator("#passkey-card");
  const press = (target: Locator) => (options.hasTouch ? target.tap() : target.click());
  const me = {
    page,
    card,
    asks,
    remote,
    press,
    async visit() {
      await page.goto(`${gateway.origin}/?sid=${sid}`);
      await page.locator('#mirror-host[data-input-ready="true"]').waitFor();
      await me.reads("Welcome");
    },
    /** In the site, as the workbench shows it. */
    async follow(link: "Shop" | "News" | "News in a new tab" | "Partner") {
      await press(remote.getByRole("link", { name: link, exact: true }));
      await me.reads(link === "Shop" ? "Welcome" : "Nothing new");
    },
    button: (name: string) => press(remote.getByRole("button", { name, exact: true })),
    reads: (text: string) => remote.getByText(text, { exact: true }).waitFor(),
    /** On the card. */
    answer: (name: string) => press(card.getByRole("button", { name, exact: true })),
    noCard: () => card.waitFor({ state: "detached" }),
    leave: () => context.close(),
  };
  return me;
}

let heard = 0;
/** How the next request ended, as the site's server hears of it. */
const outcome = (): Promise<Outcome> =>
  waitFor("the site to hear", () => site.outcomes[heard] && site.outcomes[heard++], {
    timeoutMs: 30_000,
    pollMs: 20,
  });
const accepted = async () => {
  const { passkey, topOrigin, error } = await outcome();
  assert.equal(error, undefined);
  return { passkey, topOrigin };
};
const refused = async (name: string) => {
  const { error, ms } = await outcome();
  assert.equal(error?.split(":")[0], name);
  return ms;
};
const saved = async () => {
  const answer = await fetch(`${gateway.origin}/api/accounts/default/passkeys`, {
    headers: { "x-mirror-e2e-owner": "ada" },
  });
  return ((await answer.json()) as { passkeys: SavedPasskey[] }).passkeys;
};
/** Sooner than anybody could have answered, or any time ran out. */
const AT_ONCE_MS = 2_000;
const SAVE = "保存到「默认账号」";
const USE = `用「${ACCOUNT}」登录`;

let failure: unknown;
try {
  await gateway.ready(60_000);
  let ada = await person("ada");
  await ada.visit();
  // All that a page sees of it (docs/security.md): an authenticator, no autofill and no extension.
  await ada.reads('[true,true,false,false,"undefined"]');

  // ---------------------------------------------------------------- made, and signed in with
  await ada.button("Create a passkey");
  await ada.card.getByText(`${new URL(site.origin).host} 想创建通行密钥`).waitFor();
  await ada.card.getByText(`账号：${ACCOUNT}`).waitFor();
  await ada.reads("Waiting");
  await ada.answer(SAVE);
  const { passkey } = await accepted();
  await ada.reads("Passkey created");
  await ada.noCard();
  assert.deepEqual(
    (await saved()).map(({ id, site, name }) => ({ id, site, name })),
    [{ id: passkey, site: "localhost", name: ACCOUNT }],
  );
  const signIn = async (who: typeof ada) => {
    await who.button("Sign in");
    await who.answer(USE);
    assert.deepEqual(await accepted(), { passkey, topOrigin: undefined });
    await who.reads(`Signed in as ${ACCOUNT}`);
    await who.noCard();
  };
  await signIn(ada);
  await ada.button("Create a passkey");
  await ada.answer(SAVE);
  await refused("InvalidStateError");
  passed("the site gets a passkey kept for the profile, once, and signs the person in with it");

  await ada.follow("Partner");
  await ada.press(ada.remote.frameLocator("iframe").getByRole("button", { name: "Sign in" }));
  await ada.answer(USE);
  assert.deepEqual(await accepted(), { passkey, topOrigin: site.elsewhere });
  await ada.follow("Shop");
  passed("so does its frame in another site, and it hears of that site");

  // ---------------------------------------------------------------- what else ends a request
  await ada.button("Sign in");
  await ada.answer("取消");
  await refused("NotAllowedError");
  await ada.reads("No passkey: NotAllowedError");
  await ada.button("Sign in");
  await ada.card.waitFor();
  await ada.button("Stop waiting");
  await refused("AbortError");
  await ada.reads("No passkey: AbortError");
  await ada.noCard();
  await ada.button("Sign in");
  await ada.card.waitFor();
  await ada.follow("News");
  await ada.noCard();
  await ada.follow("Shop");
  // The page may still have heard no on its way out.
  if (heard < site.outcomes.length) await refused("NotAllowedError");
  // A page nobody looks at asks in vain.
  await ada.follow("News in a new tab");
  const before = ada.asks.length;
  assert.equal(site.push(), 1);
  assert.ok((await refused("NotAllowedError")) < AT_ONCE_MS);
  assert.equal(ada.asks.length, before);
  await ada.page.getByRole("button", { name: "Close News" }).click();
  await ada.reads("No passkey: NotAllowedError");
  passed("取消, the page itself, a navigation and a tab in the background end a request");

  await ada.button("Sign in");
  await ada.card.waitFor();
  await ada.page.reload();
  await ada.answer(USE);
  assert.equal((await accepted()).passkey, passkey);
  assert.equal(ada.asks.at(-1), ada.asks.at(-2));
  passed("a workbench that comes back gets its card again");

  // ---------------------------------------------------------------- two sessions, one browser
  await ada.follow("News");
  const ofAda = ada.asks.length;
  const phone = await person("bob", devices["Pixel 7"]);
  await phone.visit();
  await phone.button("Sign in");
  await phone.card.waitFor();
  await screenshot(phone.page, "passkey-phone.png");
  // Its card fits, and a finger finds the buttons.
  const { width, height } = phone.page.viewportSize()!;
  for (const part of [phone.card, ...(await phone.card.getByRole("button").all())]) {
    const box = (await part.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0, JSON.stringify(box));
    assert.ok(box.y + box.height <= height && box.height >= 36, JSON.stringify(box));
  }
  await phone.answer(USE);
  assert.equal((await accepted()).passkey, passkey);
  assert.equal(ada.asks.length, ofAda);
  await phone.follow("News");
  await ada.follow("Shop");
  await signIn(ada);
  assert.equal(phone.asks.length, 1);
  passed("of two sessions on one browser only the one that shows the site is asked, also a phone");

  // ---------------------------------------------------------------- nobody there
  await ada.leave();
  await phone.leave();
  assert.equal(site.push(), 1);
  assert.ok((await refused("NotAllowedError")) < AT_ONCE_MS);
  passed("with nobody in the workbench a site hears no at once");

  execFileSync("pkill", ["-KILL", "-o", "-f", "--", `--user-data-dir=${temp}`]);
  ada = await person("ada");
  await ada.visit();
  await signIn(ada);
  passed("the passkey is still there after the remote browser died and started again");

  // ---------------------------------------------------------------- looked after, and deleted
  const { page } = ada;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("菜单").click();
  await button("浏览器配置").click();
  await button("管理「默认账号」").click();
  await button("通行密钥").click();
  await button(`删除 localhost 的「${ACCOUNT}」`).click();
  await page.locator(".confirm-dialog .confirm-accept").click();
  await page.getByText("还没有通行密钥").waitFor();
  assert.deepEqual(await saved(), []);
  await button("返回会话").click();
  await ada.button("Sign in");
  await ada.card.getByText("「默认账号」里没有能用的通行密钥").waitFor();
  await ada.answer("知道了");
  await refused("NotAllowedError");
  passed("the profile's list shows it, and what is deleted there is offered no more");

  assert.equal(heard, site.outcomes.length);
  assert.deepEqual(pageErrors, []);
} catch (error) {
  failure = error;
  for (const [n, context] of browser.contexts().entries())
    await screenshot(context.pages()[0], `passkey-failure-${n}.png`).catch(() => undefined);
} finally {
  clearTimeout(timer);
  await browser.close();
  await gateway.stop();
  site.close();
}
if (failure) {
  console.error(gateway.logs());
  throw failure;
}
process.exit(0);
