// Local fixture only: checks the assembled viewer without using a website account.
import assert from "node:assert/strict";
import { screenshot } from "./lib/artifacts.mjs";
import { launchBrowser } from "./lib/chrome.mjs";
import { confirmDialogs } from "./confirm-dialog.mjs";
import { fakeNetwork } from "./lib/fake-network.mjs";
import { fakeProfiles, profile } from "./lib/fake-profiles.mjs";
import { READER, startWorkbench } from "./lib/workbench.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const network = fakeNetwork({
  proxies: [
    { id: "proxy-shared", name: "共享出口", visibility: "shared", ownerId: READER.id },
    { id: "proxy-private", name: "私有出口", visibility: "private", ownerId: READER.id },
  ],
});
const profiles = fakeProfiles({
  accounts: [
    profile("default", "默认配置", { platform: "linux", browserEngine: "chromium" }),
    profile("p-0123456789", "工作", {
      running: true,
      sessions: 1,
      onlineSessions: 1,
      signedIn: true,
      proxyId: "proxy-private",
    }),
  ],
  proxies: network.proxies,
  defaultPlatform: "macos",
  passkeys: ["claude.ai", "example.com"].map((site, index) => ({
    profile: "p-0123456789",
    id: String(index).repeat(43),
    site,
    name: "studio@example.com",
    createdAt: Date.UTC(2026, 11, 20 + index),
  })),
});
const {
  accounts,
  admissions,
  creations,
  defaultChanges,
  deletions,
  platformChanges,
  proxyChanges,
  renames,
  switches,
} = profiles;
const engine = process.env.PROFILE_PICKER_BROWSER ?? "chromium";
const FAILED_CHECK = { status: "error", error: "代理连接失败，请检查节点" };
const errors = [];

async function openCardMenu(page, name, touch = false) {
  const trigger = page.getByRole("button", { name: `管理「${name}」`, exact: true });
  if (touch) await trigger.tap();
  else await trigger.click();
}

