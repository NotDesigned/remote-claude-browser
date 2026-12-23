// Passkeys end to end: a site in the remote browser asks for one, a person answers in the workbench
// and the site checks what it gets. Everything is real but for the site (lib/relying-party.mts), its
// HTTPS names (lib/https-front.mts) and the person's fingerprint, which CDP's virtual authenticator
// stands in for: a gateway of its own with its Chromium, the built workbench in a second Chrome.
//
// DEVICE_CHROME_PATH is that second Chrome, the person's own, by default the same as the remote one
// (CHROME_PATH). Version 149 or older, or 161 or newer: those between take the policy that lets the
// workbench use the person's passkeys only on a managed computer. The policy is set by the command
// the workbench shows: inside bwrap, or for real on GitHub's runner, which is thrown away.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, devices, type Browser, type BrowserContextOptions } from "playwright";
import type { Down, SavedPasskey } from "../packages/protocol/src/index";
import { screenshot } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { pretendBrowser } from "./lib/fake-session.mjs";
import { httpsFront } from "./lib/https-front.mts";
import { ACCOUNT, relyingParty, type Outcome } from "./lib/relying-party.mts";
import { waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(270_000);
const passed = (what: string) => console.log(`ok  ${what}`);

// ------------------------------------------------------------------ the person's own Chrome
const deviceChrome = process.env.DEVICE_CHROME_PATH || chromePath();
const deviceVersion = execFileSync(deviceChrome, ["--version"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
}).trim();
const major = Number(/ (\d+)\./.exec(deviceVersion)![1]);
if (major > 149 && major < 161)
  throw new Error(
    `${deviceVersion} takes the policy only on a managed computer: name another in DEVICE_CHROME_PATH`,
  );
/** Chrome for Testing is no browser of a person's: it reads its policies elsewhere. */
const branded = !deviceVersion.includes("for Testing");

const WORKBENCH = "https://workbench.test";
const SHOP = "https://id.shop.test";
/** Its passkeys are another site's, which names it in a list (WebAuthn's related origins). */
const CLUB = "https://club.test";
const temp = await mkdtemp(join(tmpdir(), "passkey-smoke-"));
const site = await relyingParty(SHOP, "shop.test", "https://news.test");
const club = await relyingParty(CLUB, "accounts.family.test", SHOP);
/** The sites, as only the profile's exit may reach them. */
const abroad = await httpsFront({
  "id.shop.test": site.port,
  "news.test": site.port,
  "club.test": club.port,
  "accounts.family.test": club.port,
});
const script = async (name: string, line: string): Promise<string> => {
  await writeFile(join(temp, name), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  return join(temp, name);
};
const quoted = (args: string[]) => args.map((arg) => `'${arg}'`).join(" ");
const gateway = await startE2EGateway({
  temp,
  publicOrigin: WORKBENCH,
  password: "passkey-smoke-only",
  env: {
    CHROME_PATH: await script(
      "remote-chrome",
      `exec ${quoted([chromePath(), ...abroad.chromeArgs])} "$@"`,
    ),
    CHROME_HEADFUL: "0",
    MIRROR_DISABLE_RTC: "1",
    MIRROR_START_URL: `${SHOP}/`,
    MIRROR_IDLE_GRACE_MS: "600000",
  },
});
const ownerOf = (cookies = "") => /person=(\w+)/.exec(cookies)?.[1] ?? "nobody";
/** What the person's own address leads to. */
const home = await httpsFront(
  { "workbench.test": Number(new URL(gateway.origin).port) },
  // Who a person is, which the gateway's E2E mode reads in a header.
  ({ headers }) => ({ "x-mirror-e2e-owner": ownerOf(headers.cookie) }),
);
const browsers: Browser[] = [];
const startDevice = async (executablePath: string): Promise<Browser> => {
  const browser = await chromium.launch({ executablePath, args: home.chromeArgs });
  browsers.push(browser);
  return browser;
};

/** The person's Chrome after they ran the command and started it again. */
async function allowedChrome(command: string): Promise<string> {
  const own = branded ? "/etc/opt/chrome" : "/etc/opt/chrome_for_testing";
  const policy = command.replaceAll("/etc/opt/chrome", own);
  if (process.env.GITHUB_ACTIONS) {
    execFileSync("bash", ["-c", policy]);
    return deviceChrome;
  }
  const etc = join(temp, "etc-opt");
  const root = join(temp, "root");
  await mkdir(etc);
  await mkdir(root);
  await script("root/sudo", 'exec "$@"');
  const bwrap = ["bwrap", "--dev-bind", "/", "/", "--die-with-parent"];
  const [shell, ...args] = [...bwrap, "--bind", etc, "/etc/opt", "bash", "-c", policy];
  execFileSync(shell!, args, { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  return script(
    "allowed-chrome",
    `exec ${quoted([...bwrap, "--ro-bind", etc, "/etc/opt", deviceChrome])} "$@"`,
  );
}

// ------------------------------------------------------------------ people
const headersOf = (owner: string) => ({ "x-mirror-e2e-owner": owner });
const pageErrors: string[] = [];

/** Somebody in the workbench. What they do and see there, and in the site it shows. */
async function person(browser: Browser, owner: string, options: BrowserContextOptions = {}) {
  // A browser that just died may still be in the way of the next one.
  const { sid } = await waitFor(
    `a session for ${owner}`,
    async () => {
      const answer = await fetch(`${gateway.origin}/api/client/session`, {
        method: "POST",
        headers: { ...headersOf(owner), "content-type": "application/json" },
        body: JSON.stringify({ clientKey: randomUUID(), account: "default" }),
      });
      if (!answer.ok) throw new Error(await answer.text());
      return (await answer.json()) as { sid: string };
    },
    { timeoutMs: 60_000, pollMs: 500 },
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ["clipboard-read", "clipboard-write"],
    ...options,
  });
  context.setDefaultTimeout(30_000);
  await context.addCookies([{ name: "person", value: owner, url: WORKBENCH }]);
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(`${owner}: ${error.message}`));
  const asks: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const message = JSON.parse(payload) as Down;
      if (message.t === "passkey-ask") asks.push(message.id);
    }),
  );
  // The authenticator of this device; it always finds its person there and verified.
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  });
  const remote = page.frameLocator("#mirror-host iframe >> visible=true");
  const card = page.locator("#passkey-card");
  const press = (target: ReturnType<typeof page.locator>) =>
    options.hasTouch ? target.tap() : target.click();
  const me = {
    page,
    card,
    /** Every request this workbench was asked to answer. */
    asks,
    async visit() {
      await page.goto(`${WORKBENCH}/?sid=${sid}`);
      await page.locator('#mirror-host[data-input-ready="true"]').waitFor();
      await me.reads("Welcome");
    },
    /** In the site, as the workbench shows it. */
    press(name: string) {
      const named = { name, exact: true };
      return press(remote.getByRole("button", named).or(remote.getByRole("link", named)));
    },
    reads: (text: string) => remote.getByText(text, { exact: true }).waitFor(),
    /** On the card. */
    async answer(name: string) {
      await press(card.getByRole("button", { name, exact: true }));
    },
    noCard: () => card.waitFor({ state: "detached" }),
    ownPasskeys: async () =>
      (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
    leave: () => context.close(),
  };
  return me;
}

