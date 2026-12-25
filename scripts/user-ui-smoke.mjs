// Local mock service only: exercises user management without touching any live account.
import assert from "node:assert/strict";
import { screenshot, writeArtifact } from "./lib/artifacts.mjs";
import { launchBrowser } from "./lib/chrome.mjs";
import { confirmDialogs } from "./confirm-dialog.mjs";
import { fakeNetwork } from "./lib/fake-network.mjs";
import { fakeProfiles, profile } from "./lib/fake-profiles.mjs";
import { fakeUsers } from "./lib/fake-users.mjs";
import { ADMIN as admin, READER as regular, startWorkbench } from "./lib/workbench.mjs";
const engine = process.env.USER_UI_BROWSER ?? "chromium";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const watchdog = setTimeout(() => process.exit(124), 120000);
const mailDomain = "fixture.test";
const secondMailDomain = "inbox.example.test";
const existingAddress = "existing@fixture.test";
const people = fakeUsers({
  domains: [mailDomain, secondMailDomain],
  account: { hasPassword: true, sso: { label: "使用单点登录", linked: [] } },
  sessions: [
    {
      sid: "client-1",
      label: "当前设备会话",
      profileId: "default",
      profileName: "日常",
      currentDevice: true,
      online: true,
      createdAt: 1,
    },
    {
      sid: "client-2",
      label: "手机上的会话",
      profileId: "work",
      profileName: "工作配置",
      currentDevice: false,
      online: false,
      createdAt: 2,
    },
  ],
  otherSessions: [
    {
      sid: "client-admin-test",
      label: "待结束的会话",
      profileId: "default",
      profileName: "日常",
      online: false,
      createdAt: 3,
    },
  ],
});
const { users, mailboxes, sessions: browserSessions } = people;
const profiles = fakeProfiles({
  accounts: [profile("default", "日常", { running: true, sessions: 1, onlineSessions: 1 })],
});
const checks = {};
const pageErrors = [];
/** Whether a panel, and the part of it that scrolls, fit their width. */
const fitsWidth = (panel) =>
  panel.evaluate((element) =>
    [element, ...element.querySelectorAll(".dialog-body")].every(
      (part) => part.scrollWidth <= part.clientWidth + 1,
    ),
  );
