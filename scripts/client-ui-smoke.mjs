// Isolated, local-only bootstrap fixture. Never attaches to B or the authenticated browser.
import assert from "node:assert/strict";
import { readJson, sendJson } from "./viewer-dist.mjs";
import { screenshot, writeArtifact } from "./lib/artifacts.mjs";
import { launchBrowser } from "./lib/chrome.mjs";
import { fakeNetwork } from "./lib/fake-network.mjs";
import { fakeProfiles, profile } from "./lib/fake-profiles.mjs";
import {
  filePick,
  passkeyAsk,
  pretendBrowser,
  remotePage,
  serverStatus,
  serveSession,
} from "./lib/fake-session.mjs";
import { startWorkbench } from "./lib/workbench.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use scripts/limited-run.sh");
const watchdog = setTimeout(() => {
  console.error("Client UI fixture timed out");
  process.exit(124);
}, 120000);
const events = [];
const creates = [];
const connections = [];
const slots = new Map();
const views = [];
const checks = {};
const layouts = {};
const pageErrors = [];
const uploadedFiles = [];
const canceledUploads = [];
const passkeyAnswers = [];
const waitForUploads = async (count) => {
  for (const deadline = Date.now() + 10_000; uploadedFiles.length < count;) {
    assert(Date.now() < deadline, `expected ${count} uploaded files, got ${uploadedFiles.length}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
let chooserOpened = false;
let workbench;
let browser;
let context;
let firstPage;
let failure;
let holdFirstCreate = true;
let statusTimer;
let statusSampledAt = 0;
let memoryPressure = false;

function deferred() {
  let release;
  const promise = new Promise((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release };
}
const firstCreateObserved = deferred();
const firstCreateGate = deferred();
const note = (kind, data = {}) => {
  const entry = { seq: events.length + 1, kind, ...data };
  events.push(entry);
  return entry;
};

const statusSample = () =>
  serverStatus({
    sampledAt: (statusSampledAt = Math.max(Date.now(), statusSampledAt + 1)),
    clientsOnline: new Set(
      connections
        .filter((entry) => !entry.closed && entry.socket.readyState === 1)
        .map((entry) => entry.sid),
    ).size,
    clientsAllocated: slots.size,
    cpuPercent: 30,
    cpuCount: 2,
    memoryUsedBytes: 1.2 * 1024 ** 3,
    memoryTotalBytes: 1.9 * 1024 ** 3,
    browserMemoryBytes: (memoryPressure ? 3.8 : 0.8) * 1024 ** 3,
    browserMemoryLimitBytes: 4 * 1024 ** 3,
  });
/** To every viewer. */
function broadcast(message) {
  const text = JSON.stringify(message);
  for (const socket of workbench.sockets) if (socket.readyState === 1) socket.send(text);
}
const broadcastStatus = () => broadcast(statusSample());

/** Sessions, their uploads and the server's status: what this smoke is about. */
async function serve(url, request, response) {
  if (url.pathname === "/api/status" && request.method === "GET")
    return sendJson(response, statusSample());
  if (url.pathname === "/api/client/session" && request.method === "POST") {
    const body = await readJson(request, { maxBytes: 16384 });
    assert.match(body.clientKey, /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i);
    assert.match(request.headers.cookie ?? "", /fixture-device=one-context/);
    const record = note("create-request", { clientKey: body.clientKey, sid: body.sid ?? null });
    creates.push(record);
    if (holdFirstCreate) {
      holdFirstCreate = false;
      firstCreateObserved.release(record);
      await firstCreateGate.promise;
    }
    let session = [...slots.values()].find((slot) => slot.clientKey === body.clientKey);
    if (!session && body.sid) session = slots.get(body.sid);
    if (!session) {
      if (memoryPressure) {
        note("memory-response", { clientKey: body.clientKey });
        const ownedSessions = [...slots.values()].map(({ sid, label }) => ({ sid, label }));
        return sendJson(response, { code: "CLIENT_RESOURCES", ownedSessions }, 503);
      }
      let slot = 1;
      while (slots.has(`client-${slot}`)) slot++;
      const sid = `client-${slot}`;
      session = { sid, label: `独立会话 ${slot}`, clientKey: body.clientKey };
      slots.set(sid, session);
    }
    note("create-response", { sid: session.sid, clientKey: body.clientKey });
    return sendJson(response, { sid: session.sid, label: session.label, sharedAccount: true });
  }
  if (url.pathname.startsWith("/api/client/session/") && request.method === "DELETE") {
    const sid = url.pathname.split("/").at(-1);
    assert(slots.has(sid), "DELETE must name an allocated fixture session");
    slots.delete(sid);
    note("delete-response", { sid });
    return response.writeHead(204, { "cache-control": "no-store" }).end();
  }
  const [, sid, path] = /^\/s\/(client-[12])\/(.*)$/.exec(url.pathname) ?? [];
  if (path === "uploads/prepare" && request.method === "POST") {
    const { tab } = await readJson(request, { maxBytes: 16384 });
    assert.equal(tab, `fixture-${sid}`);
    const pick = filePick(tab);
    for (const connection of connections)
      if (connection.sid === sid && !connection.closed) connection.send(pick);
    return sendJson(response, pick);
  }
  if (path?.startsWith("u/")) {
    if (request.method === "DELETE") return response.writeHead(204).end();
    assert.equal(request.method, "POST");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const name = decodeURIComponent(request.headers["x-mirror-file-name"]);
    // A slow upload, which the page offers to cancel; a canceled one is never stored.
    if (name.startsWith("慢")) {
      await new Promise((done) => setTimeout(done, 6000));
      if (response.destroyed || request.socket.destroyed) return canceledUploads.push(name);
    }
    if (name.startsWith("坏")) return response.writeHead(500).end();
    uploadedFiles.push({ sid, name, text: Buffer.concat(chunks).toString("utf8") });
    return response.writeHead(204).end();
  }
}

function accepts(url) {
  const sid = url.searchParams.get("sid");
  note("ws-upgrade", { sid, url: String(url) });
  return slots.has(sid);
}

const PAGE = "https://claude.fixture.invalid/new";
function connected(socket, url) {
  const sid = url.searchParams.get("sid");
  const { label } = slots.get(sid);
  for (const existing of connections)
    if (existing.sid === sid && !existing.closed && existing.socket.readyState === 1)
      existing.socket.close(4009, "Session opened in another page");
  const record = { ...note("ws-open", { sid }), socket, closed: false };
  connections.push(record);
  record.send = serveSession(socket, {
    sid,
    tabs: [{ id: `fixture-${sid}`, title: label, url: PAGE, active: true }],
    page: remotePage(
      "margin:0;padding:36px;box-sizing:border-box;background:#fafbf8;color:#3e5542;font-family:system-ui,sans-serif",
      ["h1", { style: "font-size:22px;font-weight:500" }, `${label} · 本地验收页面`],
      ["p", {}, "这是受控页面，仅验证会话启动与工具栏。没有连接服务器 B 或 Claude。"],
    ),
    onView: ({ w, h }) => views.push({ sid, w, h }),
    onMessage: ({ t, id, answer }) => t === "passkey-answer" && passkeyAnswers.push({ id, answer }),
  });
  broadcastStatus();
  socket.on("close", () => {
    record.closed = true;
    note("ws-close", { sid });
    broadcastStatus();
  });
}

/** The picker opens by itself soon after a click, and asks for a tap once that click is too old. */
async function askForFiles(page) {
  await page.evaluate(() =>
    fetch("/s/client-1/uploads/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tab: "fixture-client-1" }),
    }),
  );
  const deadline = Date.now() + 5_000;
  while (
    !chooserOpened &&
    !(await page.getByRole("button", { name: "选择本机文件" }).isVisible())
  ) {
    assert.ok(Date.now() < deadline, "the file picker neither opened nor asked for a tap");
    await page.waitForTimeout(50);
  }
  chooserOpened = false;
}

/** A site asks for a passkey: each answer the card offers reaches the gateway, once. */
async function checkPasskeys(page, viewButton) {
  const { send } = connections.findLast((entry) => entry.sid === "client-1" && !entry.closed);
  const tab = "fixture-client-1";
  const card = page.locator("#passkey-card");
  const answered = async (ask, press, answer) => {
    send(ask);
    await press();
    await card.waitFor({ state: "detached" });
    for (const deadline = Date.now() + 5_000; passkeyAnswers.at(-1)?.id !== ask.id;) {
      assert(Date.now() < deadline, "the passkey answer did not arrive");
      await page.waitForTimeout(20);
    }
    assert.deepEqual(passkeyAnswers.at(-1).answer, answer);
    // As the gateway does after any answer.
    send({ t: "passkey-ask-end", id: ask.id });
  };
  const press = (name) => () => card.getByRole("button", { name, exact: true }).click();

  // A browser that cannot sign for another site is not asked to.
  await pretendBrowser(page, "Firefox", "Linux");
  const saved = [
    { id: "A".repeat(43), name: "studio@example.com" },
    { id: "B".repeat(43), name: "backup@example.com" },
  ];
  const useDevice = card.getByRole("button", { name: "用这台设备", exact: true });
  await answered(
    passkeyAsk("get", tab, { saved }),
    async () => {
      await card.getByText("claude.ai 想用通行密钥登录").waitFor();
      assert.equal(await useDevice.count(), 0);
      await press("用「backup@example.com」登录")();
    },
    { by: "profile", credential: saved[1].id },
  );
  await viewButton("px").click();
  await page.locator('#shell-bar [data-view-mode="px"][data-current="true"]').waitFor();
  await answered(
    passkeyAsk("create", tab),
    async () => {
      await card.getByText("账号：studio@example.com").waitFor();
      await press("保存到「测试浏览器」")();
    },
    { by: "profile" },
  );
  await viewButton("dom").click();
  await page.locator('#shell-bar [data-view-mode="dom"][data-current="true"]').waitFor();
  await answered(passkeyAsk("create", tab), press("取消"), { error: "NotAllowedError" });
  // A page may ask between the two presses of a double-click: the second is not an answer.
  const hasty = passkeyAsk("create", tab);
  const at = async (ask) => {
    send(ask);
    const box = await card.getByRole("button", { name: "保存到「测试浏览器」" }).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  await page.mouse.move(...(await at(hasty)));
  send({ t: "passkey-ask-end", id: hasty.id });
  await card.waitFor({ state: "detached" });
  await page.mouse.down();
  await page.mouse.up();
  await answered(
    hasty,
    async () => {
      await card.waitFor();
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      await page.waitForTimeout(100);
      assert.notEqual(passkeyAnswers.at(-1).id, hasty.id, "a double-click answered the site");
      await press("保存到「测试浏览器」")();
    },
    { by: "profile" },
  );

  // Whose site it is stands at the end of the host; what cannot be kept is not offered to be.
  const long = `accounts.google.com.${"a".repeat(60)}.${"b".repeat(60)}.evil.test`;
  const elsewhere = passkeyAsk("create", tab, { origin: `https://${long}`, savable: false });
  send(elsewhere);
  await card.getByText(`${long} 想创建通行密钥`).waitFor();
  assert.equal(await card.evaluate((element) => element.scrollWidth - element.clientWidth), 0);
  assert.deepEqual(await card.getByRole("button").allInnerTexts(), ["取消"]);
  await card.getByText("不能保存到「测试浏览器」，请换一种方式。").waitFor();
  send({ t: "passkey-ask-end", id: elsewhere.id });
  await card.waitFor({ state: "detached" });

  // A tab in the background asks nobody; what the site withdraws goes away.
  send(passkeyAsk("create", "another-tab"));
  const withdrawn = passkeyAsk("get", tab);
  send(withdrawn);
  await card.getByText("「测试浏览器」里没有能用的通行密钥，请换一种方式。").waitFor();
  assert.equal(await card.count(), 1);
  send({ t: "passkey-ask-end", id: withdrawn.id });
  await card.waitFor({ state: "detached" });

  // A Chrome that could be allowed says how, and asks no WebAuthn before it is. On Windows and
  // macOS only a company's management allows it: nothing there to press or to run.
  await page.evaluate(() => {
    navigator.credentials.create = () => {
      throw new Error("asked without permission");
    };
  });
  for (const [platform, allows] of [
    ["Windows", false],
    ["macOS", false],
    ["Linux", true],
  ]) {
    await pretendBrowser(page, "Google Chrome", platform);
    const ask = passkeyAsk("create", tab);
    send(ask);
    await card.waitFor();
    assert.equal(await useDevice.count(), Number(allows), platform);
    if (allows) {
      await useDevice.click();
      const command = await card.locator(".command").innerText();
      assert.match(command, /^sudo .*\/etc\/opt\/chrome\/policies/);
      assert(command.includes(`"${workbench.origin}"`), command);
    }
    send({ t: "passkey-ask-end", id: ask.id });
    await card.waitFor({ state: "detached" });
  }

  // One that is allowed keeps the extension; its dialog closes with the card.
  await page.evaluate(() => {
    const extensions = { remoteDesktopClientOverride: {} };
    PublicKeyCredential.parseCreationOptionsFromJSON = (json) => ({ ...json, extensions });
    navigator.credentials.create = ({ publicKey, signal }) =>
      new Promise((resolve, reject) => {
        signal.onabort = () => (window.__passkeyDialogClosed = true);
        window.__passkeyDialog = { publicKey, resolve, reject };
      });
  });
  const dialog = (answer) => page.evaluate(answer);
  await answered(
    passkeyAsk("create", tab),
    async () => {
      await useDevice.click();
      await card.getByRole("button", { name: "在这台设备上确认…" }).waitFor();
      await dialog(() => window.__passkeyDialog.reject(new DOMException("", "NotAllowedError")));
      await card.getByText("没有完成，可以再试一次").waitFor();
      await useDevice.click();
      await dialog(() => {
        const { publicKey, resolve } = window.__passkeyDialog;
        resolve({ toJSON: () => ({ id: publicKey.user.name }) });
      });
    },
    { by: "device", response: '{"id":"studio@example.com"}' },
  );
  await dialog(() => (window.__passkeyDialogClosed = false));
  await answered(
    passkeyAsk("create", tab),
    async () => {
      await useDevice.click();
      await press("取消")();
    },
    { error: "NotAllowedError" },
  );
  assert.equal(await dialog(() => window.__passkeyDialogClosed), true);
  assert.equal(passkeyAnswers.length, 6);
}

async function ready(page, sid) {
  await page.waitForFunction((expectedSid) => {
    return (
      new URL(location.href).searchParams.get("sid") === expectedSid &&
      document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true"
    );
  }, sid);
}

async function captureHeader(page, name, viewport) {
  await page.bringToFront();
  await page.setViewportSize(viewport);
  await page.waitForTimeout(500);
  await ready(page, "client-1");
  const layout = await page.evaluate(() => {
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom,
      };
    };
    const header = document.querySelector("#shell-bar");
    const host = document.querySelector("#mirror-host");
    return {
      width: innerWidth,
      height: innerHeight,
      header: box(header),
      host: box(host),
      address: box(document.querySelector('#urlbar input[aria-label="Address"]')),
      tabTitle: box(document.querySelector('.browser-tab[data-active="true"] .tab-title')),
      // Phones show only the current view's button; it switches views itself.
      views: [...document.querySelectorAll("#shell-bar [data-view-mode]")].filter((element) =>
        element.checkVisibility(),
      ).length,
      controls: [
        ...[...document.querySelectorAll("#shell-bar [data-view-mode]")].filter((element) =>
          element.checkVisibility(),
        ),
        document.querySelector("#shell-menu-toggle"),
        document.querySelector("#shell-status"),
        ...document.querySelectorAll("#new-tab, #new-temp-tab, #urlbar button"),
      ].map((element) => {
        const rect = box(element);
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const id = element.dataset.viewMode ?? (element.id || element.ariaLabel);
        return {
          id,
          ...rect,
          inHeader: header.contains(element),
          hit: hit !== null && (hit === element || element.contains(hit)),
        };
      }),
    };
  });
  layouts[name] = layout;
  assert(layout.header.bottom <= layout.host.y + 1, `${name}: header overlaps the content`);
  assert(layout.tabTitle.width >= 20, `${name}: active tab title is squeezed out`);
  assert.equal(layout.views, viewport.width <= 760 ? 1 : 2, `${name}: view buttons`);
  for (const control of layout.controls) {
    assert(control.width > 0 && control.height > 0, `${name}: ${control.id} has no visible size`);
    assert(
      control.x >= 0 && control.right <= layout.width + 1,
      `${name}: ${control.id} clips horizontally`,
    );
    assert(
      !control.inHeader ||
        (control.y >= layout.header.y - 1 && control.bottom <= layout.header.bottom + 1),
      `${name}: ${control.id} clips vertically`,
    );
    assert(
      viewport.width > 760 || (control.width >= 40 && control.height >= 40),
      `${name}: ${control.id} is too small for a finger`,
    );
    assert(control.hit, `${name}: ${control.id} is covered by another control`);
  }
  await screenshot(page, `client-ui-${name}.png`);
}