const exitWarningChecks = [];
async function checkExitHealth(page, touch = false) {
  const account = accounts.find((item) => item.id === "p-0123456789");
  const before = admissions.length;
  const press = (button) => (touch ? button.tap() : button.click());
  for (const failed of [true, false]) {
    profiles.exitHealth = ({ running }) =>
      failed
        ? FAILED_CHECK
        : {
            status: "healthy",
            exitIp: "203.0.113.20",
            timeZone: "Asia/Tokyo",
            browserTimeZone: running ? "America/New_York" : undefined,
          };
    await openCardMenu(page, account.name, touch);
    await press(page.getByRole("button", { name: "检查出口", exact: true }));
    const detail = page.locator(".profile-exit-health");
    if (failed) await detail.getByText("代理连接失败，请检查节点", { exact: true }).waitFor();
    else {
      await detail.getByText("203.0.113.20", { exact: true }).waitFor();
      if (account.running) await detail.getByText(/出口时区已变化/).waitFor();
    }
    await press(detail.getByRole("button", { name: "关闭详情", exact: true }));
    await detail.waitFor({ state: "hidden" });
  }
  assert.equal(admissions.length, before, "exit checks must not allocate browser sessions");
}
/** What sites saved in a configuration: listed, and each deleted only after a question. */
async function checkPasskeys(page, touch = false) {
  const press = (button) => (touch ? button.tap() : button.click());
  const confirms = await confirmDialogs(page);
  const open = async (name) => {
    await openCardMenu(page, name, touch);
    await press(page.getByRole("button", { name: "通行密钥", exact: true }));
    return page.getByRole("region", { name: "通行密钥", exact: true });
  };
  const close = async (detail) => {
    await press(detail.getByRole("button", { name: "关闭详情", exact: true }));
    await detail.waitFor({ state: "hidden" });
  };
  const none = await open("默认配置");
  await none.getByText("还没有通行密钥").waitFor();
  await close(none);
  const [first] = profiles.passkeys;
  const left = profiles.passkeys.length;
  const list = await open("工作");
  const remove = list.getByRole("button", {
    name: `删除 ${first.site} 的「${first.name}」`,
    exact: true,
  });
  await remove.waitFor();
  assert.equal(await list.getByRole("listitem").count(), left);
  for (const accept of [false, true]) {
    confirms.once((dialog) => (accept ? dialog.accept() : dialog.dismiss()));
    const shown = confirms.messages.length;
    await press(remove);
    await confirms.waitForCount(shown + 1);
    assert.match(confirms.messages.at(-1), new RegExp(`删除 ${first.site} 的通行密钥`));
    if (accept) await remove.waitFor({ state: "detached" });
    else assert.equal(await remove.isVisible(), true);
    assert.equal(profiles.passkeys.length, left - Number(accept));
  }
  await close(list);
}
/** Installed and removed again, each after a word on what that means. */
async function checkClaudeExtension(page, touch = false) {
  const { claudeExtensionChanges } = profiles;
  const press = (button) => (touch ? button.tap() : button.click());
  const confirms = await confirmDialogs(page);
  const before = claudeExtensionChanges.length;
  for (const [verb, says, enabled] of [
    ["安装", /所有已登录的网站.*每个使用这个配置的人.*网站能看出装了它/s, true],
    ["移除", /数据会一起删除/, false],
  ])
    for (const accept of [false, true]) {
      confirms.once((dialog) => (accept ? dialog.accept() : dialog.dismiss()));
      const shown = confirms.messages.length;
      await openCardMenu(page, "工作", touch);
      await press(page.getByRole("button", { name: `${verb} Claude 扩展`, exact: true }));
      await confirms.waitForCount(shown + 1);
      assert.match(confirms.messages.at(-1), says);
      assert.match(confirms.messages.at(-1), /所有设备上打开的页面/);
      if (!accept) continue;
      for (const until = Date.now() + 5_000; Date.now() < until; await page.waitForTimeout(20))
        if (claudeExtensionChanges.at(-1)?.enabled === enabled) break;
      assert.deepEqual(claudeExtensionChanges.at(-1), { id: "p-0123456789", enabled });
      // The menu offers the other thing once the list is read again.
      await openCardMenu(page, "工作", touch);
      const other = enabled ? "移除" : "安装";
      await page.getByRole("button", { name: `${other} Claude 扩展`, exact: true }).waitFor();
      await page.keyboard.press("Escape");
    }
  assert.equal(claudeExtensionChanges.length, before + 2);
}
async function checkExitWarnings(page, touch = false) {
  const account = accounts.find((entry) => entry.id === "p-0123456789");
  const original = { ...account };
  const messages = [];
  let accept = false;
  const onDialog = (dialog) => {
    messages.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  };
  const confirms = await confirmDialogs(page);
  confirms.on(onDialog);
  const editor = page.locator("form.profile-proxy-editor");
  const select = page.getByLabel(`「${account.name}」的网络出口`, { exact: true });
  const press = (button) => (touch ? button.tap() : button.click());
  async function edit(value) {
    await openCardMenu(page, account.name, touch);
    await press(page.getByRole("button", { name: "设置出口", exact: true }));
    await select.selectOption(value);
  }
  async function save({ confirm, proceed, patch, previous, next, running = false }) {
    accept = proceed;
    const before = { dialogs: messages.length, patches: proxyChanges.length };
    const response = patch
      ? page.waitForResponse(
          (value) =>
            value.request().method() === "PATCH" &&
            new URL(value.url()).pathname === `/api/accounts/${account.id}/proxy`,
        )
      : null;
    const shownBefore = confirms.messages.length;
    await press(page.getByRole("button", { name: "保存出口", exact: true }));
    if (confirm) await confirms.waitForCount(shownBefore + 1);
    if (response) await response;
    assert.equal(
      messages.length,
      before.dialogs + Number(confirm),
      "one confirmation per actual bound-exit change",
    );
    if (confirm) {
      const message = messages.at(-1);
      assert.ok(message.includes(`「${previous}」`) && message.includes(`「${next}」`));
      assert.ok(
        message.includes(
          "频繁更换账号的出口 IP 可能触发平台风控，要求重新验证或限制账号。请确认你了解影响并希望继续。",
        ),
      );
      assert.equal(message.includes("关闭该配置在所有设备上打开的页面"), running);
    }
    assert.equal(proxyChanges.length, before.patches + Number(patch));
    if (confirm && !proceed) assert.equal(await editor.isVisible(), true);
    else await editor.waitFor({ state: "hidden" });
  }
  try {
    account.running = false;
    account.signedIn = false;
    await page.reload();
    await edit("proxy-shared");
    await save({
      confirm: true,
      proceed: false,
      patch: false,
      previous: "私有出口",
      next: "共享出口",
    });
    assert.equal(account.proxyId, "proxy-private");
    assert.equal(
      await select.inputValue(),
      "proxy-shared",
      "cancel keeps the open editor and proposed selection",
    );
    await save({
      confirm: true,
      proceed: true,
      patch: true,
      previous: "私有出口",
      next: "共享出口",
    });
    assert.equal(account.proxyId, "proxy-shared");
    await edit("proxy-shared");
    const url = page.url();
    let navigations = 0;
    const navigated = (frame) => {
      if (frame === page.mainFrame()) navigations++;
    };
    page.on("framenavigated", navigated);
    await save({ confirm: false, proceed: true, patch: false });
    page.off("framenavigated", navigated);
    assert.equal(navigations, 0, "same-node save must not reload");
    assert.equal(page.url(), url);
    await edit("");
    await save({
      confirm: true,
      proceed: true,
      patch: true,
      previous: "共享出口",
      next: "未选择出口（禁止打开）",
    });
    assert.equal(account.proxyId, null);
    await edit("proxy-private");
    await save({ confirm: false, proceed: true, patch: true });
    assert.equal(
      account.proxyId,
      "proxy-private",
      "first assignment has no IP-change confirmation",
    );
    account.running = true;
    await page.reload();
    await edit("proxy-shared");
    await save({
      confirm: true,
      proceed: false,
      patch: false,
      previous: "私有出口",
      next: "共享出口",
      running: true,
    });
    assert.equal(account.proxyId, "proxy-private");
    await save({
      confirm: true,
      proceed: true,
      patch: true,
      previous: "私有出口",
      next: "共享出口",
      running: true,
    });
    assert.equal(account.proxyId, "proxy-shared");
    exitWarningChecks.push({
      touch,
      stoppedAndSignedOutWarned: true,
      runningWarningCombined: true,
      cancelledBindingUnchanged: true,
      sameNodeNoRequestOrReload: true,
      clearingWarned: true,
      firstBindingNoWarning: true,
    });
  } finally {
    confirms.off(onDialog);
    Object.assign(account, original);
    await page.reload();
    await page.getByRole("heading", { name: "选择浏览器配置" }).waitFor();
  }
}

