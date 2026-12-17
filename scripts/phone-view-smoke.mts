// The phone view over a page shaped like claude.ai's Code session: the same test ids, a transcript
// that renders only the rows near its scroll position, tool rows that open, and a composer that
// sends on Enter. One temporary Chrome records it, the gateway's hub and input relay carry it, and
// a phone-sized viewer shows it. Checks what the view shows and what its taps and sends do there.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import type { AgentMsg, Down, Up } from "../packages/protocol/src/index";
import { TabHub } from "../packages/gateway/src/hub/tabhub";
import { createInputRelay, type InputMsg } from "../packages/gateway/src/input/relay";
import { serveViewerFile, viewerDist } from "./viewer-dist.mjs";
import { artifactPath, writeArtifact } from "./lib/artifacts.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { smokeLiveTree } from "./lib/live-tree.mts";
import {
  INPUT_TYPES,
  WebSocketServer,
  answerPing,
  applyView,
  greetViewer,
  recordPage,
} from "./lib/fixture-mirror.mts";
import { createAckHarness, smokeAckMode } from "./lib/ack-harness.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use limited-run.sh");
const root = viewerDist();
const remoteUrl = "https://claude.ai/code/session_fixture";
const ROWS = 40;
const ROW_PX = 120;

// claude.ai's Code page, reduced to what the view reads. Rows outside the scroll window are not in
// the document, as with claude.ai's virtual transcript.
const remoteHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{margin:0;font:15px sans-serif}
#pane{position:absolute;inset:0 0 120px 0;overflow-y:auto}
#sizer{position:relative}
[data-testid=transcript-row]{position:absolute;left:0;right:0;padding:8px 12px;box-sizing:border-box}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.details[hidden]{display:none}
.cds-row-line{position:relative;padding:6px}
.cds-row-stretch{width:0;padding:0;border:0}
.cds-row-stretch::after{content:"";position:absolute;inset:0}
#bottom{position:absolute;left:0;right:0;bottom:0;height:120px;border-top:1px solid #ccc}
[data-testid=code-prompt-input]{min-height:40px;border:1px solid #888;margin:8px}
[data-testid=code-prompt-stop][hidden]{display:none}
#menu{position:absolute;top:40px;left:40px;background:#eee}
</style></head><body>
<main data-testid="primary-pane"><div id="pane" data-testid="pane-scroller"><div id="sizer"></div></div></main>
<div id="bottom">
  <div data-testid="code-working-line" data-turn-working="false"><span class="sr-only" role="status"></span></div>
  <div role="textbox" contenteditable="true" data-testid="code-prompt-input"><p><br></p></div>
  <div data-testid="code-prompt-trailing-controls">
    <div data-testid="code-prompt-send-cell"><button type="button" aria-label="Send" id="send">Send</button></div>
    <button type="button" data-testid="code-prompt-stop" aria-label="Stop" hidden>Stop</button>
  </div>
</div>
<script>
const ROWS = ${ROWS}, ROW_PX = ${ROW_PX};
const pane = document.getElementById("pane"), sizer = document.getElementById("sizer");
const composer = document.querySelector('[data-testid=code-prompt-input]');
const stop = document.querySelector('[data-testid=code-prompt-stop]');
const line = document.querySelector('[data-testid=code-working-line]');
window.entries = Array.from({ length: ROWS }, (_, i) => i % 2 === 0
  ? { kind: "user", text: "Question " + i }
  : { kind: "assistant", text: "Answer " + i, open: false });
window.sent = []; window.opened = 0; window.stopped = 0;
const rendered = new Map();
function rowHtml(entry, i) {
  const key = "msg_" + i;
  if (entry.kind === "user")
    return '<div data-entry-key="' + key + '"><div data-testid="user-message"><p>' + entry.text + '</p></div></div>';
  return '<div data-entry-key="' + key + '"><div data-testid="assistant-message" data-turn-key="' + key + '">'
    + '<p>' + entry.text + ' with <code>inline</code> code.</p><pre><code>const value = ' + i + '; // a long line that is wider than a phone screen, so it scrolls sideways</code></pre>'
    + '<div role="group" class="cds-row-line"><span class="label">Ran tool ' + i + '</span>'
    + '<button type="button" class="cds-row-stretch" data-testid="turn-row-open" data-row="' + i + '"></button></div>'
    + '<div class="details"' + (entry.open ? '' : ' hidden') + '>Tool output ' + i + '</div>'
    + '<span class="sr-only" role="status">done</span></div></div>';
}
function layout() {
  sizer.style.height = entries.length * ROW_PX + "px";
  const first = Math.max(0, Math.floor(pane.scrollTop / ROW_PX) - 2);
  const last = Math.min(entries.length - 1, Math.ceil((pane.scrollTop + pane.clientHeight) / ROW_PX) + 2);
  for (const [i, row] of rendered) if (i < first || i > last) { row.remove(); rendered.delete(i); }
  for (let i = first; i <= last; i++) {
    let row = rendered.get(i);
    const html = rowHtml(entries[i], i);
    if (!row) {
      row = document.createElement("div");
      row.dataset.testid = "transcript-row"; row.setAttribute("data-testid", "transcript-row");
      row.dataset.index = String(i);
      row.style.top = i * ROW_PX + "px";
      sizer.append(row); rendered.set(i, row);
    }
    if (row.dataset.html !== html) { row.innerHTML = html; row.dataset.html = html; }
  }
}
pane.addEventListener("scroll", layout);
document.addEventListener("click", (event) => {
  const open = event.target.closest('[data-testid=turn-row-open]');
  if (open) { const entry = entries[Number(open.dataset.row)]; entry.open = !entry.open; window.opened++; layout(); }
  if (event.target === stop) { window.stopped++; finish("Stopped"); }
});
let timer = null;
function finish(text) {
  clearTimeout(timer); stop.hidden = true; line.dataset.turnWorking = "false";
  line.querySelector('[role=status]').textContent = "";
  entries.push({ kind: "assistant", text, open: false }); layout(); pane.scrollTop = pane.scrollHeight;
}
composer.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey) return;
  event.preventDefault();
  const text = composer.innerText.trim();
  if (!text) return;
  window.sent.push(text);
  composer.innerHTML = "<p><br></p>";
  entries.push({ kind: "user", text }); layout(); pane.scrollTop = pane.scrollHeight;
  stop.hidden = false; line.dataset.turnWorking = "true";
  line.querySelector('[role=status]').textContent = "Thinking about it";
  timer = setTimeout(() => finish("Echo: " + text), 4000);
});
window.openMenu = (on) => {
  const existing = document.getElementById("menu");
  if (!on) { existing?.remove(); return; }
  const menu = document.createElement("div"); menu.id = "menu"; menu.setAttribute("role", "menu");
  menu.textContent = "Model menu"; document.body.append(menu);
};
layout(); pane.scrollTop = pane.scrollHeight; layout();
</script></body></html>`;

const server = createServer(async (request, response) => {
  const path = new URL(request.url!, "http://fixture").pathname;
  if (path === "/api/client/session") {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ sid: "client-1", label: "Phone view QA", sharedAccount: true }));
    return;
  }
  await serveViewerFile(root, path, response).catch(() => response.writeHead(404).end());
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
const wss = new WebSocketServer({ server, path: "/ws" });
const hub = new TabHub({ sessionId: "client-1", tabId: "code", liveTree: smokeLiveTree() });
const sockets = new Set<any>();
const checks: Record<string, boolean> = {};
let viewport = { w: 390, h: 700 };
const watchdog = setTimeout(() => process.exit(124), 180_000);
const broadcast = (message: Down) => {
  for (const socket of sockets) socket.send(JSON.stringify(message));
};
const waitFor = async <T,>(
  what: string,
  read: () => Promise<T | undefined | false>,
  ms = 10_000,
) => {
  for (const deadline = Date.now() + ms; ;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
try {
  const remote = await browser.newPage({ viewport: { width: 390, height: 700 } });
  const dispatches: Promise<unknown>[] = [];
  let acks: ReturnType<typeof createAckHarness> | undefined;
  const { sendCmd, cdp } = await recordPage(remote, {
    url: remoteUrl,
    html: remoteHtml,
    onMessage: (message: AgentMsg) => {
      const downs = hub.ingest(message);
      acks!.observe(downs);
      for (const down of downs) broadcast(down);
    },
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  hub.onNeedSnapshot(() => sendCmd("code", { cmd: "snapshot" }));
  acks = createAckHarness({ mode: smokeAckMode(), hub: () => hub, sendCmd });
  const relay = createInputRelay({
    ...acks.relayDeps,
    agentLink: { async *msgs() {}, sendCmd },
    send: async (_session, method, params) => cdp.send(method as never, params as never),
    sessionFor: () => "fixture",
    isDriver: () => true,
    allowsInput: () => true,
    noteInput: () => hub.noteInput(),
    viewportFor: () => viewport,
  });
  acks.attach(relay);
  let controlWork = Promise.resolve();
  let viewers = 0;
  wss.on("connection", (raw: any) => {
    sockets.add(raw);
    const viewerId = `phone-viewer-${++viewers}`;
    acks!.route(viewerId, (down) => raw.send(JSON.stringify(down)));
    raw.on("close", () => {
      sockets.delete(raw);
      acks!.route(viewerId, null);
    });
    const send = (text: string) => raw.send(text);
    greetViewer(send, {
      viewerId,
      caps: acks!.caps,
      tab: "code",
      title: "Fixture session",
      url: remoteUrl,
      hub,
    });
    send(
      JSON.stringify({
        t: "chrome",
        tab: "code",
        url: remoteUrl,
        loading: false,
        canBack: false,
        canFwd: false,
      }),
    );
    raw.on("message", (bytes: Buffer) => {
      const message = JSON.parse(bytes.toString()) as Up;
      answerPing(send, message);
      if (message.t === "view")
        controlWork = controlWork.then(async () => {
          viewport = { w: message.w, h: message.h };
          await applyView(message, hub, remote);
        });
      if (message.t === "resync-req")
        for (const down of hub.joinPayload()) raw.send(JSON.stringify(down));
      if (INPUT_TYPES.includes(message.t)) dispatches.push(relay(viewerId, message as InputMsg));
    });
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/?sid=client-1");
  const view = page.locator("section.nv");
  // Off until asked for: the page itself, with a button that turns the view on.
  await waitFor("the button that offers the view", async () =>
    page.locator(".nv-return").isVisible(),
  );
  checks.offByDefault = !(await view.isVisible());
  await page.locator(".nv-return").tap();
  await waitFor("the phone view", async () => view.isVisible());
  checks.shown = true;
  await waitFor("the last answer", async () =>
    (await view.locator(".nv-row").last().textContent())?.includes(`Answer ${ROWS - 1}`),
  );
  checks.latestRow = true;
  checks.codeScrollsSideways = await view
    .locator(".nv-row pre")
    .last()
    .evaluate(
      (pre) => getComputedStyle(pre).overflowX === "auto" && pre.scrollWidth > pre.clientWidth,
    );
  checks.noReaderOnlyText = !((await view.locator(".nv-row").last().textContent()) ?? "").includes(
    "done",
  );

  // A tool row opens on the page, and its output shows here.
  const openedBefore = await remote.evaluate(() => (window as any).opened);
  await view.locator(".nv-row .cds-row-line").last().tap();
  await waitFor(
    "the tool row opened on the page",
    async () => (await remote.evaluate(() => (window as any).opened)) > openedBefore,
  );
  await waitFor("the tool output here", async () =>
    (await view.locator(".nv-row").last().textContent())?.includes(`Tool output ${ROWS - 1}`),
  );
  checks.toolRowOpens = true;

  // A message typed here goes out as the page's own.
  const field = view.locator(".nv-composer textarea");
  await field.tap();
  await field.fill("你好，手机视图 hello");
  await view.locator(".nv-send").tap();
  const sent = await waitFor(
    "the page sent the message",
    async () => (await remote.evaluate(() => (window as any).sent as string[]))[0],
  );
  checks.sends = sent === "你好，手机视图 hello";
  await waitFor("the new message here", async () =>
    (await view.locator(".nv-user").last().textContent())?.includes("你好，手机视图"),
  );
  checks.sentRowShows = true;
  checks.composerCleared = (await field.inputValue()) === "";

  // While the turn runs, stop presses the page's stop button.
  await waitFor("the running status", async () => view.locator(".nv-status").isVisible());
  checks.status = ((await view.locator(".nv-status").textContent()) ?? "").includes("Thinking");
  await view.locator(".nv-stop").tap();
  await waitFor(
    "the page stopped",
    async () => (await remote.evaluate(() => (window as any).stopped)) === 1,
  );
  checks.stops = true;
  await waitFor(
    "the stop button went away",
    async () => !(await view.locator(".nv-stop").isVisible()),
  );

  // Reading up loads older rows from the page, and keeps the newer ones.
  const list = view.locator(".nv-list");
  for (let round = 0; round < 40; round++) {
    await list.evaluate((element) => (element.scrollTop = 0));
    await page.waitForTimeout(350);
    if (await view.locator('.nv-row[data-key="msg_0"]').count()) break;
  }
  checks.loadsOlder = (await view.locator('.nv-row[data-key="msg_0"]').count()) === 1;
  checks.keepsNewer = (await view.locator(".nv-row").count()) >= ROWS;
  checks.pageScrolledUp =
    (await remote.evaluate(() => document.getElementById("pane")!.scrollTop)) < ROW_PX * 5;
  await page.screenshot({ path: artifactPath("phone-view-top.png") });

  // A menu open on the page: the page shows itself until it closes.
  await remote.evaluate(() => (window as any).openMenu(true));
  await waitFor("the view gave way", async () => !(await view.isVisible()));
  await remote.evaluate(() => (window as any).openMenu(false));
  await waitFor("the view came back", async () => view.isVisible());
  checks.givesWayToMenus = true;

  // The page itself on request, and back.
  await view.locator(".nv-head-button").tap();
  await waitFor("the return button", async () => page.locator(".nv-return").isVisible());
  checks.leaves = !(await view.isVisible());
  await page.locator(".nv-return").tap();
  await waitFor("the view again", async () => view.isVisible());
  checks.returns = true;
  await list.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await page.waitForTimeout(500);
  await page.screenshot({ path: artifactPath("phone-view.png") });
  await Promise.all(dispatches);
  checks.noViewerErrors = errors.length === 0;
  const result = { checks, errors, inputKinds: undefined };
  await writeArtifact("phone-view-smoke.json", JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
} finally {
  clearTimeout(watchdog);
  hub.invalidateDocument();
  await browser.close();
  for (const socket of sockets) socket.terminate();
  await new Promise<void>((done) => wss.close(() => done()));
  await new Promise<void>((done) => server.close(() => done()));
}
