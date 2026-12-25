// Pictures of every surface of the workbench at rest, for a person to look at: each in light and
// dark, on a desktop and a phone, as artifacts/gallery/<surface>-<theme>-<device>.png. What a
// surface scrolls to is in <surface>-2-…, <surface>-3-… beside it. `pnpm gallery session` draws
// only the groups (the names of `draw`) that start so. Fake services only, like the UI smokes.
import { rm } from "node:fs/promises";
import { SECURITY_HEADERS } from "../packages/gateway/src/security-headers";
import { renderGatePage } from "../packages/gateway/src/auth/gate-page";
import { sendJson } from "./viewer-dist.mjs";
import { screenshot } from "./lib/artifacts.mjs";
import { launchBrowser } from "./lib/chrome.mjs";
import { fakeNetwork } from "./lib/fake-network.mjs";
import { fakeProfiles, profile } from "./lib/fake-profiles.mjs";
import { filePick, pageAsk, remotePage, serverStatus, serveSession } from "./lib/fake-session.mjs";
import { fakeUsers, managedUser } from "./lib/fake-users.mjs";
import { ADMIN, startWorkbench } from "./lib/workbench.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const only = process.argv[2] ?? "";
const watchdog = setTimeout(() => {
  console.error("The gallery timed out");
  process.exit(124);
}, 900_000);

const THEMES = ["light", "dark"];
const DEVICES = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
};
const HOUR = 3_600_000;
const ago = (hours) => Date.now() - hours * HOUR;

if (!only) await rm("artifacts/gallery", { recursive: true, force: true });
const browser = await launchBrowser();
const problems = [];
const pictures = [];

/** Nothing being read, no picture still loading, and the layout after the last change. */
function settled(page) {
  return page.waitForFunction(
    async () => {
      const waiting = document.querySelectorAll(
        '[aria-busy="true"], .spinner, .profile-skeleton, img:not([hidden])',
      );
      for (const element of waiting)
        if (element.checkVisibility() && !(element instanceof HTMLImageElement && element.complete))
          return false;
      await document.fonts.ready;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return true;
    },
    undefined,
    { polling: 50 },
  );
}

/** Scrolls what is on top to its start, or on by one screen; false if nothing new came into view. */
function scroll(start) {
  const [scroller] = [
    ".popover",
    ".confirm-dialog",
    ".dialog-body",
    ".profile-picker",
    '#tabstrip [role="tablist"]',
  ]
    .flatMap((selector) => [...document.querySelectorAll(selector)])
    .filter((element) => element.checkVisibility());
  if (!scroller) return false;
  const { scrollTop, scrollLeft, clientHeight, clientWidth } = scroller;
  if (start) scroller.scrollTo({ top: 0, left: 0, behavior: "instant" });
  else scroller.scrollBy({ top: clientHeight - 48, left: clientWidth - 48, behavior: "instant" });
  return scroller.scrollTop > scrollTop + 24 || scroller.scrollLeft > scrollLeft + 24;
}

/**
 * Draws one group of surfaces in each theme on each device. `serve()` makes the services of a
 * workbench of its own (and what else startWorkbench takes); `steps` goes from surface to surface.
 */