async function checkPlatformSelection(page, touch = false) {
  const account = accounts.find((entry) => entry.id === "p-0123456789");
  const original = { ...account };
  const beforeAdmissions = admissions.length;
  const press = (button) => (touch ? button.tap() : button.click());
  const editor = page.locator("form.profile-platform-editor");
  const select = page.getByLabel(`「${account.name}」的系统身份`, { exact: true });
  const card = page
    .locator(".profile-card")
    .filter({ has: page.getByText(account.name, { exact: true }) });
  let confirm = false;
  const warnings = [];
  const onDialog = (dialog) => {
    warnings.push(dialog.message());
    return confirm ? dialog.accept() : dialog.dismiss();
  };
  const confirms = await confirmDialogs(page);
  confirms.on(onDialog);
  const open = async () => {
    await openCardMenu(page, account.name, touch);
    await press(page.getByRole("button", { name: "设置系统", exact: true }));
  };
  try {
    await open();
    assert.equal(await select.inputValue(), "windows");
    assert.deepEqual(await select.locator("option").allTextContents(), [
      "Mac（推荐）",
      "Windows",
      "Linux（不推荐）",
    ]);
    if (touch) {
      const layout = await select.evaluate((node) => ({
        font: parseFloat(getComputedStyle(node).fontSize),
        height: node.getBoundingClientRect().height,
        bottom: node.getBoundingClientRect().bottom,
        viewport: innerHeight,
      }));
      assert.ok(
        layout.font >= 16 && layout.height >= 44 && layout.bottom <= layout.viewport + 1,
        JSON.stringify(layout),
      );
    }
    const before = platformChanges.length;
    await select.selectOption("macos");
    const shownBefore = confirms.messages.length;
    await press(editor.getByRole("button", { name: "保存系统", exact: true }));
    await confirms.waitForCount(shownBefore + 1);
    assert.equal(platformChanges.length, before, "cancel must retain the current system");
    assert.equal(await editor.isVisible(), true);
    assert.equal(await select.inputValue(), "macos");
    assert.match(warnings[0], /Windows.*Mac/);
    assert.match(warnings[0], /所有设备上打开的页面/);
    assert.match(warnings[0], /平台风控/);
    confirm = true;
    await press(editor.getByRole("button", { name: "保存系统", exact: true }));
    await editor.waitFor({ state: "hidden" });
    await card.getByText("Mac", { exact: true }).waitFor();
    assert.deepEqual(platformChanges.at(-1), { id: account.id, platform: "macos" });
    await open();
    let navigations = 0;
    const navigated = (frame) => {
      if (frame === page.mainFrame()) navigations++;
    };
    page.on("framenavigated", navigated);
    await press(editor.getByRole("button", { name: "保存系统", exact: true }));
    await editor.waitFor({ state: "hidden" });
    page.off("framenavigated", navigated);
    assert.equal(warnings.length, 2, "same system must not require confirmation");
    assert.equal(platformChanges.length, before + 1, "same system must not send a request");
    assert.equal(navigations, 0, "same system must not reload");
    await open();
    await select.selectOption("linux");
    await press(editor.getByRole("button", { name: "保存系统", exact: true }));
    await editor.waitFor({ state: "hidden" });
    await card.getByText("Linux（不推荐）", { exact: true }).waitFor();
    assert.equal(account.platform, "linux");
    assert.equal(
      admissions.length,
      beforeAdmissions,
      "changing system must not allocate a session",
    );
  } finally {
    confirms.off(onDialog);
    Object.assign(account, original);
    await page.reload();
    await page.getByRole("heading", { name: "选择浏览器配置" }).waitFor();
  }
}

