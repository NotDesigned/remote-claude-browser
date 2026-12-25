// Local fixture only: exercises proxy and CPA management without importing real secrets.
import assert from "node:assert/strict";
import { screenshot, writeArtifact } from "./lib/artifacts.mjs";
import { launchBrowser } from "./lib/chrome.mjs";
import { confirmDialogs } from "./confirm-dialog.mjs";
import { fakeNetwork } from "./lib/fake-network.mjs";
import { fakeProfiles } from "./lib/fake-profiles.mjs";
import { startWorkbench } from "./lib/workbench.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const engine = process.env.NETWORK_UI_BROWSER ?? "chromium";
const network = fakeNetwork({
  sources: [
    {
      id: "source-shared",
      name: "共享节点",
      visibility: "shared",
      ownerId: "admin",
      ownerName: "admin",
      nodeCount: 1,
      subscription: false,
      updatedAt: 1,
    },
  ],
  proxies: [
    {
      id: "proxy-shared",
      sourceId: "source-shared",
      name: "共享出口",
      type: "socks5",
      visibility: "shared",
      ownerId: "admin",
    },
    {
      id: "proxy-private",
      sourceId: "source-private",
      name: "私有出口",
      type: "socks5",
      visibility: "private",
      ownerId: "reader",
    },
    {
      id: "proxy-admin",
      sourceId: "source-admin",
      name: "管理员出口",
      type: "socks5",
      visibility: "private",
      ownerId: "admin",
    },
  ],
  instances: [
    {
      id: "cpa-shared",
      ownerId: null,
      scope: "shared",
      desiredState: "running",
      status: "running",
      authorization: "empty",
      egress: "unchecked",
      authorizing: false,
      createdAt: 1,
    },
  ],
  keys: new Map([
    [
      "cpa-shared",
      [
        {
          id: "shared-reader-key",
          instanceId: "cpa-shared",
          userId: "reader",
          username: "reader",
          name: "已有个人调用",
          prefix: "rcpa_reader",
          createdAt: 1,
        },
      ],
    ],
  ]),
});
const { instances, credentials, keys, operations } = network;
const profiles = fakeProfiles({ proxies: network.proxies });
const [account] = profiles.accounts;
const { admissions: sessions, proxyChanges } = profiles;
const errors = [];
const watchdog = setTimeout(() => process.exit(124), 120_000);
let workbench;
let browser;
try {
  workbench = await startWorkbench({ services: [profiles.serve, network.serve] });
  const { origin } = workbench;
  browser = await launchBrowser(engine);
  const checks = [];
  for (const mobile of [false, true]) {
    account.proxyId = null;
    const context = await browser.newContext(
      mobile
        ? { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true }
        : { viewport: { width: 1280, height: 900 } },
    );
    if (mobile) await context.addCookies([{ name: "fixture-role", value: "user", url: origin }]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    const dialogs = [];
    // The workbench's own confirmation dialog, accepted the way the native one was.
    (await confirmDialogs(page)).on((dialog) => {
      dialogs.push(dialog.message());
      void dialog.accept();
    });
    const click = (locator) => (mobile ? locator.tap() : locator.click());
    await page.goto(origin);
    const sessionsBeforeExit = sessions.length;
    const profileCard = page.getByRole("button", { name: /日常.*未登录/ });
    await profileCard.waitFor();
    assert.equal(await profileCard.isDisabled(), true);
    await screenshot(page, `exit-required-picker-${engine}-${mobile ? "phone" : "desktop"}.png`);
    for (const proxyId of ["proxy-shared", "proxy-private", ""]) {
      await click(page.getByRole("button", { name: "管理「日常」", exact: true }));
      await click(page.getByRole("button", { name: "设置出口", exact: true }));
      const editor = page.locator(".profile-proxy-editor");
      const select = editor.getByLabel("「日常」的网络出口", { exact: true });
      await select.waitFor();
      if (proxyId === "proxy-shared") assert.equal(await select.inputValue(), "");
      assert.equal(
        await select.locator('option[value=""]').textContent(),
        "未选择出口（禁止打开）",
      );
      if (proxyId === "proxy-shared")
        await screenshot(
          page,
          `exit-required-editor-${engine}-${mobile ? "phone" : "desktop"}.png`,
        );
      const choices = await select
        .locator("option")
        .evaluateAll((options) => options.map((option) => option.value));
      assert.ok(
        choices.includes("") &&
          choices.includes("proxy-shared") &&
          choices.includes("proxy-private"),
        JSON.stringify({ mobile, proxyId, choices }),
      );
      if (mobile) assert.ok(!choices.includes("proxy-admin"));
      await select.selectOption(proxyId);
      const previousProxy = account.proxyId;
      const dialogsBeforeSave = dialogs.length;
      await click(editor.getByRole("button", { name: "保存出口", exact: true }));
      await editor.waitFor({ state: "hidden" });
      assert.equal(dialogs.length - dialogsBeforeSave, previousProxy ? 1 : 0);
      if (previousProxy) assert.match(dialogs.at(-1), /IP.*风控/);
      assert.deepEqual(proxyChanges.at(-1), { id: "default", proxyId: proxyId || null });
      if (proxyId)
        await page
          .locator(".map-exit")
          .getByText(proxyId === "proxy-shared" ? "共享出口" : "私有出口", { exact: true })
          .waitFor();
      else await page.getByRole("button", { name: "为「日常」设置出口", exact: true }).waitFor();
      assert.equal(await profileCard.isDisabled(), proxyId === "");
    }
    assert.equal(sessions.length, sessionsBeforeExit);
    // A configuration is not a current browser session.
    account.proxyId = "proxy-shared";
    await page.reload();
    await page.locator(".map-exit").getByText("共享出口", { exact: true }).waitFor();
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "代理来源", exact: true }));
    const panel = page.getByRole("dialog", { name: "网络与接入", exact: true });
    assert.equal(await page.locator('#shell[data-picking="true"]').count(), 1);
    assert.equal(await panel.isVisible(), true);
    assert.equal(await panel.getByLabel("来源名称", { exact: true }).count(), 0);
    const openImport = () => click(panel.getByRole("button", { name: "导入", exact: true }));
    await openImport();
    if (!mobile) {
      // Arrow keys move between the tabs; a text drag that ends on the backdrop keeps it open.
      const proxiesTab = page.getByRole("tab", { name: "代理来源", exact: true });
      await proxiesTab.focus();
      await page.keyboard.press("ArrowRight");
      const cpaTab = page.getByRole("tab", { name: "CPA 授权与 Key", exact: true });
      assert.equal(await cpaTab.getAttribute("aria-selected"), "true");
      assert.equal(await cpaTab.evaluate((node) => node === document.activeElement), true);
      await page.keyboard.press("ArrowLeft");
      assert.equal(await proxiesTab.getAttribute("aria-selected"), "true");
      const box = await panel.getByLabel("来源名称", { exact: true }).boundingBox();
      await page.mouse.move(box.x + 8, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(4, 4, { steps: 4 });
      await page.mouse.up();
      assert.equal(await panel.isVisible(), true);
    }
    await click(panel.getByRole("button", { name: "检查出口", exact: true }).first());
    await panel.getByText("203.0.113.30", { exact: true }).waitFor();
    await panel.getByLabel("来源名称", { exact: true }).fill(mobile ? "手机来源" : "桌面来源");
    await panel
      .getByLabel("节点内容", { exact: true })
      .fill("socks5://fixture-secret@proxy.example:1080");
    await click(panel.getByRole("button", { name: "导入来源", exact: true }));
    await panel.getByText("代理来源已导入。", { exact: true }).waitFor();
    assert.equal(operations.at(-1).input.visibility, "private");
    const sourceName = mobile ? "手机来源" : "桌面来源";
    await click(panel.getByRole("button", { name: `编辑来源「${sourceName}」`, exact: true }));
    await panel.getByLabel("来源名称", { exact: true }).fill(sourceName + "更新");
    await click(panel.getByRole("button", { name: "保存来源", exact: true }));
    await panel.getByText("来源已更新。", { exact: true }).waitFor();
    await click(panel.getByRole("button", { name: `编辑来源「${sourceName}更新」`, exact: true }));
    await panel
      .getByLabel("替换节点内容（留空保留）", { exact: true })
      .fill("socks5://updated-secret@proxy.example:1080");
    await click(panel.getByRole("button", { name: "保存来源", exact: true }));
    await panel.getByText("来源已更新。", { exact: true }).waitFor();
    assert.equal(await panel.getByLabel("来源名称", { exact: true }).count(), 0);
    assert.match(dialogs.at(-1), /2 个浏览器配置、1 个 CPA 授权/);
    await openImport();
    await panel.getByLabel("来源名称", { exact: true }).fill(sourceName + "订阅");
    await panel.getByLabel("导入方式").selectOption("url");
    await panel
      .getByLabel("订阅 URL", { exact: true })
      .fill("https://example.com/fixture-subscription");
    await click(panel.getByRole("button", { name: "导入来源", exact: true }));
    await panel.getByText("代理来源已导入。", { exact: true }).waitFor();
    await click(panel.getByRole("button", { name: `编辑来源「${sourceName}订阅」`, exact: true }));
    const subscriptionUrl = panel.getByLabel("替换订阅 URL（留空保留）", { exact: true });
    assert.equal(await subscriptionUrl.inputValue(), "");
    assert.equal(await panel.getByLabel("替换节点内容（留空保留）").count(), 0);
    const dialogsBeforeRename = dialogs.length;
    await click(panel.getByRole("button", { name: "保存来源", exact: true }));
    await panel.getByText("来源已更新。", { exact: true }).waitFor();
    assert.equal(dialogs.length, dialogsBeforeRename);
    assert.equal(operations.at(-1).input.url, undefined);
    await click(panel.getByRole("button", { name: `编辑来源「${sourceName}订阅」`, exact: true }));
    await subscriptionUrl.fill("https://example.com/updated-subscription");
    await click(panel.getByRole("button", { name: "保存来源", exact: true }));
    await panel
      .getByText("来源已更新。有 1 个节点不能用，没有导入：「新协议」（不支持的代理类型）。")
      .waitFor();
    assert.equal(operations.at(-1).input.url, "https://example.com/updated-subscription");
    assert.match(dialogs.at(-1), /2 个浏览器配置、1 个 CPA 授权/);
    await click(panel.getByRole("button", { name: `刷新订阅「${sourceName}订阅」`, exact: true }));
    await panel.getByText("订阅已刷新。", { exact: true }).waitFor();
    assert.match(
      await panel.getByRole("alert").innerText(),
      /已没有「家宽 1」。绑定它们的 2 个浏览器配置、1 个 CPA 授权失去出口/,
    );
    assert.match(dialogs.at(-1), /2 个浏览器配置、1 个 CPA 授权/);
    await click(panel.getByRole("button", { name: `删除来源「${sourceName}订阅」`, exact: true }));
    await panel.getByText("来源已删除。", { exact: true }).waitFor();
    assert.match(dialogs.at(-1), /所有者：你.*2 个浏览器配置、1 个 CPA 授权/);
    await click(panel.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    if (!mobile) await panel.getByText("所有者：reader", { exact: true }).waitFor();
    if (mobile) {
      await panel.getByText(/共享账号池由管理员维护/).waitFor();
      assert.equal(
        await panel.getByRole("button", { name: "生成 API Key", exact: true }).count(),
        1,
      );
      assert.equal(await panel.getByRole("button", { name: "停止实例", exact: true }).count(), 0);
      assert.equal(await panel.getByRole("heading", { name: /授权凭据/ }).count(), 0);
      await panel.getByLabel("API Base URL", { exact: true }).waitFor();
      await panel.getByLabel("新 Key 名称", { exact: true }).fill("共享池个人调用");
      await click(panel.getByRole("button", { name: "生成 API Key", exact: true }));
      await panel.getByLabel("新 API Key（仅此一次）", { exact: true }).waitFor();
      assert.equal(keys.get("cpa-shared").at(-1).userId, "reader");
      await click(
        panel.getByRole("button", { name: "撤销 API Key「共享池个人调用」", exact: true }),
      );
      await panel
        .getByRole("button", { name: "撤销 API Key「共享池个人调用」", exact: true })
        .waitFor({ state: "hidden" });
    }
    await page.route("**/api/cpa/instances", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "CPA_OPERATION", message: "实例暂不可用" }),
          })
        : route.continue(),
    );
    await click(panel.getByRole("button", { name: "创建我的 CPA 实例", exact: true }));
    await panel.getByRole("alert").filter({ hasText: "实例暂不可用" }).waitFor();
    await page.unroute("**/api/cpa/instances");
    await click(panel.getByRole("button", { name: "创建我的 CPA 实例", exact: true }));
    await panel.getByRole("button", { name: "启动实例", exact: true }).waitFor();
    await click(panel.getByRole("button", { name: "启动实例", exact: true }));
    await panel.getByRole("button", { name: "停止实例", exact: true }).waitFor();
    const ownInstance = instances.find(
      (item) => item.scope === "user" && item.ownerId === (mobile ? "reader" : "admin"),
    );
    const oauthProxy = panel.getByLabel("授权使用的代理");
    const generateOAuth = panel.getByRole("button", { name: "生成 Claude 授权链接", exact: true });
    await oauthProxy.waitFor();
    await oauthProxy.locator('option[value="proxy-shared"]').waitFor({ state: "attached" });
    assert.equal(
      await oauthProxy.inputValue(),
      "",
      "the picker has no current browser exit to inherit",
    );
    assert.equal(
      await oauthProxy.locator('option[value=""]').evaluate((option) => option.disabled),
      true,
    );
    assert.equal(await generateOAuth.isDisabled(), true);
    const legacyProxy = panel.getByLabel("凭据「legacy-claude.json」的代理");
    await legacyProxy.waitFor();
    assert.equal(await legacyProxy.inputValue(), "");
    assert.equal(
      await legacyProxy.locator('option[value=""]').evaluate((option) => option.disabled),
      true,
    );
    assert.equal(await legacyProxy.locator('option[value=""]').textContent(), "请选择节点");
    assert.equal(
      await panel.getByRole("button", { name: "启用凭据", exact: true }).isDisabled(),
      true,
    );
    const proxyUpdates = operations.filter((item) => item.type === "cpa-credentials-proxy").length;
    await click(panel.getByRole("button", { name: "检查出口", exact: true }));
    await panel.getByText(/^出口检查已完成/).waitFor();
    await legacyProxy.waitFor();
    assert.equal(credentials.get(ownInstance.id)[0].proxyId, null);
    assert.equal(
      operations.filter((item) => item.type === "cpa-credentials-proxy").length,
      proxyUpdates,
    );
    const missingOAuth = await page.request.post(
      origin + `/api/cpa/instances/${ownInstance.id}/oauth`,
      {
        data: { provider: "claude" },
      },
    );
    assert.equal(
      missingOAuth.status(),
      400,
      "the fixture must reject a missing authorization node",
    );
    const defaultCredential = await page.request.patch(
      origin + `/api/cpa/instances/${ownInstance.id}/credentials/proxy`,
      { data: { name: "legacy-claude.json", proxyId: null } },
    );
    assert.equal(
      defaultCredential.status(),
      400,
      "the fixture must reject a default credential exit",
    );
    assert.equal(credentials.get(ownInstance.id)[0].proxyId, null);
    await oauthProxy.scrollIntoViewIfNeeded();
    await screenshot(page, `cpa-explicit-proxy-${engine}-${mobile ? "phone" : "desktop"}.png`);
    await legacyProxy.selectOption("proxy-shared");
    await panel.getByText("凭据出口和时区已更新。", { exact: true }).waitFor();
    assert.equal(
      await panel.getByRole("button", { name: "启用凭据", exact: true }).isDisabled(),
      false,
    );
    await click(panel.getByRole("button", { name: "检查出口", exact: true }));
    await panel.getByText("203.0.113.40", { exact: true }).waitFor();
    await panel.getByText(/授权时区：Asia\/Tokyo/).waitFor();
    await click(panel.getByRole("button", { name: "删除凭据", exact: true }));
    await panel.getByText("legacy@example.com", { exact: true }).waitFor({ state: "hidden" });
    await oauthProxy.selectOption("proxy-private");
    await click(panel.getByRole("button", { name: "生成 Claude 授权链接", exact: true }));
    await panel.getByRole("button", { name: "选择同出口浏览器", exact: true }).waitFor();
    assert.deepEqual(operations.at(-1), {
      type: "cpa-oauth",
      id: ownInstance.id,
      input: { provider: "claude", proxyId: "proxy-private" },
    });
    const generated = operations.filter(
      (item) => item.type === "cpa-oauth" && item.input.provider === "claude",
    ).length;
    await click(panel.getByRole("tab", { name: "代理来源", exact: true }));
    await click(panel.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await panel.getByLabel("授权回调 URL 或授权码", { exact: true }).waitFor();
    assert.equal(await oauthProxy.inputValue(), "proxy-private");
    await panel.getByLabel("授权回调 URL 或授权码", { exact: true }).fill("fixture-draft");
    await click(panel.getByRole("tab", { name: "代理来源", exact: true }));
    await click(panel.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    assert.equal(await panel.getByLabel("授权回调 URL 或授权码").inputValue(), "fixture-draft");
    await click(panel.getByRole("button", { name: "关闭网络与接入", exact: true }));
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await panel.getByLabel("授权回调 URL 或授权码", { exact: true }).waitFor();
    assert.equal(
      await panel.getByLabel("授权回调 URL 或授权码", { exact: true }).inputValue(),
      "fixture-draft",
    );
    await page.reload();
    await page.getByRole("button", { name: /日常.*未登录/ }).waitFor();
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await panel.getByLabel("授权回调 URL 或授权码", { exact: true }).waitFor();
    assert.equal(await oauthProxy.inputValue(), "proxy-private");
    assert.equal(await panel.getByLabel("授权回调 URL 或授权码").inputValue(), "fixture-draft");
    assert.equal(
      operations.filter((item) => item.type === "cpa-oauth" && item.input.provider === "claude")
        .length,
      generated,
    );
    await panel
      .getByLabel("授权回调 URL 或授权码", { exact: true })
      .fill("http://localhost:54545/callback?code=fixture&state=fixture-state");
    await click(panel.getByRole("button", { name: "提交授权回调", exact: true }));
    await panel.getByText("回调已提交，可检查授权状态。", { exact: true }).waitFor();
    await click(panel.getByRole("button", { name: "检查授权状态", exact: true }));
    await panel.getByText("Claude 授权已完成。", { exact: true }).waitFor();
    assert.equal(
      await panel.getByLabel("凭据「fixture-claude.json」的代理").inputValue(),
      "proxy-private",
    );
    await panel.getByLabel("凭据「fixture-claude.json」的代理").selectOption("proxy-shared");
    await panel.getByText("凭据出口和时区已更新。", { exact: true }).waitFor();
    await click(panel.getByRole("button", { name: "停用凭据", exact: true }));
    await panel.getByRole("button", { name: "启用凭据", exact: true }).waitFor();
    await panel.getByLabel("新 Key 名称", { exact: true }).fill("测试客户端");
    await click(panel.getByRole("button", { name: "生成 API Key", exact: true }));
    await panel.getByLabel("新 API Key（仅此一次）", { exact: true }).waitFor();
    assert.equal(
      await panel.getByLabel("新 API Key（仅此一次）", { exact: true }).inputValue(),
      "rcpa_fixture-once-only-token",
    );
    assert.equal(
      await panel.getByLabel("API Base URL", { exact: true }).inputValue(),
      origin + "/v1",
    );
    await click(panel.getByRole("button", { name: "关闭网络与接入", exact: true }));
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await panel.waitFor();
    assert.equal(await panel.getByLabel("新 API Key（仅此一次）", { exact: true }).count(), 0);
    const closeBox = await panel
      .getByRole("button", { name: "关闭网络与接入", exact: true })
      .boundingBox();
    assert.ok(
      closeBox && closeBox.y >= 0 && closeBox.y + closeBox.height <= (mobile ? 568 : 900),
      "close control stays visible after scrolling",
    );
    await click(panel.getByRole("button", { name: "撤销 API Key「测试客户端」", exact: true }));
    await panel
      .getByRole("button", { name: "撤销 API Key「测试客户端」", exact: true })
      .waitFor({ state: "hidden" });
    await click(panel.getByRole("button", { name: "删除凭据", exact: true }));
    await panel.getByText("fixture@example.com", { exact: true }).waitFor({ state: "hidden" });
    await click(panel.getByRole("button", { name: "停止实例", exact: true }));
    await panel.getByRole("button", { name: "启动实例", exact: true }).waitFor();
    const layout = await panel.evaluate((node) => ({
      left: node.getBoundingClientRect().left,
      right: node.getBoundingClientRect().right,
      viewport: innerWidth,
      // What reaches past the panel's own edge.
      tooWide: [...node.querySelectorAll("*")]
        .filter((part) => part.getBoundingClientRect().right > node.getBoundingClientRect().right)
        .map((part) => part.outerHTML.slice(0, 120)),
      fits: [node, ...node.querySelectorAll(".dialog-body")].every(
        (part) => part.scrollWidth <= part.clientWidth + 1,
      ),
      inputs: [...node.querySelectorAll("input,textarea,select")].map((input) =>
        parseFloat(getComputedStyle(input).fontSize),
      ),
      buttons: [...node.querySelectorAll("button")]
        .filter((button) => button.getClientRects().length)
        .map((button) => button.getBoundingClientRect().height),
    }));
    assert.ok(
      layout.left >= 0 && layout.right <= layout.viewport + 1 && layout.fits,
      layout.tooWide.join("\n"),
    );
    // A finger needs 44px; a pointer gets the compact controls (--control in tokens.css).
    assert.ok(layout.buttons.every((height) => height >= (mobile ? 44 : 32)));
    if (mobile) assert.ok(layout.inputs.every((size) => size >= 16));
    const storage = await page.evaluate(() =>
      JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]),
    );
    assert.ok(
      !storage.includes("fixture-secret") && !storage.includes("rcpa_fixture-once-only-token"),
    );
    await screenshot(page, `network-panel-${engine}-${mobile ? "phone" : "desktop"}.png`);
    await click(panel.getByRole("button", { name: "关闭网络与接入", exact: true }));
    await panel.waitFor({ state: "hidden" });
    await click(page.getByRole("button", { name: "管理「日常」", exact: true }));
    const remove = page.getByRole("button", { name: "删除「日常」", exact: true });
    assert.equal(await remove.count(), 0, "the only configuration stays");
    await click(page.getByRole("button", { name: "设置出口", exact: true }));
    const openExit = page.getByLabel("「日常」的网络出口", { exact: true });
    assert.equal(await openExit.inputValue(), "proxy-shared");
    await openExit.selectOption("proxy-private");
    const dialogsBeforeOpenExit = dialogs.length;
    await click(page.getByRole("button", { name: "保存出口", exact: true }));
    await page.locator(".map-exit").getByText("私有出口", { exact: true }).waitFor();
    assert.equal(dialogs.length, dialogsBeforeOpenExit + 1);
    assert.match(dialogs.at(-1), /IP.*风控/);
    assert.equal(sessions.length, sessionsBeforeExit);
    await click(page.getByRole("button", { name: /日常.*未登录/ }));
    await page.waitForURL((url) => url.searchParams.has("sid"));
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "浏览器配置", exact: true }));
    await page.getByRole("button", { name: "返回会话", exact: true }).waitFor();
    // Its words end on the content's edge, so a button may reach past the bar, never off the page.
    const toolbarLayout = await page.locator(".profile-topbar").evaluate((node) => {
      const boxes = [node, ...node.querySelectorAll("*")].map((part) =>
        part.getBoundingClientRect(),
      );
      return {
        left: Math.min(...boxes.map((box) => box.left)),
        right: Math.max(...boxes.map((box) => box.right)),
        viewport: innerWidth,
      };
    });
    assert.ok(
      toolbarLayout.left >= 0 && toolbarLayout.right <= toolbarLayout.viewport,
      JSON.stringify(toolbarLayout),
    );
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await panel.waitFor();
    await click(panel.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    const inheritedOAuthProxy = panel.getByLabel("授权使用的代理");
    await inheritedOAuthProxy.waitFor();
    await panel.getByText("先启动实例。", { exact: true }).waitFor();
    assert.equal(
      await inheritedOAuthProxy.inputValue(),
      "proxy-private",
      "authorization must inherit the current profile exit rather than the first visible node",
    );
    assert.equal(
      await inheritedOAuthProxy.locator("option:not([disabled])").first().getAttribute("value"),
      "proxy-shared",
    );
    await click(panel.getByRole("button", { name: "启动实例", exact: true }));
    await panel.getByRole("button", { name: "停止实例", exact: true }).waitFor();
    await panel.getByText("默认使用当前浏览器配置的出口，可单独更改。", { exact: true }).waitFor();
    await inheritedOAuthProxy.scrollIntoViewIfNeeded();
    await screenshot(page, `cpa-inherited-proxy-${engine}-${mobile ? "phone" : "desktop"}.png`);
    await inheritedOAuthProxy.selectOption("proxy-shared");
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/cpa/instances" &&
        response.request().method() === "GET",
    );
    await click(panel.getByRole("button", { name: "检查出口", exact: true }));
    await refreshed;
    assert.equal(
      await inheritedOAuthProxy.inputValue(),
      "proxy-shared",
      "a rerender must preserve the manual override",
    );
    await click(panel.getByRole("button", { name: "生成 Claude 授权链接", exact: true }));
    await panel.getByRole("button", { name: "选择同出口浏览器", exact: true }).waitFor();
    assert.deepEqual(operations.filter((item) => item.type === "cpa-oauth").at(-1).input, {
      provider: "claude",
      proxyId: "proxy-shared",
    });
    const remoteOpen = panel.getByRole("button", { name: "在远程浏览器中打开授权页", exact: true });
    assert.equal(await remoteOpen.count(), 0, "different browser exit must block opening");
    await inheritedOAuthProxy.selectOption("proxy-private");
    await click(panel.getByRole("button", { name: "生成 Claude 授权链接", exact: true }));
    await remoteOpen.waitFor();
    assert.equal(await remoteOpen.isDisabled(), false);
    const popupEvents = [];
    page.on("popup", (popup) => popupEvents.push(popup));
    await click(remoteOpen);
    await panel.waitFor({ state: "hidden" });
    assert.equal(operations.at(-1).type, "oauth-open-remote");
    assert.equal(popupEvents.length, 0, "OAuth must not open a local external browser tab");
    assert.equal(
      await page.getByRole("button", { name: "返回会话", exact: true }).count(),
      0,
      "remote OAuth must dismiss the profile picker",
    );
    await click(page.getByRole("button", { name: "菜单", exact: true }));
    await click(page.getByRole("button", { name: "网络与接入", exact: true }));
    await click(page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }));
    await remoteOpen.waitFor();
    await panel.getByLabel("授权回调 URL 或授权码").waitFor();
    await click(panel.getByRole("button", { name: "关闭网络与接入", exact: true }));
    checks.push({
      mobile,
      privateImportEditSubscriptionRefreshDelete: true,
      ownInstanceLifecycle: true,
      oauthCallback: true,
      oauthInheritsCurrentBrowserExit: true,
      oauthManualOverridePreserved: true,
      noCurrentBrowserRequiresExplicitNode: true,
      legacyCredentialDisabledUntilExplicitBinding: true,
      cpaExitCheckAndLocalTimezone: true,
      noDeploymentDefaultOption: true,
      credentialProxyStatusDelete: true,
      keyOnceAndRevoke: true,
      sharedAdminManagementAndPersonalKeys: true,
      profileSharedPrivateAndUnassignedExit: true,
      unboundProfilesBlocked: true,
      noAutomaticFirstExit: true,
      proxySaveWithoutSessionAllocation: true,
      networkPanelVisibleOverPicker: true,
      pickerToolbarWithBackAndNetwork: toolbarLayout,
      layout,
    });
    await context.close();
  }
  // A delayed response for the private instance must never populate the shared instance.
  {
    const own = instances.find((item) => item.ownerId === "admin" && item.scope === "user");
    own.status = "running";
    instances.find((item) => item.scope === "shared").status = "running";
    credentials.set(own.id, [
      {
        name: "same.json",
        email: "private-race@example.test",
        provider: "claude",
        proxyId: "proxy-admin",
      },
    ]);
    credentials.set("cpa-shared", [
      {
        name: "same.json",
        email: "shared-race@example.test",
        provider: "claude",
        proxyId: "proxy-shared",
      },
    ]);
    const context = await browser.newContext();
    const page = await context.newPage();
    let release, seen;
    const held = new Promise((resolve) => (release = resolve));
    const requested = new Promise((resolve) => (seen = resolve));
    await page.route(`**/api/cpa/instances/${own.id}/credentials`, async (route) => {
      seen();
      await held;
      await route.continue();
    });
    await page.goto(origin);
    await page.getByRole("button", { name: "菜单", exact: true }).click();
    await page.getByRole("button", { name: "网络与接入", exact: true }).click();
    await page.getByRole("tab", { name: "CPA 授权与 Key", exact: true }).click();
    await requested;
    await page.getByRole("button", { name: /共享实例/ }).click();
    await page.getByText("shared-race@example.test", { exact: true }).waitFor();
    const returned = page.waitForResponse((response) =>
      response.url().endsWith(`/api/cpa/instances/${own.id}/credentials`),
    );
    release();
    await returned;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(await page.getByText("private-race@example.test", { exact: true }).count(), 0);
    assert.equal(
      await page.getByText("shared-race@example.test", { exact: true }).isVisible(),
      true,
    );
    checks.push({ lateInstanceResponseDiscarded: true });
    await context.close();
  }
  assert.deepEqual([...errors, ...workbench.errors], []);
  await writeArtifact(
    `network-ui-smoke-${engine}.json`,
    JSON.stringify({ engine, localFixtureOnly: true, checks }, null, 2),
  );
  console.log(JSON.stringify({ engine, localFixtureOnly: true, checks }));
} finally {
  await browser?.close();
  await workbench?.close();
  clearTimeout(watchdog);
}