let heard = 0;
/** How the next request ended, as the site's server hears of it. */
const outcome = (): Promise<Outcome> =>
  waitFor("the site to hear", () => site.outcomes[heard] && site.outcomes[heard++]!, {
    timeoutMs: 30_000,
    pollMs: 20,
  });
const accepted = async () => {
  const { passkey, error } = await outcome();
  assert.equal(error, undefined);
  return passkey!;
};
const refused = async (name: string) => {
  const { error, ms } = await outcome();
  assert.equal(error?.split(":")[0], name);
  return ms;
};
const saved = async () => {
  const answer = await fetch(`${gateway.origin}/api/accounts/default/passkeys`, {
    headers: headersOf("ada"),
  });
  return ((await answer.json()) as { passkeys: SavedPasskey[] }).passkeys;
};
/** Sooner than anybody could have answered, or any time ran out. */
const AT_ONCE_MS = 2_000;

let failure: unknown;
try {
  await gateway.ready(60_000);

  // ---------------------------------------------------------------- a Chrome not allowed yet
  const plain = await startDevice(deviceChrome);
  let ada = await person(plain, "ada");
  await ada.visit();
  if (!branded) await pretendBrowser(ada.page, "Google Chrome", "Linux");
  await ada.press("Create a passkey");
  await ada.card.getByText("id.shop.test 想创建通行密钥").waitFor();
  await ada.card.getByText(`账号：${ACCOUNT}`).waitFor();
  await ada.reads("Waiting");
  await ada.answer("用这台设备");
  await ada.card.getByRole("alert").getByText("这个浏览器还没允许").waitFor();
  await ada.answer("复制命令");
  const command = await ada.card.locator(".command").innerText();
  assert.equal(await ada.page.evaluate(() => navigator.clipboard.readText()), command);
  assert.ok(command.includes(`["${WORKBENCH}"]`), command);
  await screenshot(ada.page, "passkey-command.png");
  assert.deepEqual(await ada.ownPasskeys(), []);
  assert.equal(site.outcomes.length, 0);
  passed("a Chrome without the policy says so and shows the command, and the site still waits");

  // ---------------------------------------------------------------- kept for the profile
  await ada.answer("保存到「默认账号」");
  const kept = await accepted();
  await ada.reads("Passkey created");
  await ada.noCard();
  assert.deepEqual(
    (await saved()).map(({ id, site, name }) => ({ id, site, name })),
    [{ id: kept.id, site: "shop.test", name: ACCOUNT }],
  );
  type Person = typeof ada;
  const signIn = async (who: Person) => {
    await who.press("Sign in");
    await who.answer(`用「${ACCOUNT}」登录`);
    assert.equal((await accepted()).id, kept.id);
    await who.reads(`Signed in as ${ACCOUNT}`);
    await who.noCard();
  };
  await signIn(ada);
  passed("the site gets a passkey kept for the profile, and the person signs in with it");

  // ---------------------------------------------------------------- what else ends a request
  await ada.press("Sign in");
  await ada.answer("取消");
  await refused("NotAllowedError");
  await ada.reads("No passkey: NotAllowedError");
  await ada.press("Sign in");
  await ada.card.waitFor();
  await ada.press("Stop waiting");
  await refused("AbortError");
  await ada.reads("No passkey: AbortError");
  await ada.noCard();
  await ada.press("Sign in");
  await ada.card.waitFor();
  await ada.press("News");
  await ada.noCard();
  await ada.reads("Nothing new");
  await ada.press("Shop");
  await ada.reads("Welcome");
  // The page may still have heard no on its way out.
  if (heard < site.outcomes.length) await refused("NotAllowedError");
  // A page nobody looks at asks in vain.
  await ada.press("News in a new tab");
  await ada.reads("Nothing new");
  const before = ada.asks.length;
  assert.equal(site.push(), 1);
  assert.ok((await refused("NotAllowedError")) < AT_ONCE_MS);
  assert.equal(ada.asks.length, before);
  await ada.page.getByRole("button", { name: "Close News" }).click();
  await ada.reads("No passkey: NotAllowedError");
  await signIn(ada);
  passed("取消, the page itself, a navigation and a tab in the background end a request");

  // ---------------------------------------------------------------- two sessions, one browser
  await ada.press("News");
  await ada.reads("Nothing new");
  const ofAda = ada.asks.length;
  const phone = await person(plain, "bob", devices["Pixel 7"]);
  await phone.visit();
  await phone.press("Create a passkey");
  await phone.card.waitFor();
  await screenshot(phone.page, "passkey-phone.png");
  // A phone has no command to run and no policy; its card fits, and a finger finds its buttons.
  const buttons = phone.card.getByRole("button");
  assert.deepEqual(await buttons.allInnerTexts(), ["保存到「默认账号」", "取消"]);
  const { width, height } = phone.page.viewportSize()!;
  for (const part of [phone.card, ...(await buttons.all())]) {
    const box = (await part.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0, JSON.stringify(box));
    assert.ok(box.y + box.height <= height && box.height >= 36, JSON.stringify(box));
  }
  await phone.answer("取消");
  await refused("NotAllowedError");
  await signIn(phone);
  assert.equal(ada.asks.length, ofAda);
  await phone.press("News");
  await phone.reads("Nothing new");
  const ofPhone = phone.asks.length;
  assert.equal(ofPhone, 2);
  await ada.press("Shop");
  await ada.reads("Welcome");
  await signIn(ada);
  assert.equal(phone.asks.length, ofPhone);
  passed("of two sessions on one browser only the one that shows the site is asked, also a phone");

  // ---------------------------------------------------------------- nobody there
  await ada.leave();
  await phone.leave();
  assert.equal(site.push(), 1);
  assert.ok((await refused("NotAllowedError")) < AT_ONCE_MS);
  passed("with nobody in the workbench a site hears no at once");

  // ---------------------------------------------------------------- a new browser on both sides
  execFileSync("pkill", ["-KILL", "-o", "-f", "--", `--user-data-dir=${temp}`]);
  await plain.close();
  ada = await person(await startDevice(await allowedChrome(command)), "ada");
  await ada.visit();
  await signIn(ada);
  passed("the passkey is still there after the remote browser died and started again");

  // ---------------------------------------------------------------- the person's own device
  await ada.press("Create a passkey");
  await ada.answer("用这台设备");
  const own = await accepted();
  await ada.reads("Passkey created");
  await ada.noCard();
  assert.notEqual(own.id, kept.id);
  const [onDevice, ...others] = await ada.ownPasskeys();
  assert.deepEqual(others, []);
  assert.equal(onDevice!.rpId, "shop.test");
  assert.equal(Buffer.from(onDevice!.credentialId, "base64").toString("base64url"), own.id);
  assert.deepEqual(
    (await saved()).map(({ id }) => id),
    [kept.id],
  );
  await ada.press("Sign in");
  await ada.card.waitFor();
  await screenshot(ada.page, "passkey-device.png");
  await ada.answer("用这台设备");
  assert.equal((await accepted()).id, own.id);
  await ada.reads(`Signed in as ${ACCOUNT}`);
  await ada.press("Create a passkey");
  await ada.answer("用这台设备");
  await refused("InvalidStateError");
  await ada.reads("No passkey: InvalidStateError");
  passed("with the policy the site takes a passkey of the person's own device, which stays there");

  // ---------------------------------------------------------------- looked after, and deleted
  const { page } = ada;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("菜单").click();
  await button("浏览器配置").click();
  await button("管理「默认账号」").click();
  await button("通行密钥").click();
  await page.locator(".profile-detail").getByText("shop.test").waitFor();
  await button(`删除 shop.test 的「${ACCOUNT}」`).click();
  await page.locator(".confirm-dialog .confirm-accept").click();
  await page.getByText("还没有通行密钥").waitFor();
  assert.deepEqual(await saved(), []);
  await button("返回会话").click();
  await ada.press("Sign in");
  await ada.card.getByText("「默认账号」里没有能用的通行密钥").waitFor();
  await ada.answer("取消");
  await refused("NotAllowedError");
  passed("the profile's list shows it, and what is deleted there is offered no more");

  // ---------------------------------------------------------------- a passkey of another site's
  await ada.page.getByLabel("Address").fill(CLUB);
  await ada.page.keyboard.press("Enter");
  await ada.reads("Welcome");
  await ada.press("Create a passkey");
  await ada.card.waitFor();
  assert.deepEqual(await ada.card.getByRole("button").allInnerTexts(), [
    "保存到「默认账号」",
    "取消",
  ]);
  await ada.answer("保存到「默认账号」");
  await ada.reads("Passkey created");
  assert.equal(club.outcomes[0]!.passkey?.id, (await saved())[0]!.id);
  passed("a site that uses another site's passkeys is offered the profile, not the device");

  assert.equal(heard, site.outcomes.length);
  assert.deepEqual(pageErrors, []);
  // Asked for such a passkey, or without the policy, Chrome fetches the other site's list from the
  // person's own address, not the profile's exit.
  assert.deepEqual(
    home.astray.filter((asked) => asked.split("/")[0]!.endsWith(".test")),
    [],
  );
  passed("the person's own browser went to no site but the workbench");
} catch (error) {
  failure = error;
} finally {
  clearTimeout(timer);
  if (failure)
    for (const [n, context] of browsers.flatMap((browser) => browser.contexts()).entries())
      await screenshot(context.pages()[0], `passkey-failure-${n}.png`).catch(() => undefined);
  await Promise.allSettled(browsers.map((browser) => browser.close()));
  await gateway.stop();
  abroad.close();
  home.close();
  site.close();
  club.close();
}
if (failure) {
  console.error(gateway.logs());
  throw failure;
}
process.exit(0);