const watchdog = setTimeout(() => process.exit(124), 120_000);
let workbench;
let browser;
try {
  workbench = await startWorkbench({ services: [profiles.serve, network.serve] });
  const { origin } = workbench;
  browser = await launchBrowser(engine);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on("pageerror", (error) =>
    errors.push({ url: page.url(), message: error.message, stack: error.stack }),
  );
  await page.goto(origin);
  await page.getByRole("heading", { name: "选择浏览器配置" }).waitFor();
  assert.equal(admissions.length, 0, "choosing a configuration must not allocate a session");
  await checkExitHealth(page);
  await checkPasskeys(page);
  await checkClaudeExtension(page);
  assert.equal(await page.locator("#shell-bar").isVisible(), false);
  // What a configuration without an exit needs is beside it, in sight.
  await page.getByRole("button", { name: "为「默认配置」设置出口", exact: true }).click();
  await page.getByLabel("「默认配置」的网络出口", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("form.profile-proxy-editor").waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: /默认配置.*未登录/ }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "管理「默认配置」" }).isEnabled(), true);
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "重命名「默认配置」", exact: true }).waitFor();
  assert.equal(admissions.length, 0);
  assert.equal(switches.length, 0);
  await page.keyboard.press("Escape");
  await page.locator(".more-menu .popover").waitFor({ state: "hidden" });
  await openCardMenu(page, "默认配置");
  await page.getByRole("heading", { name: "选择浏览器配置" }).click();
  await page.locator(".more-menu .popover").waitFor({ state: "hidden" });
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "重命名「默认配置」", exact: true }).click();
  const rename = page.locator("form.profile-rename-form");
  const newName = page.getByLabel("配置新名称", { exact: true });
  assert.equal(await newName.inputValue(), "默认配置");
  await newName.fill("不保存的名字");
  await rename.getByRole("button", { name: "取消", exact: true }).click();
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "重命名「默认配置」", exact: true }).click();
  await newName.fill("Escape 取消");
  await newName.press("Escape");
  await rename.waitFor({ state: "hidden" });
  assert.equal(renames.length, 0);
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "重命名「默认配置」", exact: true }).click();
  assert.equal(await newName.getAttribute("maxlength"), "40");
  await newName.fill("   ");
  assert.equal(await rename.getByRole("button", { name: "保存", exact: true }).isEnabled(), false);
  await newName.fill("  研究   配置  ");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "管理「研究 配置」", exact: true }).waitFor();
  assert.deepEqual(renames.at(-1), { id: "default", name: "研究 配置" });
  await page.reload();
  await page.getByRole("button", { name: "管理「研究 配置」", exact: true }).waitFor();
  await openCardMenu(page, "研究 配置");
  await page.getByRole("button", { name: "重命名「研究 配置」", exact: true }).click();
  await newName.fill("失败后重试");
  await page.route("**/api/accounts/default", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "重命名暂不可用" }),
    }),
  );
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "重命名暂不可用" }).waitFor();
  assert.equal(await newName.inputValue(), "失败后重试");
  assert.equal(accounts[0].name, "研究 配置");
  await page.unroute("**/api/accounts/default");
  await newName.fill("默认配置");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "管理「默认配置」", exact: true }).waitFor();
  assert.equal(admissions.length, 0, "renaming before selection must not allocate a session");
  assert.equal(switches.length, 0, "renaming must not switch configurations");
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "设置出口", exact: true }).click();
  const defaultProxy = page.getByLabel("「默认配置」的网络出口", { exact: true });
  assert.equal(
    await defaultProxy.inputValue(),
    "",
    "an unbound profile must not select the first node",
  );
  assert.equal(
    await defaultProxy.locator('option[value=""]').textContent(),
    "未选择出口（禁止打开）",
  );
  await defaultProxy.selectOption("proxy-shared");
  await page.getByRole("button", { name: "保存出口", exact: true }).click();
  await page
    .getByRole("group", { name: "共享出口", exact: true })
    .getByRole("button", { name: /默认配置.*未登录/ })
    .waitFor();
  await page.waitForFunction(
    () => !document.querySelector('button.profile-card[data-exit-required="true"]'),
  );
  assert.equal(admissions.length, 0, "binding an exit must not open the profile");
  await checkExitWarnings(page);
  await checkPlatformSelection(page);
  await openCardMenu(page, "工作");
  await page.getByRole("button", { name: "设「工作」为默认", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "工作",
  );
  assert.equal(defaultChanges.at(-1), "p-0123456789");
  await openCardMenu(page, "工作");
  await page.getByRole("button", { name: "重命名「工作」", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "设「工作」为默认", exact: true }).count(),
    0,
  );
  assert.equal(await page.getByRole("button", { name: "删除「工作」", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await page.locator(".more-menu .popover").waitFor({ state: "hidden" });
  await page.reload();
  await page.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "工作",
  );
  assert.equal(profiles.defaultAccount, "p-0123456789");
  await openCardMenu(page, "默认配置");
  await page.getByRole("button", { name: "设「默认配置」为默认", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "默认配置",
  );
  accounts.push(profile("p-2222222222", "可删除配置"));
  await page
    .getByRole("button", { name: "管理「可删除配置」", exact: true })
    .waitFor({ timeout: 10_000 });
  const deleteConfirms = await confirmDialogs(page);
  deleteConfirms.once((dialog) => dialog.dismiss());
  await openCardMenu(page, "可删除配置");
  const shownBeforeDelete = deleteConfirms.messages.length;
  await page.getByRole("button", { name: "删除「可删除配置」", exact: true }).click();
  await deleteConfirms.waitForCount(shownBeforeDelete + 1);
  assert.equal(deletions.length, 0);
  deleteConfirms.once((dialog) => dialog.accept());
  await openCardMenu(page, "可删除配置");
  await page.getByRole("button", { name: "删除「可删除配置」", exact: true }).click();
  await page
    .getByRole("button", { name: "管理「可删除配置」", exact: true })
    .waitFor({ state: "hidden" });
  assert.deepEqual(deletions, ["p-2222222222"]);
  await page.reload();
  await page.getByRole("button", { name: "管理「默认配置」", exact: true }).waitFor();
  assert.equal(await page.getByText("可删除配置", { exact: true }).count(), 0);
  assert.equal(admissions.length, 0);
  assert.equal(switches.length, 0);
  accounts[1].email = "work@example.com";
  await page.getByText("work@example.com", { exact: true }).waitFor({ timeout: 10_000 });
  accounts[1].unavailable = true;
  accounts[1].signedIn = false;
  accounts[1].email = null;
  await page.getByText("账号不可用", { exact: true }).waitFor({ timeout: 10_000 });
  accounts[1].unavailable = false;
  accounts[1].signedIn = true;
  accounts[1].email = "work@example.com";
  await page.getByText("work@example.com", { exact: true }).waitFor({ timeout: 10_000 });
  await screenshot(page, "profile-picker-light.png");
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "深色", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await screenshot(page, "profile-picker-menu-dark.png");
  await page.keyboard.press("Escape");
  await screenshot(page, "profile-picker-dark.png");
  await page.getByRole("button", { name: "新建浏览器配置" }).click();
  await page.getByLabel("浏览器配置名称").fill("临时配置");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  const initialized = Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/accounts" &&
        new URL(response.url()).searchParams.has("sid"),
    ),
    page.waitForResponse((response) => new URL(response.url()).pathname === "/s/client-1/theme"),
  ]);
  await page.getByRole("button", { name: /工作.*work@example.com/ }).click();
  await page.waitForURL(/sid=client-1/);
  await initialized;
  assert.equal(admissions.at(-1).account, "p-0123456789");
  const key = admissions.at(-1).clientKey;
  const resumed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/client/session",
  );
  await page.reload();
  await resumed;
  await page.locator("#client-session-overlay").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".profile-picker").count(), 0);
  assert.equal(admissions.at(-1).clientKey, key);
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "浏览器配置", exact: true }).click();
  await page.getByText("当前使用", { exact: true }).waitFor();
  const beforeBack = admissions.length;
  await openCardMenu(page, "工作");
  await page.getByRole("button", { name: "重命名「工作」", exact: true }).click();
  await newName.fill("当前工作配置");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "管理「当前工作配置」", exact: true }).waitFor();
  await page.getByText("当前使用", { exact: true }).waitFor();
  assert.equal(profiles.current, "p-0123456789");
  assert.equal(admissions.length, beforeBack);
  assert.equal(switches.length, 0);
  await openCardMenu(page, "当前工作配置");
  await page.getByRole("button", { name: "重命名「当前工作配置」", exact: true }).click();
  await newName.fill("工作");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "管理「工作」", exact: true }).waitFor();
  await page.getByRole("button", { name: "返回会话", exact: true }).click();
  assert.equal(admissions.length, beforeBack);
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "浏览器配置", exact: true }).click();
  const switchDialogs = [];
  const onSwitchDialog = (dialog) => {
    switchDialogs.push(dialog.message());
    return dialog.dismiss();
  };
  const switchConfirms = await confirmDialogs(page);
  switchConfirms.on(onSwitchDialog);
  await page.route("**/api/client/session/client-1/account", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "切换暂不可用" }),
    }),
  );
  await page.getByRole("button", { name: /默认配置.*未登录/ }).click();
  await page.getByRole("alert").filter({ hasText: "切换暂不可用" }).waitFor();
  await page.waitForResponse((response) => new URL(response.url()).pathname === "/api/accounts");
  await page.waitForTimeout(100);
  assert.equal(await page.getByRole("alert").filter({ hasText: "切换暂不可用" }).isVisible(), true);
  await page.unroute("**/api/client/session/client-1/account");
  const moved = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/account"),
  );
  const switchInitialized = Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/accounts" &&
        new URL(response.url()).searchParams.has("sid"),
    ),
    page.waitForResponse((response) => new URL(response.url()).pathname === "/s/client-1/theme"),
  ]);
  await page.getByRole("button", { name: /默认配置.*未登录/ }).click();
  await moved;
  await page.locator(".profile-picker").waitFor({ state: "hidden" });
  await switchInitialized;
  assert.equal(switches.at(-1).account, "default");
  switchConfirms.off(onSwitchDialog);
  assert.deepEqual(switchDialogs, [], "opening a different configuration must not prompt");
  await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
  await page.goto(origin + "/?new=1&sid=client-1");
  await page.getByRole("heading", { name: "选择浏览器配置" }).waitFor();
  await page.route("**/api/proxies", (route) => route.fulfill({ json: { proxies: [] } }));
  await page.getByRole("button", { name: "新建浏览器配置" }).click();
  await page.getByLabel("浏览器配置名称").fill("新工作");
  const createdPlatform = page.getByLabel("系统身份", { exact: true });
  assert.equal(await createdPlatform.inputValue(), "macos");
  assert.equal(
    (await createdPlatform.locator("option").allTextContents())[0],
    "Mac（推荐）",
    "new profiles default to the recommended Mac",
  );
  const windowsHint = page.getByText("网站从连接本身（TCP", { exact: false });
  assert.equal(await windowsHint.count(), 0);
  await createdPlatform.selectOption("windows");
  await windowsHint.waitFor();
  await createdPlatform.selectOption("macos");
  await windowsHint.waitFor({ state: "detached" });
  const createSubmit = page.getByRole("button", { name: "检查并打开", exact: true });
  assert.equal(await createSubmit.isDisabled(), true);
  await page.getByRole("button", { name: "导入节点或订阅", exact: true }).click();
  const importPanel = page.getByRole("dialog", { name: "网络与接入", exact: true });
  await importPanel.waitFor();
  await importPanel.getByRole("heading", { name: "导入代理来源", exact: true }).waitFor();
  await page.unroute("**/api/proxies");
  await importPanel.getByRole("button", { name: "关闭网络与接入", exact: true }).click();
  assert.equal(
    await page.getByLabel("浏览器配置名称").inputValue(),
    "新工作",
    "opening proxy import retains the new profile draft",
  );
  await page.getByRole("button", { name: "刷新节点", exact: true }).click();
  const createdProxy = page.getByLabel("网络出口", { exact: true });
  await createdProxy.locator('option[value="proxy-private"]').waitFor({ state: "attached" });
  assert.equal(await createdProxy.inputValue(), "", "a new profile must have no selected node");
  assert.equal(await createSubmit.isDisabled(), true);
  await createdProxy.selectOption("proxy-private");
  const beforeCreate = {
    admissions: admissions.length,
    switches: switches.length,
    accounts: accounts.length,
    creations: creations.length,
    patches: proxyChanges.length,
  };
  const checked = network.exitHealth;
  network.exitHealth = () => FAILED_CHECK;
  await createSubmit.click();
  await page.getByRole("alert").filter({ hasText: "代理连接失败，请检查节点" }).waitFor();
  assert.equal(
    accounts.length,
    beforeCreate.accounts,
    "failed exit checks must not leave half-created profiles",
  );
  assert.equal(creations.length, beforeCreate.creations);
  assert.equal(admissions.length, beforeCreate.admissions);
  assert.equal(switches.length, beforeCreate.switches);
  assert.equal(await page.getByLabel("浏览器配置名称").inputValue(), "新工作");
  assert.equal(await createdProxy.inputValue(), "proxy-private");
  assert.equal(
    await createdPlatform.inputValue(),
    "macos",
    "failed exit check retains the selected system",
  );
  network.exitHealth = checked;
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/client/session" &&
      response.request().postDataJSON()?.account === "p-9876543210",
  );
  await createSubmit.click();
  await created;
  await page.waitForURL(
    (url) => url.searchParams.get("sid") === "client-1" && !url.searchParams.has("new"),
  );
  assert.equal(admissions.at(-1).account, "p-9876543210");
  assert.deepEqual(creations.at(-1), {
    name: "新工作",
    proxyId: "proxy-private",
    platform: "macos",
  });
  assert.equal(creations.length, beforeCreate.creations + 1);
  assert.equal(
    proxyChanges.length,
    beforeCreate.patches,
    "creation binds the selected exit in the same request",
  );
  assert.deepEqual(
    network.operations.filter((item) => item.type === "proxy-check").map((item) => item.id),
    ["proxy-private", "proxy-private"],
  );
  assert.notEqual(admissions.at(-1).clientKey, key);
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "浏览器配置", exact: true }).click();
  await page.getByRole("button", { name: "新建浏览器配置", exact: true }).click();
  await page.getByLabel("浏览器配置名称", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "检查并打开", exact: true }).count(), 1);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "返回会话", exact: true }).click();

  const resumeFailure = await context.newPage();
  let rejectedResumes = 0;
  await resumeFailure.route("**/api/client/session", (route) => {
    rejectedResumes++;
    return route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ code: "EXIT_REQUIRED" }),
    });
  });
  await resumeFailure.goto(origin + "/?sid=client-1");
  await resumeFailure
    .getByText("此浏览器配置还没有设置网络出口，请返回选择配置并设置出口。", { exact: true })
    .waitFor();
  await resumeFailure.getByRole("link", { name: "重新选择配置并设置出口", exact: true }).click();
  await resumeFailure.getByRole("heading", { name: "选择浏览器配置" }).waitFor();
  assert.equal(rejectedResumes, 1, "an unbound resume must not silently retry another exit");
  await resumeFailure.close();
  await context.close();

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const phone = await mobile.newPage();
  phone.on("pageerror", (error) =>
    errors.push({ url: phone.url(), message: error.message, stack: error.stack }),
  );
  await phone.route("**/api/accounts", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "配置暂不可用" }),
    }),
  );
  await phone.goto(origin);
  await phone.getByRole("alert").filter({ hasText: "配置暂不可用" }).waitFor();
  await phone.unroute("**/api/accounts");
  await phone.getByRole("button", { name: "重试", exact: true }).tap();
  await phone.getByRole("button", { name: "管理「工作」", exact: true }).waitFor();
  await checkExitWarnings(phone, true);
  await checkPlatformSelection(phone, true);
  await checkExitHealth(phone, true);
  await checkPasskeys(phone, true);
  await checkClaudeExtension(phone, true);
  accounts[1].email = "a-very-long-email-address-to-check-mobile-layout@example.com";
  await phone.getByText(accounts[1].email, { exact: true }).waitFor({ timeout: 10_000 });
  const layout = await phone.locator(".profile-picker").evaluate((node) => ({
    viewport: innerWidth,
    scroll: node.scrollWidth,
    width: node.clientWidth,
  }));
  assert.ok(layout.scroll <= layout.width + 1, JSON.stringify(layout));
  await screenshot(phone, "profile-picker-phone.png");
  const targets = await phone
    .locator(".profile-tools button")
    .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
  assert.ok(targets.every((height) => height >= 44));
  for (let i = 0; i < 5; i++) accounts.push(profile(`p-fixture-${i}`, `配置 ${i + 4}`));
  accounts[1].name = "工作配置".repeat(10);
  await phone.setViewportSize({ width: 320, height: 568 });
  await phone.getByText("配置 8", { exact: true }).waitFor({ timeout: 10_000 });
  const beforePhoneRename = { admissions: admissions.length, switches: switches.length };
  await openCardMenu(phone, "默认配置", true);
  await phone.getByRole("button", { name: "重命名「默认配置」", exact: true }).tap();
  const phoneRename = phone.locator("form.profile-rename-form");
  const phoneName = phone.getByLabel("配置新名称", { exact: true });
  await phoneName.fill("手机配置");
  const renameLayout = await phoneRename.evaluate((form) => ({
    font: parseFloat(getComputedStyle(form.querySelector("input")).fontSize),
    buttons: [...form.querySelectorAll("button")].map(
      (button) => button.getBoundingClientRect().height,
    ),
    left: form.getBoundingClientRect().left,
    right: form.getBoundingClientRect().right,
    viewport: innerWidth,
    scrollWidth: form.scrollWidth,
    clientWidth: form.clientWidth,
  }));
  assert.ok(renameLayout.font >= 16 && renameLayout.buttons.every((height) => height >= 44));
  assert.ok(renameLayout.left >= 0 && renameLayout.right <= renameLayout.viewport + 1);
  assert.ok(renameLayout.scrollWidth <= renameLayout.clientWidth + 1);
  await phoneRename.getByRole("button", { name: "保存", exact: true }).tap();
  await phone.getByRole("button", { name: "管理「手机配置」", exact: true }).waitFor();
  await phone.reload();
  await phone.getByRole("button", { name: "管理「手机配置」", exact: true }).waitFor();
  await openCardMenu(phone, "手机配置", true);
  await phone.getByRole("button", { name: "重命名「手机配置」", exact: true }).tap();
  await phoneName.fill("默认配置");
  await phoneRename.getByRole("button", { name: "保存", exact: true }).tap();
  await phone.getByRole("button", { name: "管理「默认配置」", exact: true }).waitFor();
  assert.equal(admissions.length, beforePhoneRename.admissions);
  assert.equal(switches.length, beforePhoneRename.switches);
  await openCardMenu(phone, "新工作", true);
  const menuLayout = await phone.locator(".more-menu .popover").evaluate((menu) => ({
    left: menu.getBoundingClientRect().left,
    right: menu.getBoundingClientRect().right,
    viewport: innerWidth,
    scrollWidth: menu.scrollWidth,
    clientWidth: menu.clientWidth,
    targets: [...menu.querySelectorAll("button")].map(
      (button) => button.getBoundingClientRect().height,
    ),
  }));
  assert.ok(menuLayout.left >= 0 && menuLayout.right <= menuLayout.viewport + 1);
  assert.ok(menuLayout.scrollWidth <= menuLayout.clientWidth + 1);
  assert.ok(menuLayout.targets.every((height) => height >= 44));
  await phone.getByRole("button", { name: "设「新工作」为默认", exact: true }).tap();
  await phone.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "新工作",
  );
  assert.equal(profiles.defaultAccount, "p-9876543210");
  await openCardMenu(phone, "新工作", true);
  await phone.getByRole("button", { name: "重命名「新工作」", exact: true }).waitFor();
  assert.equal(
    await phone.getByRole("button", { name: "设「新工作」为默认", exact: true }).count(),
    0,
  );
  assert.equal(await phone.getByRole("button", { name: "删除「新工作」", exact: true }).count(), 0);
  await phone.keyboard.press("Escape");
  await phone.locator(".more-menu .popover").waitFor({ state: "hidden" });
  // A press beside the menu's sheet closes it, and does not open the card dimmed under it.
  const small = phone.viewportSize();
  await phone.setViewportSize({ width: small.width, height: 1000 });
  await openCardMenu(phone, "新工作", true);
  const dimmed = await phone.locator("button.profile-card:enabled").first().boundingBox();
  const sheet = await phone.locator(".more-menu .popover").boundingBox();
  assert.ok(dimmed.y + 20 < sheet.y, "the first card stays in sight above the sheet");
  await phone.touchscreen.tap(dimmed.x + 40, dimmed.y + 20);
  await phone.locator(".more-menu .popover").waitFor({ state: "hidden" });
  await phone.waitForTimeout(300);
  assert.equal(admissions.length, beforePhoneRename.admissions);
  await phone.setViewportSize(small);
  await phone.reload();
  await phone.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "新工作",
  );
  await openCardMenu(phone, "默认配置", true);
  await phone.getByRole("button", { name: "设「默认配置」为默认", exact: true }).tap();
  await phone.waitForFunction(
    () => document.querySelector("button.profile-card .profile-name")?.textContent === "默认配置",
  );
  const beforePhoneDelete = deletions.length;
  const phoneConfirms = await confirmDialogs(phone);
  phoneConfirms.once((dialog) => dialog.dismiss());
  await openCardMenu(phone, "配置 7", true);
  const shownBeforePhoneDelete = phoneConfirms.messages.length;
  await phone.getByRole("button", { name: "删除「配置 7」", exact: true }).tap();
  await phoneConfirms.waitForCount(shownBeforePhoneDelete + 1);
  assert.equal(deletions.length, beforePhoneDelete);
  phoneConfirms.once((dialog) => dialog.accept());
  await openCardMenu(phone, "配置 7", true);
  await phone.getByRole("button", { name: "删除「配置 7」", exact: true }).tap();
  await phone
    .getByRole("button", { name: "管理「配置 7」", exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(deletions.at(-1), "p-fixture-3");
  assert.equal(admissions.length, beforePhoneRename.admissions);
  assert.equal(switches.length, beforePhoneRename.switches);
  await phone.getByRole("button", { name: "新建浏览器配置", exact: true }).tap();
  await phone.getByLabel("浏览器配置名称").fill("手机新配置");
  const phonePlatform = phone.getByLabel("系统身份", { exact: true });
  assert.equal(await phonePlatform.inputValue(), "macos");
  await phonePlatform.selectOption({ label: "Linux（不推荐）" });
  assert.equal(await phonePlatform.inputValue(), "linux");
  const inputLayout = await phone.getByLabel("浏览器配置名称").evaluate((input) => ({
    font: parseFloat(getComputedStyle(input).fontSize),
    bottom: input.getBoundingClientRect().bottom,
    viewport: innerHeight,
  }));
  assert.ok(
    inputLayout.font >= 16 && inputLayout.bottom <= inputLayout.viewport + 1,
    JSON.stringify(inputLayout),
  );
  const phoneExit = phone.getByLabel("网络出口", { exact: true });
  await phoneExit.locator('option[value="proxy-private"]').waitFor({ state: "attached" });
  assert.equal(await phoneExit.inputValue(), "");
  assert.equal(
    await phone.getByRole("button", { name: "检查并打开", exact: true }).isDisabled(),
    true,
  );
  await phoneExit.selectOption("proxy-private");
  assert.equal(
    await phone.getByRole("button", { name: "检查并打开", exact: true }).isEnabled(),
    true,
  );
  const createLayout = await phoneExit.evaluate((select) => {
    const form = select.closest("form");
    return {
      viewport: innerWidth,
      left: form.getBoundingClientRect().left,
      right: form.getBoundingClientRect().right,
      scroll: form.scrollWidth,
      width: form.clientWidth,
      selectFont: parseFloat(getComputedStyle(select).fontSize),
      controls: [...form.querySelectorAll("input,select,button")].map(
        (control) => control.getBoundingClientRect().height,
      ),
    };
  });
  assert.ok(
    createLayout.left >= 0 &&
      createLayout.right <= createLayout.viewport + 1 &&
      createLayout.scroll <= createLayout.width + 1,
    JSON.stringify(createLayout),
  );
  assert.ok(
    createLayout.selectFont >= 16 && createLayout.controls.every((height) => height >= 44),
    JSON.stringify(createLayout),
  );
  await screenshot(phone, `profile-create-${engine}-phone.png`);
  await phone.getByRole("button", { name: "取消", exact: true }).tap();
  const phoneSession = phone.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/client/session",
  );
  await phone
    .locator(".profile-card")
    .filter({ has: phone.getByText(accounts[1].email, { exact: true }) })
    .tap();
  await phoneSession;
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "浏览器配置", exact: true }).tap();
  await phone.getByText("当前使用", { exact: true }).waitFor();
  await phone.getByRole("button", { name: "返回会话", exact: true }).tap();
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "浏览器配置", exact: true }).tap();
  const phoneMoved = phone.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/account"),
  );
  await phone.getByRole("button", { name: /默认配置.*未登录/ }).tap();
  await phoneMoved;
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "浏览器配置", exact: true }).tap();
  // The list arrives after the picker opens; the screenshot is of the list, not its placeholder.
  await phone.locator("button.profile-card").first().waitFor();
  await phone.setViewportSize({ width: 844, height: 390 });
  assert.equal(
    await phone
      .locator(".profile-picker")
      .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    true,
  );
  await screenshot(phone, `exit-required-profile-picker-${engine}-phone-switch.png`);
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "退出登录", exact: true }).tap();
  await phone.waitForURL(origin + "/gate");
  assert.deepEqual([...errors, ...workbench.errors], []);
  console.log(
    JSON.stringify({
      localFixtureOnly: true,
      engine,
      dynamicEmailAndUnavailableState: true,
      noAdmissionBeforePick: true,
      chosenAccount: true,
      reloadResumes: true,
      newLoginChooses: true,
      unboundCardBlockedAndMenuUsable: true,
      noAutomaticFirstExit: true,
      createChecksBindsAndOpens: true,
      failedExitCheckPreservesDraftWithoutCreation: true,
      importEntryPreservesDraftAndRequiresExplicitChoice: true,
      shellCreateUsesUnifiedPicker: true,
      unboundResumeReturnsToPicker: true,
      exitWarningChecks,
      platformDefaultCreationAndDesktopMobileSwitching: true,
      platformChanges,
      proxyChanges,
      phoneLayout: layout,
      loadRetry: true,
      pickerLogout: true,
      menuPickerReturnAndSwitch: true,
      phoneSmallScreenAndLandscape: true,
      renameCancelEscapeSaveAndRetry: true,
      renamePersistsAfterReload: true,
      renameCurrentWithoutSwitching: true,
      phoneRenameLayout: renameLayout,
      phoneCreateLayout: createLayout,
      phoneMenuLayout: menuLayout,
      cardMenuEscapeAndOutsideClose: true,
      defaultConfigPersistsAndSortsFirst: true,
      nonDefaultDeleteCancelAndConfirm: true,
      phoneDefaultAndDeleteWithoutSwitching: true,
    }),
  );
} finally {
  await browser?.close();
  await workbench?.close();
  clearTimeout(watchdog);
}