try {
  const profiles = fakeProfiles({
    accounts: [profile("default", "测试浏览器", { proxyId: "fixture-proxy" })],
    proxies: [{ id: "fixture-proxy", name: "测试出口" }],
  });
  workbench = await startWorkbench({
    services: [serve, profiles.serve, fakeNetwork().serve],
    pageHeaders: { "set-cookie": "fixture-device=one-context; Path=/; HttpOnly; SameSite=Lax" },
    accepts,
    connected,
  });
  const { origin } = workbench;
  statusTimer = setInterval(broadcastStatus, 3_000);
  browser = await launchBrowser();
  context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  // These checks exercise the DOM view, which is also the default.
  await context.addInitScript(() => {
    // The first about:blank document has an opaque origin and no storage.
    try {
      localStorage.setItem("mirror.view-mode.v2", "dom");
    } catch {}
  });
  context.on("page", (page) => {
    page.setDefaultTimeout(20000);
    page.on("pageerror", (error) => pageErrors.push(error.message));
  });
  await context.addInitScript(() => {
    const trace = [];
    window.__clientUiTrace = trace;
    const record = (kind, extra = {}) => trace.push({ seq: trace.length + 1, kind, ...extra });
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : (input.url ?? String(input)),
        location.href,
      );
      const tracked =
        url.pathname.startsWith("/api/client/session") || url.pathname === "/api/status";
      const method = init?.method ?? "GET";
      if (tracked) record("api-call", { method, path: url.pathname });
      const response = await nativeFetch(input, init);
      if (tracked) record("api-response", { method, status: response.status });
      return response;
    };
    const nativeClose = WebSocket.prototype.close;
    WebSocket.prototype.close = function (...args) {
      record("ws-close-call", { url: this.url });
      return nativeClose.apply(this, args);
    };
  });
  firstPage = await context.newPage();
  firstPage.on("filechooser", () => {
    chooserOpened = true;
  });
  await firstPage.goto(`${origin}/?new=1`);
  await firstPage.locator("button.profile-card[data-exit-required]").click();
  const firstRequest = await firstCreateObserved.promise;
  await firstPage.waitForTimeout(250);
  assert.equal(
    events.filter((event) => event.kind === "ws-upgrade").length,
    0,
    "WS opened before allocation responded",
  );
  assert.equal(
    await firstPage.locator("#client-session-overlay").getAttribute("data-phase"),
    "starting",
  );
  assert.equal(new URL(firstPage.url()).searchParams.has("new"), false);
  checks.apiBeforeWebSocket = true;
  firstCreateGate.release();
  await ready(firstPage, "client-1");

  const secondPage = await context.newPage();
  await secondPage.goto(`${origin}/?new=1`);
  await secondPage.locator("button.profile-card[data-exit-required]").click();
  await ready(secondPage, "client-2");
  const secondRequest = creates.find((request) => request.clientKey !== firstRequest.clientKey);
  assert(secondRequest, "The second tab reused the first client key");
  assert.notEqual(firstRequest.clientKey, secondRequest.clientKey);
  assert.equal(new URL(secondPage.url()).searchParams.has("new"), false);
  assert.deepEqual(
    connections
      .filter((connection) => !connection.closed)
      .map(({ sid }) => sid)
      .sort(),
    ["client-1", "client-2"],
  );
  for (const sid of ["client-1", "client-2"]) {
    const reply = events.find((event) => event.kind === "create-response" && event.sid === sid);
    const upgrade = events.find((event) => event.kind === "ws-upgrade" && event.sid === sid);
    assert(reply && upgrade && reply.seq < upgrade.seq, `${sid}: allocation must precede its WS`);
  }
  checks.independentNewTabsAndSidSockets = true;

  const beforeRefresh = creates.length;
  await firstPage.reload();
  await ready(firstPage, "client-1");
  assert.equal(creates.length, beforeRefresh + 1);
  assert.equal(creates.at(-1).clientKey, firstRequest.clientKey);
  assert.equal(creates.at(-1).sid, "client-1");
  assert.equal(slots.size, 2);
  const address = firstPage.locator('#urlbar input[aria-label="Address"]');
  const remoteUrl = await address.inputValue();
  const title = "中文网页标题 · 即时更新";
  assert.equal(await firstPage.title(), slots.get("client-1").label);
  await address.fill("https://example.com/正在编辑");
  connections
    .find((entry) => entry.sid === "client-1" && !entry.closed)
    .send({ t: "tabs", tabs: [{ id: "fixture-client-1", title, url: remoteUrl, active: true }] });
  await firstPage.waitForFunction((title) => document.title === title, title);
  const tabTitle = firstPage.locator('.browser-tab[data-active="true"] .tab-title');
  assert.equal(await tabTitle.textContent(), title);
  assert.ok((await tabTitle.boundingBox()).width >= 20, "tab title has visible width");
  assert.equal(await address.inputValue(), "https://example.com/正在编辑");
  await address.fill(remoteUrl);
  await address.blur();
  assert.equal(await firstPage.locator(".address-site-title").count(), 0);
  checks.websiteTitleUpdatesWithoutReplacingAddressDraft = true;
  const viewButton = (mode) => firstPage.locator(`#shell-bar [data-view-mode="${mode}"]`);
  assert.deepEqual(
    await firstPage
      .locator("#shell-bar [data-view-mode]")
      .evaluateAll((buttons) => buttons.map((button) => button.dataset.viewMode)),
    ["dom", "px"],
  );
  // Switching views happens inside the unified page: no navigation, no reload.
  await firstPage.evaluate(() => (window.__samePage = true));
  await viewButton("dom").click();
  await ready(firstPage, "client-1");
  assert.equal(await firstPage.evaluate(() => window.__samePage), true);
  await askForFiles(firstPage);
  const uploadsBeforeDom = uploadedFiles.length;
  await firstPage.locator("#local-file-picker").setInputFiles([
    { name: "DOM附件一.txt", mimeType: "text/plain", buffer: Buffer.from("附件一") },
    { name: "DOM附件二.txt", mimeType: "text/plain", buffer: Buffer.from("附件二") },
  ]);
  // A finished upload leaves no notice behind.
  await waitForUploads(uploadsBeforeDom + 2);
  await firstPage.locator("#upload-panel").waitFor({ state: "hidden" });
  await firstPage.locator("#upload-progress").waitFor({ state: "hidden" });
  assert.equal(uploadedFiles.at(-2).name, "DOM附件一.txt");
  assert.equal(uploadedFiles.at(-1).text, "附件二");
  await viewButton("px").click();
  await firstPage.locator('#shell-bar [data-view-mode="px"][data-current="true"]').waitFor();
  await askForFiles(firstPage);
  const uploadsBeforePx = uploadedFiles.length;
  await firstPage.locator("#local-file-picker").setInputFiles({
    name: "图像附件.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("图像模式中文附件"),
  });
  await waitForUploads(uploadsBeforePx + 1);
  await firstPage.locator("#upload-panel").waitFor({ state: "hidden" });
  assert.equal(uploadedFiles.at(-1).text, "图像模式中文附件");
  // The card that asked for the file goes on to show its upload, with 取消上传, which stops it.
  await askForFiles(firstPage);
  const uploadsBeforeCancel = uploadedFiles.length;
  await firstPage.locator("#local-file-picker").setInputFiles({
    name: "慢附件.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("取消"),
  });
  const uploadCard = firstPage.locator("#upload-panel");
  await uploadCard.locator("#upload-progress").waitFor();
  await uploadCard.getByText("慢附件.txt", { exact: true }).waitFor();
  await uploadCard.getByRole("button", { name: "取消上传" }).click({ timeout: 4000 });
  await firstPage.locator("#upload-progress").waitFor({ state: "hidden" });
  await firstPage.locator("#upload-cancel").waitFor({ state: "hidden" });
  for (const deadline = Date.now() + 10_000; canceledUploads.length === 0;) {
    assert(Date.now() < deadline, "the canceled upload was not aborted");
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(uploadedFiles.length, uploadsBeforeCancel);
  checks.slowUploadCanBeCanceled = true;
  // After a failure another file is one press away: the page is asked for its attachment input again.
  const choose = async (name) => {
    const chooser = firstPage.waitForEvent("filechooser");
    await uploadCard.getByRole("button", { name: "重新选择文件" }).click();
    await (
      await chooser
    ).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from("再来一次") });
  };
  await askForFiles(firstPage);
  await firstPage.locator("#local-file-picker").setInputFiles({
    name: "坏附件.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("失败"),
  });
  await uploadCard.getByRole("alert").waitFor();
  assert.doesNotMatch(await uploadCard.innerText(), /HTTP|500/);
  await choose("坏附件 2.txt");
  await uploadCard.getByText("坏附件 2.txt", { exact: true }).waitFor();
  await uploadCard.getByRole("alert").waitFor();
  await choose("好附件.txt");
  await waitForUploads(uploadsBeforeCancel + 1);
  assert.equal(uploadedFiles.at(-1).name, "好附件.txt");
  await uploadCard.waitFor({ state: "hidden" });
  checks.failedUploadCanBeRepeated = true;
  await viewButton("dom").click();
  await firstPage.locator('#shell-bar [data-view-mode="dom"][data-current="true"]').waitFor();
  checks.domAndPixelAttachmentUploads = true;
  await checkPasskeys(firstPage, viewButton);
  checks.passkeyAnswersReachTheGateway = true;
  checks.refreshReusesSession = true;
  checks.actualModeNavigation = true;

  memoryPressure = true;
  broadcastStatus();
  const thirdPage = await context.newPage();
  await thirdPage.goto(`${origin}/?new=1`);
  await thirdPage.locator("button.profile-card[data-exit-required]").click();
  await thirdPage.getByRole("heading", { name: "暂时无法打开会话" }).waitFor();
  assert.equal(
    await thirdPage.locator("#client-session-overlay").getAttribute("data-phase"),
    "error",
  );
  assert.match(await thirdPage.locator("#client-session-overlay").innerText(), /服务器内存不足/);
  const ownedLinks = await thirdPage
    .locator(".client-session-actions a")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")).sort());
  assert.deepEqual(ownedLinks, ["/?sid=client-1", "/?sid=client-2"]);
  const thirdKey = creates.at(-1).clientKey;
  assert.notEqual(thirdKey, firstRequest.clientKey);
  assert.notEqual(thirdKey, secondRequest.clientKey);
  const beforeRetry = creates.length;
  const retryResponse = thirdPage.waitForResponse(
    (response) =>
      response.url().endsWith("/api/client/session") && response.request().method() === "POST",
  );
  await thirdPage.locator("#client-session-retry").click();
  assert.equal((await retryResponse).status(), 503);
  assert.equal(creates.length, beforeRetry + 1);
  assert.equal(creates.at(-1).clientKey, thirdKey);
  assert.equal(connections.filter((connection) => !connection.closed).length, 2);
  checks.memoryOverlayOwnedLinksAndStableRetry = true;

  const status = firstPage.locator("#shell-status");
  await firstPage.waitForFunction(
    () => document.querySelector("#shell-status")?.getAttribute("data-warn") === "true",
  );
  await status.click();
  assert.equal(await status.getAttribute("aria-expanded"), "true");
  const panel = firstPage.locator("#shell-connection");
  await panel.waitFor();
  assert.match(await panel.innerText(), /服务器内存紧张/);
  assert.match(await panel.innerText(), /网络往返/);
  // Server-wide numbers are for the admin's 「资源」 tab, not this popover.
  assert.doesNotMatch(await panel.innerText(), /在线设备|整机内存|服务内存|CPU/);
  await firstPage.locator("#shell-menu-toggle").click();
  await firstPage.locator("#shell-menu").waitFor();
  await panel.waitFor({ state: "hidden" });
  assert.doesNotMatch(await firstPage.locator("#shell-menu").innerText(), /服务状态|在线设备/);
  await firstPage.keyboard.press("Escape");
  await firstPage.locator("#shell-menu").waitFor({ state: "hidden" });
  // A press on the mirrored page, which is inside an iframe, closes the menu too. The page is in
  // standards mode like the remote one, so its body is only as tall as its content: press the root.
  await firstPage.locator("#shell-menu-toggle").click();
  await firstPage.locator("#shell-menu").waitFor();
  await firstPage
    .frameLocator("#mirror-host iframe")
    .locator("html")
    .click({ position: { x: 40, y: 300 } });
  await firstPage.locator("#shell-menu").waitFor({ state: "hidden", timeout: 3000 });
  checks.menuClosesOnPagePress = true;
  await status.click();
  await panel.waitFor();
  assert.equal(
    await firstPage.locator("#presence-chrome").count(),
    0,
    "Independent clients show legacy shared driver UI",
  );
  const readyStatusRequests = await firstPage.evaluate(
    () =>
      window.__clientUiTrace.filter(
        (entry) => entry.kind === "api-call" && entry.path === "/api/status",
      ).length,
  );
  const memoryStatusRequests = await thirdPage.evaluate(
    () =>
      window.__clientUiTrace.filter(
        (entry) => entry.kind === "api-call" && entry.path === "/api/status",
      ).length,
  );
  // A status pushed over the WebSocket clears the warning while the popover is open.
  memoryPressure = false;
  broadcastStatus();
  await firstPage.waitForFunction(
    () => !document.querySelector("#shell-connection")?.textContent?.includes("服务器内存紧张"),
  );
  memoryPressure = true;
  broadcastStatus();
  await firstPage.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  assert.equal(
    await firstPage.evaluate(() => document.activeElement?.id),
    "shell-status",
    "Escape returns focus to the status pill",
  );
  await thirdPage.waitForFunction(
    (before) =>
      window.__clientUiTrace.filter(
        (entry) => entry.kind === "api-call" && entry.path === "/api/status",
      ).length > before,
    memoryStatusRequests,
  );
  assert.equal(
    await firstPage.evaluate(
      () =>
        window.__clientUiTrace.filter(
          (entry) => entry.kind === "api-call" && entry.path === "/api/status",
        ).length,
    ),
    readyStatusRequests,
    "Ready page also polls HTTP status",
  );
  checks.liveWebSocketStatusAndMemoryHttpPolling = true;

  await firstPage.bringToFront();
  const headerHeight = await firstPage
    .locator("#shell-bar")
    .evaluate((header) => header.getBoundingClientRect().height);
  broadcast({ t: "px-capacity", available: false });
  await firstPage.waitForFunction(
    () => document.querySelector('#shell-bar [data-view-mode="px"]')?.disabled === true,
  );
  assert.equal(
    await firstPage
      .locator("#shell-bar")
      .evaluate((header) => header.getBoundingClientRect().height),
    headerHeight,
  );
  broadcast({ t: "px-capacity", available: true });
  await firstPage.waitForFunction(
    () => document.querySelector('#shell-bar [data-view-mode="px"]')?.disabled === false,
  );
  checks.pixelCapacityDisablesAndRestoresWithoutToolbarResize = true;

  await captureHeader(firstPage, "desktop", { width: 1360, height: 900 });
  await captureHeader(firstPage, "mobile", { width: 375, height: 812 });
  // On a phone the one visible view button switches to the other view, and says so.
  assert.equal(await viewButton("dom").getAttribute("aria-label"), "切换到画面");
  assert.equal(await viewButton("dom").getAttribute("aria-pressed"), null);
  await viewButton("dom").click();
  await firstPage.locator('#shell-bar [data-view-mode="px"][data-current="true"]').waitFor();
  assert.equal(await viewButton("dom").isVisible(), false);
  assert.equal(await viewButton("px").getAttribute("aria-label"), "切换到页面");
  await viewButton("px").click();
  await firstPage.locator('#shell-bar [data-view-mode="dom"][data-current="true"]').waitFor();
  // With 画面 unavailable, a tap explains instead of doing nothing.
  broadcast({ t: "px-capacity", available: false });
  await firstPage.waitForFunction(
    () => document.querySelector('#shell-bar [data-view-mode="px"]')?.disabled === true,
  );
  await viewButton("dom").click();
  await firstPage.locator(".shell-view-notice").getByText("画面暂时不可用，请稍后再试").waitFor();
  broadcast({ t: "px-capacity", available: true });
  await firstPage.waitForFunction(
    () => document.querySelector('#shell-bar [data-view-mode="px"]')?.disabled === false,
  );
  checks.phoneViewButtonSwitches = true;
  await firstPage.locator("#shell-menu-toggle").click();
  await firstPage.locator("#shell-menu").getByRole("button", { name: "深色", exact: true }).click();
  await firstPage.locator('#shell[data-theme="dark"]').waitFor();
  await firstPage.locator("#shell-menu").getByRole("button", { name: "浅色", exact: true }).click();
  await firstPage.locator('#shell[data-theme="light"]').waitFor();
  await firstPage.keyboard.press("Escape");
  checks.themeToggleKeepsGeometry = true;
  const settledViews = views.length;
  await firstPage.waitForTimeout(400);
  assert.equal(views.length, settledViews, "Toolbar layout causes continuing viewport requests");
  checks.desktopMobileHeaderLayoutAndStableViewport = true;

  assert.equal(await firstPage.locator("#end-client-session").count(), 0);
  assert.equal(await firstPage.locator("#upload-file").count(), 0);
  await firstPage.goto(origin + "/?closed=1");
  await firstPage.request.delete(origin + "/api/client/session/client-1");
  await firstPage.getByRole("heading", { name: "当前会话已结束" }).waitFor();
  const closedCreates = creates.length;
  const closedUpgrades = events.filter((event) => event.kind === "ws-upgrade").length;
  await firstPage.waitForTimeout(750);
  assert.equal(creates.length, closedCreates, "Ended UI automatically reclaimed a slot");
  assert.equal(
    events.filter((event) => event.kind === "ws-upgrade").length,
    closedUpgrades,
    "Ended UI kept reconnecting",
  );
  await firstPage.reload();
  await firstPage.getByRole("heading", { name: "当前会话已结束" }).waitFor();
  await firstPage.waitForTimeout(650);
  assert.equal(creates.length, closedCreates, "Reloading closed=1 allocated a session");
  assert.equal(slots.size, 1);
  checks.redundantToolbarButtonsRemovedAndClosedPageDoesNotReconnect = true;

  memoryPressure = false;
  await firstPage.locator("#client-session-reopen").click();
  await firstPage.locator("button.profile-card[data-exit-required]").click();
  await ready(firstPage, "client-1");
  assert.equal(creates.length, closedCreates + 1);
  assert.notEqual(creates.at(-1).clientKey, firstRequest.clientKey);
  assert.notEqual(creates.at(-1).clientKey, secondRequest.clientKey);
  assert.equal(slots.size, 2);
  assert.equal(new URL(firstPage.url()).searchParams.has("new"), false);
  checks.explicitReopenGetsNewKeyAndReleasedSlot = true;

  await thirdPage.goto(`${origin}/?sid=client-1`);
  await ready(thirdPage, "client-1");
  await firstPage.getByRole("heading", { name: "此会话已在另一页面打开" }).waitFor();
  assert.equal(
    await firstPage.locator("#client-session-overlay").getAttribute("data-phase"),
    "replaced",
  );
  assert.equal(await firstPage.locator("#mirror-host iframe, #mirror-host canvas").count(), 0);
  assert.equal(await firstPage.locator("#mirror-host").evaluate((host) => host.inert), true);
  assert.match(await firstPage.locator(".client-session-actions").innerText(), /另开独立会话/);
  const replacedCreates = creates.length;
  const replacedUpgrades = events.filter((event) => event.kind === "ws-upgrade").length;
  await firstPage.waitForTimeout(1_200);
  assert.equal(creates.length, replacedCreates, "Replaced page automatically reallocates");
  assert.equal(
    events.filter((event) => event.kind === "ws-upgrade").length,
    replacedUpgrades,
    "Replaced page fights the new owner by reconnecting",
  );
  assert.equal(connections.filter((entry) => entry.sid === "client-1" && !entry.closed).length, 1);
  checks.replacedPageTearsDownWithoutReclaiming = true;
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(workbench.errors, []);
} catch (error) {
  failure = error;
  if (firstPage && !firstPage.isClosed()) {
    await screenshot(firstPage, "client-ui-failure.png").catch(() => {});
  }
} finally {
  if (statusTimer) clearInterval(statusTimer);
  firstCreateGate.release();
  await browser?.close().catch(() => {});
  await workbench?.close();
  clearTimeout(watchdog);
  const report = {
    fixtureOnly: true,
    checks,
    layouts,
    pageErrors,
    creates,
    events,
    failure: failure ? String(failure.stack ?? failure) : null,
  };
  await writeArtifact("client-ui-smoke.json", JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      fixtureOnly: true,
      checks,
      screenshots: Object.keys(layouts),
      failure: report.failure,
    }),
  );
}
if (failure) throw failure;