/** Enters as reader from his row, sees the line everywhere, and returns. */
async function actAsReader(page, panel, press, name) {
  const { width } = page.viewportSize();
  await press(panel.getByRole("button", { name: "以「reader」的身份进入", exact: true }));
  const bar = page.locator("#acting-bar");
  await bar.getByText("正在以 reader 的身份操作", { exact: true }).waitFor();
  // On the picker its menu stays below the line, and is the user's.
  await press(page.getByRole("button", { name: "菜单", exact: true }));
  assert.equal(await page.getByRole("button", { name: "管理后台", exact: true }).count(), 0);
  // His account, but not his sign-in: the administrator's must not become his.
  await press(page.getByRole("button", { name: "我的账号", exact: true }));
  const account = page.getByRole("dialog", { name: "我的账号", exact: true });
  await account.getByText("要由本人登录后进行").waitFor();
  assert.equal(await account.getByRole("link", { name: "绑定单点登录账号" }).count(), 0);
  await press(account.getByRole("button", { name: "关闭我的账号", exact: true }));
  await screenshot(page, `acting-picker-${name}.png`);
  await page.goto(`${workbench.origin}/?sid=client-1`);
  await page.locator("#mirror-host").waitFor();
  await bar.waitFor();
  const [line, shell] = await Promise.all([
    bar.boundingBox(),
    page.locator("#shell-bar").boundingBox(),
  ]);
  assert.ok(line.y === 0 && line.width === width && shell.y === line.height);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight),
    true,
  );
  await screenshot(page, `acting-session-${name}.png`);
  await press(bar.getByRole("button", { name: "退出", exact: true }));
  await bar.waitFor({ state: "hidden" });
  await press(page.getByRole("button", { name: "菜单", exact: true }));
  await page.getByRole("button", { name: "管理后台", exact: true }).waitFor();
}
let workbench;
let browser;
try {
  workbench = await startWorkbench({
    services: [people.serve, profiles.serve, fakeNetwork().serve],
  });
  const { origin } = workbench;
  browser = await launchBrowser(engine);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  (await confirmDialogs(page)).on((dialog) => dialog.accept());
  await page.goto(origin);
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "管理后台", exact: true }).waitFor();
  await screenshot(page, "menu-desktop.png");
  await page.getByRole("button", { name: "管理后台", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "管理后台", exact: true });
  // A form opens when asked for, one at a time, and closes with what it has done.
  assert.equal(await panel.locator("form").count(), 0);
  const edit = (name) =>
    panel.getByRole("button", { name: `编辑用户「${name}」`, exact: true }).click();
  await panel.getByRole("button", { name: "新建用户", exact: true }).click();
  await panel.getByLabel("用户名", { exact: true }).fill("fixture-reader");
  await panel.getByLabel("初始密码", { exact: true }).fill("fixture-only-password");
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/api/users") && response.request().method() === "POST",
    ),
    panel.getByRole("button", { name: "创建用户", exact: true }).click(),
  ]);
  await panel.getByText("已创建用户「fixture-reader」。", { exact: true }).waitFor();
  const createdId = [...users.values()].find((user) => user.username === "fixture-reader").id;
  assert.equal(users.get(createdId).role, "user");
  checks.adminCreate = true;
  await edit("fixture-reader");
  await panel.getByLabel("会话上限（留空不限）", { exact: true }).fill("3");
  await panel.getByRole("button", { name: "保存更改", exact: true }).click();
  await panel.getByText("更改已保存。", { exact: true }).waitFor();
  assert.equal(users.get(createdId).maxSessions, 3);
  assert.deepEqual(people.lastChange, ["maxSessions"]);
  await edit("fixture-reader");
  await panel.getByLabel("会话上限（留空不限）", { exact: true }).fill("");
  await panel.getByRole("button", { name: "保存更改", exact: true }).click();
  await panel.getByText("更改已保存。", { exact: true }).waitFor();
  assert.equal(users.get(createdId).maxSessions, null);
  checks.sessionLimitAndUnlimited = true;

  await edit("fixture-reader");
  await panel.getByText("默认 3 个", { exact: false }).waitFor();
  await panel.getByLabel("离线保留（留空用默认）", { exact: true }).fill("1");
  await panel.getByRole("button", { name: "保存更改", exact: true }).click();
  await panel.getByText("更改已保存。", { exact: true }).waitFor();
  assert.equal(users.get(createdId).keepOffline, 1);
  assert.deepEqual(people.lastChange, ["keepOffline"]);
  await panel.getByText("离线保留 1", { exact: false }).waitFor();
  await edit("fixture-reader");
  await panel.getByLabel("离线保留（留空用默认）", { exact: true }).fill("");
  await panel.getByRole("button", { name: "保存更改", exact: true }).click();
  await panel.getByText("更改已保存。", { exact: true }).waitFor();
  assert.equal(users.get(createdId).keepOffline, null);
  checks.offlineKeepAndDefault = true;

  await edit("fixture-reader");
  await panel.getByLabel("用户名", { exact: true }).fill("fixture-renamed");
  await panel.getByLabel("新密码（留空则保持）", { exact: true }).fill("fixture-new-password");
  await Promise.all([
    page.waitForResponse((response) => response.request().method() === "PATCH"),
    panel.getByRole("button", { name: "保存更改", exact: true }).click(),
  ]);
  await panel.getByText("更改已保存。", { exact: true }).waitFor();
  assert.equal(users.get(createdId).username, "fixture-renamed");
  assert.deepEqual(people.lastChange, ["password", "username"]);
  await edit("fixture-renamed");
  assert.equal(await panel.getByLabel("新密码（留空则保持）", { exact: true }).inputValue(), "");
  checks.adminRenameAndPasswordReset = true;
  await panel.getByLabel("启用账号", { exact: true }).uncheck();
  await Promise.all([
    page.waitForResponse((response) => response.request().method() === "PATCH"),
    panel.getByRole("button", { name: "保存更改", exact: true }).click(),
  ]);
  await panel
    .getByRole("listitem")
    .filter({ hasText: /fixture-renamed.*已停用/ })
    .waitFor();
  assert.equal(users.get(createdId).enabled, false);
  assert.deepEqual(
    people.lastChange,
    ["enabled"],
    "an empty reset field must not change the password",
  );
  checks.adminDisable = true;
  await panel.getByRole("button", { name: "新建用户", exact: true }).click();
  await panel.getByLabel("用户名", { exact: true }).fill("admin");
  await panel.getByLabel("初始密码", { exact: true }).fill("fixture-only-password");
  await panel.getByRole("button", { name: "创建用户", exact: true }).click();
  await panel.getByRole("alert").filter({ hasText: "用户名已存在" }).waitFor();
  checks.apiFailureFeedback = true;
  await edit("fixture-renamed");
  await Promise.all([
    page.waitForResponse((response) => response.request().method() === "DELETE"),
    panel.getByRole("button", { name: "删除用户与数据", exact: true }).click(),
  ]);
  await panel.getByText("用户及其数据已删除。", { exact: true }).waitFor();
  assert.equal(users.has(createdId), false);
  checks.adminDelete = true;
  await panel.getByRole("button", { name: "资源", exact: true }).click();
  await panel.getByText("2.0 GB / 12.0 GB", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "会话", exact: true }).click();
  await panel.getByLabel("所属用户", { exact: true }).selectOption(admin.id);
  await panel.getByText("admin · 手机上的会话", { exact: true }).waitFor();
  const ending = panel.getByRole("listitem").filter({ hasText: "待结束的会话" });
  await ending.getByRole("button", { name: "结束会话", exact: true }).click();
  await ending.waitFor({ state: "hidden" });
  assert.deepEqual(people.otherSessions, []);
  checks.adminEndSession = true;
  checks.adminOverviewAndSessionFilter = true;
  await panel.getByRole("button", { name: "用户", exact: true }).click();
  await edit("reader");
  await panel.getByLabel("已有邮箱地址", { exact: true }).fill(existingAddress);
  await panel.getByRole("button", { name: "分配地址", exact: true }).click();
  await panel.getByText(existingAddress, { exact: true }).waitFor();
  assert.equal(mailboxes.get(regular.id)[0].address, existingAddress);
  checks.adminAssignedMailbox = true;

  const persisted = await page.evaluate(() =>
    JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]),
  );
  assert.equal(/fixture-(?:only|new)-password/.test(persisted), false);
  checks.passwordNotPersisted = true;
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () =>
      document.querySelector(".profile-tools .workspace-menu-trigger") === document.activeElement,
  );
  assert.equal(
    await page
      .locator(".profile-tools .workspace-menu-trigger")
      .evaluate((element) => element === document.activeElement),
    true,
  );
  checks.modalFocusRestored = true;
  await page.getByRole("button", { name: "菜单", exact: true }).click();
  await page.getByRole("button", { name: "管理后台", exact: true }).click();
  assert.equal(await panel.getByRole("button", { name: "以「admin」的身份进入" }).count(), 0);
  await actAsReader(page, panel, (button) => button.click(), "desktop");
  checks.adminActsAsUser = true;
  await context.close();
  const mobile = await browser.newContext({
    viewport: { width: 320, height: 568 },
    isMobile: true,
    hasTouch: true,
  });
  const phone = await mobile.newPage();
  phone.on("pageerror", (error) => pageErrors.push(error.message));
  await phone.goto(origin);
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "管理后台", exact: true }).waitFor();
  await screenshot(phone, "menu-phone.png");
  await phone.getByRole("button", { name: "管理后台", exact: true }).tap();
  const phonePanel = phone.getByRole("dialog", { name: "管理后台", exact: true });
  await phonePanel.getByRole("button", { name: "新建用户", exact: true }).tap();
  await phonePanel.getByLabel("用户名", { exact: true }).fill("手机用户");
  const layout = await phonePanel.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      left: box.left,
      right: box.right,
      viewport: innerWidth,
    };
  });
  assert.ok(layout.left >= 0 && layout.right <= layout.viewport + 1);
  assert.ok(await fitsWidth(phonePanel));
  assert.equal(await phonePanel.getByLabel("用户名", { exact: true }).inputValue(), "手机用户");
  await phonePanel.getByRole("button", { name: "资源", exact: true }).tap();
  await phonePanel.getByText("2.0 GB / 12.0 GB", { exact: true }).waitFor();
  assert.ok(await fitsWidth(phonePanel));
  await screenshot(phone, `admin-resources-${engine}-phone.png`);
  await phonePanel.getByRole("button", { name: "会话", exact: true }).tap();
  await phonePanel.getByLabel("所属用户", { exact: true }).selectOption(admin.id);
  assert.ok(await fitsWidth(phonePanel));
  await phonePanel.getByRole("button", { name: "用户", exact: true }).tap();
  assert.equal(await phonePanel.getByLabel("用户名", { exact: true }).inputValue(), "手机用户");
  await phonePanel.getByRole("button", { name: "编辑用户「reader」", exact: true }).tap();
  await phonePanel.getByText(existingAddress, { exact: true }).waitFor();
  assert.ok(await fitsWidth(phonePanel));
  await phonePanel.getByRole("button", { name: "关闭管理后台", exact: true }).tap();
  checks.phoneTouchAndLayout = true;

  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "我的账号", exact: true }).tap();
  const phoneAccount = phone.getByRole("dialog", { name: "我的账号", exact: true });
  await phoneAccount.getByText("工作配置 · 休眠 · 其他设备", { exact: true }).waitFor();
  assert.ok(await fitsWidth(phoneAccount));
  await phoneAccount.getByLabel("新密码", { exact: true }).fill("fixture-mobile-password");
  await phoneAccount.getByRole("button", { name: "关闭我的账号", exact: true }).tap();
  checks.phoneAccountLayout = true;
  await phone.getByRole("button", { name: "菜单", exact: true }).tap();
  await phone.getByRole("button", { name: "管理后台", exact: true }).tap();
  assert.ok(await fitsWidth(phonePanel));
  await actAsReader(phone, phonePanel, (button) => button.tap(), "phone");
  checks.phoneAdminActsAsUser = true;
  await mobile.close();
  const ordinary = await browser.newContext();
  await ordinary.addCookies([{ name: "fixture-role", value: "user", url: origin }]);
  const reader = await ordinary.newPage();
  reader.on("pageerror", (error) => pageErrors.push(error.message));
  await reader.goto(origin);
  await reader.getByRole("button", { name: "菜单", exact: true }).click();
  await reader
    .getByRole("dialog", { name: "菜单", exact: true })
    .getByText("reader", { exact: false })
    .waitFor();
  assert.equal(await reader.getByRole("button", { name: "管理后台", exact: true }).count(), 0);
  assert.equal(await reader.evaluate(async () => (await fetch("/api/users")).status), 403);
  assert.equal(await reader.evaluate(async () => (await fetch("/api/admin/overview")).status), 403);
  checks.regularUserNoAdminEntry = true;
  await reader.getByRole("button", { name: "收件箱", exact: true }).click();
  const inbox = reader.getByRole("dialog", { name: "收件箱", exact: true });
  const chosen = (address) =>
    inbox
      .getByLabel("收件地址", { exact: true })
      .locator("option:checked", { hasText: address })
      .waitFor({ state: "attached" });
  const manage = async (action) => {
    await inbox.getByRole("button", { name: "管理收件地址", exact: true }).click();
    await inbox.getByRole("button", { name: action, exact: true }).click();
  };
  await chosen(existingAddress);
  // Escape closes the menu, not the panel it is in.
  await inbox.getByRole("button", { name: "管理收件地址", exact: true }).click();
  await reader.keyboard.press("Escape");
  await inbox.getByRole("button", { name: "删除地址", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await inbox.isVisible(), true);
  await manage("新建地址");
  const domain = inbox.getByRole("combobox", { name: "收件域名", exact: true });
  assert.equal(await domain.inputValue(), mailDomain);
  await domain.selectOption(secondMailDomain);
  await inbox.getByLabel("地址名称（选填）", { exact: true }).fill("Mixed-Case");
  const customAddress = `mixed-case@${secondMailDomain}`;
  await inbox.getByText(customAddress, { exact: true }).waitFor();
  await inbox.getByRole("button", { name: "创建地址", exact: true }).click();
  await chosen(customAddress);
  assert.equal(mailboxes.get(regular.id)[1].address, customAddress);
  await manage("新建地址");
  await domain.selectOption(mailDomain);
  await inbox.getByRole("button", { name: "创建地址", exact: true }).click();
  await chosen("amber-dawn@fixture.test");
  await manage("添加已有地址");
  const claimedAddress = `alice@${secondMailDomain}`;
  await inbox.getByLabel("已有邮箱地址", { exact: true }).fill(claimedAddress);
  await inbox.getByRole("button", { name: "发送验证码", exact: true }).click();
  const code = inbox.getByLabel("验证码", { exact: true });
  await code.fill("00000001");
  await inbox.getByRole("button", { name: "确认绑定", exact: true }).click();
  await inbox.getByRole("alert").getByText("验证码不正确").waitFor();
  await code.fill("12345678");
  await inbox.getByRole("button", { name: "确认绑定", exact: true }).click();
  await chosen(claimedAddress);
  assert.equal(mailboxes.get(regular.id).at(-1).address, claimedAddress);
  checks.existingMailboxVerification = true;
  await inbox.getByRole("button", { name: "关闭收件箱", exact: true }).click();
  checks.assignedAndSelfServiceMailboxes = true;
  await reader.getByRole("button", { name: "菜单", exact: true }).click();
  await reader.getByRole("button", { name: "我的账号", exact: true }).click();
  const account = reader.getByRole("dialog", { name: "我的账号", exact: true });
  await account.getByText("手机上的会话", { exact: true }).waitFor();
  await account.getByRole("link", { name: "绑定单点登录账号", exact: true }).waitFor();
  (await confirmDialogs(reader)).on((dialog) => dialog.accept());
  await account.getByRole("button", { name: "结束会话「手机上的会话」", exact: true }).click();
  await account
    .getByRole("button", { name: "结束会话「手机上的会话」", exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(browserSessions.length, 1);
  assert.equal(browserSessions[0].sid, "client-1");
  checks.otherDeviceSessionEnded = true;
  await account.getByLabel("当前密码", { exact: true }).fill("wrong-password");
  await account.getByLabel("新密码", { exact: true }).fill("fixture-personal-password");
  await account.getByRole("button", { name: "修改密码并重新登录", exact: true }).click();
  await account.getByRole("alert").filter({ hasText: "当前密码不正确" }).waitFor();
  await account.getByLabel("当前密码", { exact: true }).fill("fixture-current-password");
  await account.getByRole("button", { name: "修改密码并重新登录", exact: true }).click();
  await reader.waitForURL(origin + "/gate");
  assert.equal(people.password, "fixture-personal-password");
  assert.equal(
    await reader.evaluate(() =>
      JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]).includes(
        "password",
      ),
    ),
    false,
  );
  checks.personalPasswordChange = true;
  await reader.goto(origin);
  await reader.getByRole("button", { name: "菜单", exact: true }).click();
  await reader.getByRole("button", { name: "退出登录", exact: true }).click();
  await reader.waitForURL(origin + "/gate");
  checks.logoutReturnsToLogin = true;
  await ordinary.close();
  assert.deepEqual([...pageErrors, ...workbench.errors], []);
  // Acting opened one session on each device; nothing else did.
  assert.equal(profiles.admissions.length, 2, "management is available without opening a browser");
  checks.managementWithoutBrowser = true;
  const recoveryContext = await browser.newContext();
  const recovery = await recoveryContext.newPage();
  recovery.on("pageerror", (error) => pageErrors.push(error.message));
  await recovery.goto(origin + "/?sid=client-1");
  await recovery.locator("#client-session-overlay").waitFor({ state: "hidden" });
  assert.equal(profiles.admissions.length, 3);
  browserSessions.length = 0;
  const choosing = recovery.getByRole("heading", { name: "选择浏览器配置" });
  await choosing.waitFor({ timeout: 15_000 });
  await recovery.reload();
  await choosing.waitFor();
  assert.equal(
    profiles.admissions.length,
    3,
    "ending a session must not silently allocate another",
  );
  checks.endedSessionReturnsToPicker = true;
  await recoveryContext.close();
  assert.deepEqual([...pageErrors, ...workbench.errors], []);
  const result = { localMockOnly: true, checks, phoneLayout: layout };
  await writeArtifact("user-ui-smoke.json", JSON.stringify(result, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  await workbench?.close();
  clearTimeout(watchdog);
}