async function draw(group, serve, steps) {
  if (!group.startsWith(only)) return;
  for (const [device, settings] of Object.entries(DEVICES))
    for (const theme of THEMES) {
      const options = serve();
      const workbench = await startWorkbench(options);
      const context = await browser.newContext({
        ...settings,
        colorScheme: theme,
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        permissions: ["notifications"],
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const report = (problem) => problems.push(`${group}-${theme}-${device}: ${problem}`);
      page.on("pageerror", (error) => report(error.message));
      page.on("console", (message) => {
        if (/Content Security Policy/.test(message.text())) report(message.text());
      });
      const press = (locator) => (settings.hasTouch ? locator.tap() : locator.click());
      const take = async (surface) => {
        const name = `gallery/${surface}-${theme}-${device}.png`;
        await screenshot(page, name);
        pictures.push(name);
      };
      try {
        await page.goto(workbench.origin + (options.path ?? "/"));
        await steps({
          page,
          options,
          press,
          /** Presses the button that is called exactly this. */
          button: (name, scope = page) => press(scope.getByRole("button", { name, exact: true })),
          /** Opens one page of the ⋯ menu. */
          async open(name) {
            await press(page.getByRole("button", { name: "菜单", exact: true }));
            await press(page.getByRole("button", { name, exact: true }));
            return page.getByRole("dialog", { name, exact: true });
          },
          goto: (path) => page.goto(workbench.origin + path),
          /** `busy`: waiting is what the surface shows. */
          async shot(surface, { busy = false } = {}) {
            // A pointer rests somewhere; here, on nothing that would answer to it.
            await page.mouse.move(0, settings.viewport.height - 1);
            if (!busy) await settled(page);
            await page.evaluate(scroll, true);
            await take(surface);
            for (let part = 2; await page.evaluate(scroll, false); part++)
              await take(`${surface}-${part}`);
          },
        });
      } catch (error) {
        report(error.stack);
        await take(`failed-${group}`);
      }
      for (const error of workbench.errors) report(error);
      await context.close();
      await workbench.close();
    }
}

// ------------------------------------------------------------------ a workbench in use
const node = (id, sourceId, name, type, visibility = "shared") => ({
  id,
  sourceId,
  name,
  type,
  visibility,
  ownerId: ADMIN.id,
});
const source = (id, name, nodeCount, fields = {}) => ({
  id,
  name,
  nodeCount,
  visibility: "shared",
  ownerId: ADMIN.id,
  ownerName: ADMIN.username,
  subscription: true,
  updatedAt: ago(3),
  ...fields,
});
const TOKYO = {
  status: "healthy",
  exitIp: "203.0.113.24",
  exitCity: "东京",
  exitCountry: "日本",
  timeZone: "Asia/Tokyo",
};
const credential = (email, fields) => ({
  name: `claude-${email}.json`,
  provider: "claude",
  email,
  disabled: false,
  unavailable: false,
  needsBinding: false,
  proxyId: "tokyo",
  timeZone: "Asia/Tokyo",
  ...fields,
});
const instance = (id, scope, fields = {}) => ({
  id,
  scope,
  ownerId: scope === "shared" ? null : ADMIN.id,
  desiredState: "running",
  status: "running",
  authorization: "ready",
  egress: "healthy",
  authorizing: false,
  createdAt: ago(900),
  ...fields,
});
const key = (id, name, prefix, username = ADMIN.username) => ({
  id,
  instanceId: "cpa-own",
  userId: username,
  username,
  name,
  prefix,
  createdAt: ago(400),
});
const token = (id, kind, name, prefix, lastUsedAt) => ({
  id,
  userId: ADMIN.id,
  kind,
  name,
  prefix,
  createdAt: ago(700),
  lastUsedAt,
});

const usedNetwork = () =>
  fakeNetwork({
    sources: [
      source("home", "家宽订阅", 3),
      source("own", "自建节点", 1, { visibility: "private", subscription: false }),
    ],
    proxies: [
      node("tokyo", "home", "东京 家宽 01", "vless"),
      node("singapore", "home", "新加坡 02", "hysteria2"),
      node("losangeles", "home", "洛杉矶 03", "trojan"),
      node("taipei", "own", "台北 自建", "socks5", "private"),
    ],
    instances: [
      instance("cpa-own", "user"),
      instance("cpa-shared", "shared", { status: "stopped", desiredState: "stopped" }),
    ],
    credentials: new Map([
      [
        "cpa-own",
        [
          credential("studio@example.com", { exitHealth: { ...TOKYO, checkedAt: ago(1) } }),
          credential("backup@example.com", {
            disabled: true,
            needsBinding: true,
            proxyId: null,
            timeZone: undefined,
          }),
        ],
      ],
    ]),
    keys: new Map([
      ["cpa-own", [key("k1", "写作助手", "rcpa_7Qm2"), key("k2", "夜间任务", "rcpa_Xe91")]],
    ]),
    tokens: [
      token("t1", "client", "办公室 MacBook", "rcc_4fK9", ago(0.2)),
      token("t2", "client", "家里的台式机", "rcc_Zt3w", null),
      token("t3", "host", "tokyo-exit", "rch_b81N", ago(5)),
    ],
    logins: [
      {
        id: "login-1",
        profileId: "work",
        profileName: "工作",
        status: "waiting",
        createdAt: ago(0.02),
        tokenName: "办公室 MacBook",
      },
    ],
    device: {
      userCode: "KD7M-2XQP",
      kind: "client",
      name: "新的笔记本",
      createdAt: Date.now() - 40_000,
      expiresAt: Date.now() + 560_000,
      ip: "198.51.100.17",
      userAgent: "remote-cc/0.9.2 (darwin; arm64)",
    },
  });

const usedProfiles = (network) =>
  fakeProfiles({
    accounts: [
      profile("default", "工作", {
        platform: "macos",
        running: true,
        sessions: 2,
        onlineSessions: 1,
        signedIn: true,
        email: "studio@example.com",
        proxyId: "tokyo",
        timeZone: "Asia/Tokyo",
        exitIp: TOKYO.exitIp,
      }),
      profile("research", "研究", {
        platform: "macos",
        signedIn: true,
        email: "research@example.com",
        proxyId: "tokyo",
      }),
      profile("client", "客户演示", { unavailable: true, proxyId: "singapore" }),
      profile("trial", "临时试用", { platform: "macos" }),
    ],
    proxies: network.proxies,
    defaultPlatform: "macos",
    passkeys: [
      ["claude.ai", "studio@example.com", 30],
      ["github.com", "studio-notes", 2_000],
      [
        "accounts.example.com",
        "一个名字很长的账号 a-very-long-account-name@mail.example.com",
        9_000,
      ],
    ].map(([site, name, hours]) => ({
      profile: "default",
      id: site.padEnd(43, "_").replaceAll(".", "-"),
      site,
      name,
      createdAt: ago(hours),
    })),
  });

const session = (sid, label, profileName, fields = {}) => ({
  sid,
  label,
  profileId: profileName,
  profileName,
  currentDevice: false,
  online: true,
  createdAt: ago(20),
  ...fields,
});
const MAIL = [
  {
    id: "m1",
    from: "通知中心 <notice@example.com>",
    subject: "你的登录验证码：482913",
    receivedAt: ago(0.1),
    text: "验证码 482913，十分钟内有效。",
    authenticated: true,
  },
  {
    id: "m2",
    from: "设计周刊 <hello@example.org>",
    subject: "本周：安静的界面",
    receivedAt: ago(26),
    text: "本周的主题是安静的界面。\n\n在线阅读：https://example.org/weekly/42",
    // As the gateway's sanitizer leaves it (packages/gateway/src/mail).
    html: '<div class="mail-canvas"><h2>安静的界面</h2><p>好的工具不抢走注意力。这一期收集了六个把说明藏进细节里的例子。</p><p><button type="button" class="mail-remote-link" data-mail-url="https://example.org/weekly/42">在线阅读</button></p></div>',
    authenticated: false,
  },
  {
    id: "m3",
    from: "账单 <billing@example.net>",
    subject: "十二月的收据",
    receivedAt: ago(80),
    text: "感谢你的订阅，收据见附件。",
    authenticated: true,
  },
];
const usedPeople = () =>
  fakeUsers({
    users: [
      managedUser(ADMIN, { profileCount: 4 }),
      managedUser({ id: "chenmo", username: "chenmo" }, { profileCount: 2, maxSessions: 5 }),
      managedUser({ id: "suyan", username: "suyan" }, { sso: "suyan@example.com", keepOffline: 1 }),
      managedUser({ id: "guest", username: "guest" }, { enabled: false }),
    ],
    sessions: [
      session("client-1", "独立会话 1", "工作", { currentDevice: true }),
      session("client-2", "独立会话 2", "研究", { online: false, createdAt: ago(50) }),
    ],
    otherSessions: [
      session("client-3", "独立会话 1", "写作", { userId: "chenmo" }),
      session("client-4", "独立会话 1", "默认配置", { userId: "suyan", online: false }),
    ],
    mailboxes: new Map([
      [
        ADMIN.id,
        [
          { id: "a1", address: "studio@mail.example.com", label: "工作", createdAt: 1 },
          { id: "a2", address: "amber-dawn@mail.example.com", label: "", createdAt: 1 },
        ],
      ],
      ["chenmo", [{ id: "a3", address: "chenmo@mail.example.com", label: "", createdAt: 1 }]],
    ]),
    messages: new Map([["a1", MAIL]]),
    domains: ["mail.example.com", "inbox.example.org"],
    account: { hasPassword: true, sso: { label: "使用公司账号登录", linked: [] } },
  });

/** The services of a workbench somebody uses, and of one somebody has just set up. */
function used() {
  const network = usedNetwork();
  const profiles = usedProfiles(network);
  return { network, profiles, services: [usedPeople().serve, profiles.serve, network.serve] };
}
function fresh() {
  const network = fakeNetwork();
  const people = fakeUsers({ users: [managedUser(ADMIN)], domains: ["mail.example.com"] });
  return { services: [people.serve, fakeProfiles({ accounts: [] }).serve, network.serve] };
}

// ------------------------------------------------------------------ signing in
/** The gateway's own page, with the headers it is served with. */
const gate = (url, _request, response) =>
  url.pathname === "/gate" &&
  response
    .writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" })
    .end(
      renderGatePage(
        url.searchParams.get("error") ?? undefined,
        url.searchParams.get("sso") ?? undefined,
      ),
    );
await draw(
  "sign-in",
  () => ({ services: [gate], path: "/gate" }),
  async ({ page, goto, button, shot }) => {
    await shot("sign-in");
    // A press that never gets its answer.
    await page.evaluate(() => addEventListener("submit", (event) => event.preventDefault()));
    await page.getByLabel("用户名").fill("linzhou");
    await page.getByLabel("密码", { exact: true }).fill("a-long-password");
    await button("登录");
    await shot("sign-in-busy", { busy: true });
    await goto(`/gate?error=${encodeURIComponent("用户名或密码不正确。")}`);
    await shot("sign-in-error");
    await goto(`/gate?sso=${encodeURIComponent("使用公司账号登录")}`);
    await shot("sign-in-sso");
  },
);

// ------------------------------------------------------------------ the picker and its menu
await draw("picker-empty", fresh, async ({ shot }) => shot("picker-empty"));
await draw(
  "picker-unbound",
  () => ({ services: [fakeProfiles().serve, fakeNetwork().serve] }),
  async ({ shot }) => shot("picker-unbound"),
);
await draw(
  "picker-failed",
  () => ({
    services: [
      ({ pathname }, _request, response) =>
        pathname === "/api/accounts" &&
        sendJson(response, { error: "暂时读不到浏览器配置，请稍后重试。" }, 503),
    ],
  }),
  async ({ shot }) => shot("picker-failed"),
);
await draw("picker", used, async ({ page, options, press, button, shot }) => {
  const manage = async (name, action) => {
    await button(`管理「${name}」`);
    if (action) await button(action);
  };
  await shot("picker");
  await button("菜单");
  await shot("menu");
  await page.keyboard.press("Escape");
  await manage("研究");
  await shot("picker-card-menu");
  await button("查看详情");
  await shot("picker-details");
  await button("关闭详情");
  await press(page.locator(".map-exit").first());
  await shot("picker-exit-shared");
  options.profiles.exitHealth = () => ({ ...TOKYO, browserTimeZone: "Asia/Taipei" });
  await manage("工作", "检查出口");
  await page.getByText("出口可用").waitFor();
  await shot("picker-exit-check");
  await button("关闭详情");
  options.profiles.exitHealth = () => ({ status: "error", error: "代理连接失败，请检查节点" });
  await manage("客户演示", "检查出口");
  await page.getByText("代理连接失败").waitFor();
  await shot("picker-exit-check-failed");
  await button("关闭详情");
  await manage("研究", "在 remote-cc 中使用");
  await shot("picker-remote-cc");
  await button("关闭详情");
  await manage("工作", "通行密钥");
  await page.getByText("github.com").waitFor();
  await shot("picker-passkeys");
  await button("删除 claude.ai 的「studio@example.com」");
  await shot("picker-passkeys-delete");
  await button("取消", page.getByRole("alertdialog"));
  await button("关闭详情");
  await manage("研究", "通行密钥");
  await page.getByText("还没有通行密钥。").waitFor();
  await shot("picker-passkeys-empty");
  await button("关闭详情");
  await manage("研究", "重命名「研究」");
  await shot("picker-rename");
  await button("取消");
  await manage("研究", "设置出口");
  await shot("picker-exit");
  await page.getByLabel("「研究」的网络出口").selectOption("singapore");
  await button("保存出口");
  await shot("confirm");
  await button("取消", page.getByRole("alertdialog"));
  await button("取消");
  await manage("研究", "设置系统");
  await shot("picker-system");
  await button("取消");
  await button("新建浏览器配置");
  await page.getByLabel("浏览器配置名称").fill("写作");
  await page.getByLabel("系统身份").selectOption("windows");
  await page.getByLabel("网络出口", { exact: true }).selectOption("tokyo");
  await shot("picker-create");
  options.network.exitHealth = () => ({ status: "error", error: "代理连接失败，请检查节点" });
  await button("检查并打开");
  await page.getByRole("alert").waitFor();
  await shot("picker-create-failed");
});

// ------------------------------------------------------------------ the panels
await draw("network", used, async ({ page, options, open, button, press, shot }) => {
  const panel = await open("网络与接入");
  const tab = (name) => press(panel.getByRole("tab", { name, exact: true }));
  options.network.exitHealth = (id) =>
    id === "tokyo" ? TOKYO : { status: "error", error: "连接超时，请检查节点" };
  for (const index of [0, 1])
    await press(panel.getByRole("button", { name: "检查出口", exact: true }).nth(index));
  await panel.getByText("连接超时").waitFor();
  await shot("network-proxies");
  await button("刷新订阅「家宽订阅」");
  await button("继续");
  await panel.getByRole("alert").waitFor();
  await panel.getByRole("status").getByText("订阅已刷新。").waitFor();
  await button("编辑来源「家宽订阅」");
  await panel.getByRole("heading", { name: "编辑「家宽订阅」" }).waitFor();
  await shot("network-proxies-edit");
  await tab("CPA 授权与 Key");
  await panel.getByText("studio@example.com", { exact: true }).waitFor();
  await shot("network-cpa");
  await panel.getByLabel("授权使用的代理").selectOption("tokyo");
  await button("生成 Claude 授权链接");
  await panel.getByLabel("授权回调 URL 或授权码").waitFor();
  await panel.getByLabel("新 Key 名称").fill("手机快捷指令");
  await button("生成 API Key");
  await panel.getByLabel("新 API Key（仅此一次）").waitFor();
  await shot("network-cpa-authorizing");
  await tab("remote-cc");
  await panel.getByText("办公室 MacBook", { exact: true }).waitFor();
  await shot("network-remote-cc");
  await panel.getByLabel("连接码", { exact: true }).fill("KD7M-2XQP");
  await button("查看", panel);
  await panel.getByText("请求连接到你的账户").waitFor();
  await shot("network-remote-cc-request");
});
await draw("network-empty", fresh, async ({ open, press, shot }) => {
  const panel = await open("网络与接入");
  await shot("network-proxies-empty");
  await press(panel.getByRole("tab", { name: "CPA 授权与 Key" }));
  await shot("network-cpa-empty");
  await press(panel.getByRole("tab", { name: "remote-cc" }));
  await shot("network-remote-cc-empty");
});

await draw("account", used, async ({ open, shot }) => {
  await open("我的账号");
  await shot("account");
});
await draw(
  "account-empty",
  () => ({
    services: [
      fakeUsers({
        account: {
          hasPassword: false,
          sso: { label: "使用公司账号登录", linked: [{ email: "lin@example.com" }] },
        },
      }).serve,
      fakeProfiles().serve,
    ],
  }),
  async ({ open, shot }) => {
    await open("我的账号");
    await shot("account-empty");
  },
);

await draw("admin", used, async ({ page, open, button, shot }) => {
  const panel = await open("管理后台");
  await panel.getByText("chenmo", { exact: true }).waitFor();
  await shot("admin-users");
  await button("编辑用户「chenmo」", panel);
  await panel.getByText("chenmo@mail.example.com").waitFor();
  await shot("admin-users-edit");
  await button("取消", panel);
  await button("新建用户", panel);
  await shot("admin-users-create");
  await button("会话", panel);
  await shot("admin-sessions");
  await button("资源", panel);
  await shot("admin-resources");
  await page.route("**/api/admin/overview", (route) =>
    route.fulfill({ status: 503, json: { error: "服务器暂时没有回应，请稍后再试。" } }),
  );
  await panel.getByRole("alert").waitFor();
  await shot("admin-failed");
});
await draw("admin-empty", fresh, async ({ open, button, shot }) => {
  const panel = await open("管理后台");
  await shot("admin-users-empty");
  await button("会话", panel);
  await shot("admin-sessions-empty");
});

await draw("inbox", used, async ({ page, open, button, press, shot }) => {
  const panel = await open("收件箱");
  await panel.getByText("十二月的收据").waitFor();
  await shot("inbox");
  await button("管理收件地址");
  await shot("inbox-menu");
  await page.keyboard.press("Escape");
  await press(panel.getByRole("button", { name: /安静的界面/ }));
  await panel.getByRole("region", { name: "邮件内链接" }).waitFor();
  await shot("inbox-mail");
  await button("返回邮件列表");
  await button("管理收件地址");
  await button("新建地址");
  await shot("inbox-create");
  await button("取消", panel);
  await button("管理收件地址");
  await button("添加已有地址");
  await panel.getByLabel("已有邮箱地址").fill("old-address@example.org");
  await button("发送验证码");
  await panel.getByLabel("验证码", { exact: true }).waitFor();
  await shot("inbox-claim");
});
await draw("inbox-empty", fresh, async ({ open, shot }) => {
  await open("收件箱");
  await shot("inbox-empty");
});

// ------------------------------------------------------------------ a session
const ARTICLE = [
  ["h1", "十二月的计划"],
  ["p", "把每周的整理挪到周五下午，留出周一上午写作。需要确认的三件事写在下面。"],
  ["p", "一、月底前把旧照片归档。二、换掉书房的灯。三、给花园的水管包上保温层。"],
  ["p", "剩下的时间读完书架上那本没有看完的书。"],
];
const PAGE_STYLE =
  "box-sizing:border-box;max-width:720px;margin:0 auto;padding:48px 24px;background:#fff;color:#3d3a34;font:16px/1.8 system-ui,sans-serif";
const article = remotePage(PAGE_STYLE, ...ARTICLE.map(([tag, text]) => [tag, {}, text]));
/** The same page as a picture of this size, as picture mode shows it. */
async function photograph(viewport) {
  const page = await browser.newPage({ viewport });
  const text = ARTICLE.map(([tag, text]) => `<${tag}>${text}</${tag}>`).join("");
  await page.setContent(`<!doctype html><body style="${PAGE_STYLE}">${text}`);
  const png = await page.screenshot();
  await page.close();
  return `data:image/png;base64,${png.toString("base64")}`;
}

const favicon = (colour) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="${colour}"/></svg>`)}`;
const PLAN = {
  id: "plan",
  title: "十二月的计划",
  url: "https://notes.example.com/december",
  favicon: favicon("#5b8a72"),
  active: true,
};
const group = { id: 1, title: "⌛Claude", color: "orange" };
const TABS = [
  { ...PLAN, group },
  { id: "chat", title: "周报草稿", url: "https://claude.ai/", active: false, group },
  {
    id: "docs",
    title: "开发文档",
    url: "https://docs.example.com/",
    favicon: favicon("#4a6fa5"),
    active: false,
    asleep: true,
  },
  { id: "temp", title: "登录", url: "https://example.org/login", active: false, temp: true },
];

/** A session on a workbench in use. `first` answers before its other services. */
const inSession =
  ({ tabs = [PLAN], first = () => undefined } = {}) =>
  () => {
    const workbench = used();
    workbench.network.logins.length = 0;
    const options = {
      ...workbench,
      services: [first, ...workbench.services],
      path: "/?sid=client-1",
      online: true,
      accepts: () => options.online,
      connected(socket) {
        const send = serveSession(socket, {
          sid: "client-1",
          tabs,
          page: article,
          picture: () => options.picture,
        });
        send(serverStatus({ timeZone: "Asia/Tokyo", exitCity: "东京", exitCountry: "日本" }));
        options.send = send;
        options.leave = () => socket.terminate();
      },
    };
    return options;
  };
const ready = (page) => page.locator('#mirror-host[data-input-ready="true"]').waitFor();

await draw("session", inSession(), async ({ page, options, open, button, press, shot }) => {
  await ready(page);
  await shot("session-page");
  await press(page.locator("#shell-status"));
  await page
    .getByText(/^\d+ ms$/)
    .first()
    .waitFor();
  await shot("session-connection");
  await press(page.getByText("诊断", { exact: true }));
  await shot("session-connection-diagnostics");
  await press(page.locator("#shell-status"));
  await button("菜单");
  await shot("session-menu");
  await button("菜单");
  await open("我的账号");
  await shot("session-panel");
  await button("关闭我的账号");
  const { clientWidth: width, clientHeight: height } = await page
    .locator("#mirror-host")
    .evaluate(({ clientWidth, clientHeight }) => ({ clientWidth, clientHeight }));
  options.picture = await photograph({ width, height });
  await press(page.locator('[data-view-mode]:visible:not([aria-pressed="true"])'));
  await page.locator("#mirror-host canvas").waitFor();
  await shot("session-picture");
});
await draw("session-tabs", inSession({ tabs: TABS }), async ({ page, shot }) => {
  await ready(page);
  await shot("session-tabs");
});
await draw(
  "session-bars",
  inSession({ tabs: TABS }),
  async ({ page, options, button, press, shot }) => {
    await ready(page);
    await button("菜单");
    await press(page.locator("#bars-put-away"));
    await shot("session-bars-put-away");
    await page.getByText("顶栏在这里").waitFor({ state: "detached" });
    // Its own time to withdraw, which `animations: "disabled"` does not wait for.
    await page.waitForTimeout(3_600);
    await shot("session-bars-ball");
    const ball = page.locator("#ball > button");
    await press(ball);
    await shot("session-bars-open");
    await press(page.locator("#shell-status"));
    await shot("session-bars-connection");
    await press(page.locator("#shell-menu-toggle"));
    await shot("session-bars-menu");
    await page.keyboard.press("Escape");
    await press(page.getByLabel("Address"));
    await shot("session-bars-address");
    await page.keyboard.press("Escape");
    const { id: tab, url } = PLAN;
    options.send({ t: "chrome", tab, url, loading: true, canBack: true, canFwd: false });
    await page.locator("#ball > [data-busy]").waitFor();
    await shot("session-bars-loading", { busy: true });
    options.send({ t: "chrome", tab, url, loading: false, canBack: true, canFwd: false });
    await ball.focus();
    await page.keyboard.press("ArrowLeft");
    for (let step = 0; step < 8; step++) await page.keyboard.press("ArrowUp");
    await press(ball);
    await shot("session-bars-open-left");
    await press(ball);
    options.online = false;
    options.leave();
    await page.getByRole("button", { name: "重新连接中" }).waitFor();
    await shot("session-bars-lost");
  },
);
await draw("session-failed-page", inSession(), async ({ page, options, shot }) => {
  await ready(page);
  const { id: tab, url } = PLAN;
  options.send({
    t: "chrome",
    tab,
    url,
    loading: false,
    canBack: true,
    canFwd: false,
    failed: true,
  });
  await page.locator("#page-load-failed").waitFor();
  await shot("session-page-failed");
});
await draw(
  "session-login",
  inSession({
    first: ({ pathname }, _request, response) =>
      pathname === "/api/remote-cc/logins" &&
      sendJson(response, {
        logins: [{ id: "l", profileId: "default", status: "waiting", tokenName: "办公室 MacBook" }],
      }),
  }),
  async ({ page, shot }) => {
    await ready(page);
    await page.locator(".shell-banner").waitFor();
    await shot("session-banner");
  },
);

const opening = (answer) =>
  inSession({
    first: ({ pathname }, _request, response) =>
      pathname === "/api/client/session" && answer(response),
  });
await draw(
  "session-starting",
  opening(() => true),
  async ({ page, shot }) => {
    await page.getByText("正在打开独立会话…").waitFor();
    await shot("session-starting", { busy: true });
  },
);
await draw(
  "session-error",
  opening((response) =>
    sendJson(
      response,
      {
        code: "CLIENT_RESOURCES",
        ownedSessions: [
          { sid: "client-1", label: "独立会话 1" },
          { sid: "client-2", label: "独立会话 2" },
        ],
      },
      503,
    ),
  ),
  async ({ page, shot }) => {
    await page.getByRole("heading", { name: "暂时无法打开会话" }).waitFor();
    await shot("session-error");
  },
);
await draw(
  "session-closed",
  () => ({ ...inSession()(), path: "/?closed=1" }),
  async ({ page, shot }) => {
    await page.getByRole("heading", { name: "当前会话已结束" }).waitFor();
    await shot("session-closed");
  },
);

/** The first upload stops half way, the next one fails. */
function uploads() {
  let served = 0;
  return inSession({
    async first({ pathname }, request, response) {
      if (request.method !== "POST" || !pathname.startsWith("/s/client-1/u/")) return;
      if (served++) return response.writeHead(500, { connection: "close" }).end();
      let received = 0;
      for await (const chunk of request)
        if ((received += chunk.length) > Number(request.headers["content-length"]) * 0.6)
          return new Promise(() => {});
      return true;
    },
  })();
}
await draw("session-upload", uploads, async ({ page, options, button, shot }) => {
  const ask = async () => {
    options.send(filePick("plan"));
    await page.getByRole("button", { name: "选择本机文件" }).waitFor();
  };
  const choose = (bytes) =>
    page.locator("#local-file-picker").setInputFiles({
      name: "十二月的照片.zip",
      mimeType: "application/zip",
      buffer: Buffer.alloc(bytes),
    });
  // Then a page asks for files as if nobody had just pressed anything: the browser refuses to open
  // its picker, and a card asks for a tap.
  await page.addInitScript(() => delete HTMLInputElement.prototype.showPicker);
  await page.reload();
  await ready(page);
  await ask();
  await shot("session-upload");
  await choose(24 * 1024 ** 2);
  await page.locator('#upload-progress[value]:not([value="0"])').waitFor();
  await shot("session-uploading");
  await button("取消上传");
  await ask();
  await choose(10);
  await page.getByText("上传失败").waitFor();
  await shot("session-upload-failed");
});

const download = (id, name, fields) => ({
  t: "download",
  id,
  name,
  recv: 4_800_000,
  total: 4_800_000,
  state: "done",
  href: `/s/client-1/d/${id}`,
  ...fields,
});
await draw(
  "session-downloads",
  inSession({
    first: ({ pathname }, _request, response) =>
      pathname === "/s/client-1/downloads" &&
      sendJson(response, [
        download("d1", "十二月的照片.zip", { state: "active", recv: 31e6, total: 74e6 }),
        download("d2", "旅行计划.pdf"),
        download("d3", "一份名字很长的会议记录和它的全部附件（最终版）.docx", {
          state: "canceled",
        }),
      ]),
  }),
  async ({ page, shot }) => {
    await ready(page);
    await page.getByRole("heading", { name: "下载文件" }).waitFor();
    await shot("session-downloads");
  },
);

await draw(
  "session-notify",
  inSession({
    first({ pathname }, request, response) {
      if (pathname !== "/s/client-1/notify") return;
      if (request.method === "POST") return response.writeHead(204).end();
      const ask = { t: "notify-ask", id: "ask", tab: "plan", origin: "https://notes.example.com" };
      response.writeHead(200, { "content-type": "text/event-stream" });
      return response.write(`data: ${JSON.stringify(ask)}\n\n`);
    },
  }),
  async ({ page, shot }) => {
    await ready(page);
    await page.locator("#notify-prompt").waitFor();
    await shot("session-notify");
  },
);

await draw("session-ask", inSession(), async ({ page, options, shot }) => {
  let ask;
  const show = async (surface, kind, fields) => {
    if (ask) options.send({ t: "page-ask-end", id: ask.id });
    options.send((ask = pageAsk(kind, "plan", fields)));
    await page.locator(".ask-card").waitFor();
    // Its buttons take no press at first.
    await page.locator(".ask-card :disabled").first().waitFor({ state: "detached" });
    await shot(`session-ask-${surface}`);
  };
  const [one, long] = [
    "studio@example.com",
    "一个名字很长的账号 a-very-long-account-name@mail.example.com",
  ].map((name) => ({ id: name, name }));
  await ready(page);
  await show("passkey-create", "passkey-create");
  await show("passkey-create-other", "passkey-create", { savable: false });
  await show("passkey-get", "passkey-get", { saved: [one] });
  await show("passkey-get-several", "passkey-get", { saved: [one, long] });
  await show("passkey-get-none", "passkey-get");
  await show("alert", "alert");
  await show("alert-again", "alert", {
    again: true,
    message: Array.from({ length: 30 }, (_, line) => `${line + 1}. 这一行是网页写的`).join("\n"),
  });
  await show("confirm", "confirm");
  await show("confirm-again", "confirm", { again: true });
  await show("prompt", "prompt");
  await show("prompt-embedded", "prompt", { embedded: true });
  await show("leave", "beforeunload");
});

await browser.close();
clearTimeout(watchdog);
console.log(`${pictures.length} pictures in artifacts/gallery`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
