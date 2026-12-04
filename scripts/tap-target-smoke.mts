// A tap on a message's Edit button must reach that button in the page, and nothing else.
//
// claude.ai's message actions (Edit, Copy, Retry) sit in a toolbar the page reveals on hover and
// re-renders when the pointer comes to it; in a code session the composer and its permission-mode
// toggle are right below the last message. The replay is laid out a little differently from the
// page (here: a phone viewer's higher pixel density changes the messages' line height), so the
// same viewport point is a different element in each. One temporary Chrome runs the page with the
// real recorder and the in-process gateway relay; the viewer is a phone (touch, fitted replay,
// with and without the soft keyboard open) or a desktop (mouse). Each tap must click Edit once
// and never the toggle.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { createRequire } from "node:module";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createAgentBundle } from "../packages/agent/dist/index.js";
import {
  ChunkReassembler,
  type AgentMsg,
  type AgentCmdInput,
  type CmdRes,
  type Down,
  type Up,
} from "../packages/protocol/src/index";
import { TabHub } from "../packages/gateway/src/hub/tabhub";
import { createInputRelay, type InputMsg } from "../packages/gateway/src/input/relay";
import { viewerDist } from "./viewer-dist.mjs";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use limited-run.sh");
const require = createRequire(new URL("../packages/gateway/package.json", import.meta.url));
const { WebSocketServer } = require("ws");
const root = viewerDist();

const lorem =
  "Here is a longer message so that its lines wrap a few times on a phone, and its height depends on the line height the replay chooses for it.";
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
html,body{margin:0;height:100%;font:16px/1.4 sans-serif}
body{display:flex;flex-direction:column}
#pane{flex:1;min-height:0;overflow-y:auto;padding:0 12px}
.msg{margin:12px 0;padding:8px;background:#f3f1ea;border-radius:8px}
.msg p{margin:0}
/* The replay is denser on a phone (and a retina desktop) than the page: its lines are taller. */
@media (min-resolution:1.5dppx){.msg p{line-height:2.1}}
.actions{display:flex;gap:4px;justify-content:flex-end;height:32px;opacity:0;transition:opacity .1s}
.group:hover .actions,.group:focus-within .actions{opacity:1}
.actions button{height:32px;min-width:56px}
#composer{background:#fff}
#mode-toggle{display:block;width:100%;height:36px;margin:0}
#prompt{display:block;box-sizing:border-box;width:100%;height:84px}
/* The replay draws the composer shorter, so its conversation reaches 40px lower. */
@media (min-resolution:1.5dppx){#prompt{height:44px}}
</style></head><body><div id="pane">
${Array.from({ length: 6 }, (_, i) => `<div class="msg"><p>${i % 2 ? "Assistant" : "User"} ${i}: ${lorem}</p></div>`).join("")}
<div class="group" id="last"><div class="msg"><p>User: please edit me. ${lorem}</p></div>
<div class="actions" id="actions"></div></div>
</div><div id="composer"><button id="mode-toggle" onclick="window.toggles++">Ask permissions</button>
<textarea id="prompt" placeholder="Reply"></textarea></div>
<script>
window.clicks=[];window.toggles=0;window.renders=0;
const actions=document.getElementById('actions');
// As React does: the toolbar's buttons are new elements every time the pointer comes to it.
window.render=()=>{window.renders++;actions.innerHTML='<button id="copy">Copy</button><button id="edit">Edit</button><button id="retry">Retry</button>'};
window.render();
const last=document.getElementById('last');last.addEventListener('pointerenter',e=>{if(e.relatedTarget&&e.relatedTarget.isConnected&&!last.contains(e.relatedTarget))window.render()});
document.addEventListener('click',e=>{const el=e.target.closest('[id]');window.clicks.push({id:el?el.id:null,x:Math.round(e.clientX),y:Math.round(e.clientY),trusted:e.isTrusted})},true);
// What the page saw, for the log.
for(const t of ['mousedown','mouseup','pointerenter'])document.addEventListener(t,e=>{if(t==='pointerenter'&&e.target.id!=='last')return;const el=e.target.closest&&e.target.closest('[id]');(window.events||(window.events=[])).push(t+':'+(el?el.id:null)+':'+Math.round(e.clientY)+':r'+window.renders)},true);
const pane=document.getElementById('pane');pane.scrollTop=pane.scrollHeight;
</script></body></html>`;
const remoteUrl = "https://claude.ai/code/tap-target-fixture";

const server = createServer(async (request, response) => {
  const path = new URL(request.url!, "http://fixture").pathname;
  if (path === "/api/client/session") {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ sid: "client-1", label: "Tap QA", sharedAccount: true }));
    return;
  }
  const file = resolve(root, path === "/" ? "index.html" : "." + path);
  if (!file.startsWith(root + "/")) return void response.writeHead(403).end();
  try {
    const types: Record<string, string> = {
      ".js": "text/javascript",
      ".css": "text/css",
      ".html": "text/html",
    };
    const body = await readFile(file);
    response
      .writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? chromium.executablePath(),
  headless: true,
});
const watchdog = setTimeout(() => process.exit(124), 270_000);

interface Device {
  label: string;
  phone: boolean;
  width: number;
  height: number;
  dpr: number;
}
const devices: Device[] = [
  { label: "iphone", phone: true, width: 390, height: 844, dpr: 3 },
  { label: "pixel", phone: true, width: 412, height: 915, dpr: 2.625 },
  { label: "desktop", phone: false, width: 1280, height: 800, dpr: 2 },
];
const only = process.env.TAP_DEVICES?.split(",");
const failures: string[] = [];

/** Where the Edit button is drawn in the viewer's window, from the replay. */
const EDIT_IN_VIEWER = String.raw`() => {
  const frame = document.querySelector("#mirror-host iframe");
  const doc = frame.contentDocument;
  const edit = doc.querySelector("#edit");
  if (!edit) return null;
  const rect = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
  const box = edit.getBoundingClientRect();
  return {
    x: rect.left + (frame.clientLeft + (box.left + box.right) / 2) * scale,
    y: rect.top + (frame.clientTop + (box.top + box.bottom) / 2) * scale,
    shift: document.querySelector("#mirror-host").dataset.keyboardShift ?? null,
  };
}`;

async function scenario(device: Device, keyboard: boolean): Promise<void> {
  const label = `${device.label}${keyboard ? " keyboard" : ""}`;
  const chunks = new ChunkReassembler();
  const hub = new TabHub({ sessionId: "client-1", tabId: "tap", liveTree: false });
  const pending = new Map<number, (reply: CmdRes) => void>();
  const sockets = new Set<{ send(text: string): void }>();
  const dispatches: Promise<unknown>[] = [];
  const pointers: Up[] = [];
  let viewport = { w: device.width, h: device.height };
  let reqId = 0;
  /** What the replay has not been sent yet, while it is a moment behind the page. */
  let held: string[] | null = null;
  /** Rect answers still to come late, as from a page busy rendering. */
  let slowRects = 0;
  const remote = await browser.newPage({
    viewport: { width: device.width, height: device.height },
  });
  const wss = new WebSocketServer({ noServer: true });
  const upgrade = (request: any, socket: any, head: any) => {
    if (new URL(request.url, "http://x").pathname !== "/ws") return;
    wss.handleUpgrade(request, socket, head, (ws: any) => wss.emit("connection", ws));
  };
  server.on("upgrade", upgrade);
  let context: BrowserContext | undefined;
  try {
    await remote.exposeFunction("__mirror_emit", (payload: string) => {
      const message = chunks.add(payload);
      if (!message) return;
      if (message.kind === "cmdres") return void pending.get(message.reqId)?.(message);
      for (const down of hub.ingest(message as AgentMsg)) {
        if (held !== null) held.push(JSON.stringify(down));
        else for (const socket of sockets) socket.send(JSON.stringify(down));
      }
    });
    await remote.addInitScript({ content: createAgentBundle({ canvas: { enabled: false } }) });
    await remote.route(remoteUrl, (route) =>
      route.fulfill({ contentType: "text/html", body: fixture }),
    );
    await remote.goto(remoteUrl);
    await remote.waitForFunction(() => typeof (window as any).__mirror_cmd === "function");
    const cdp = await remote.context().newCDPSession(remote);
    if (device.phone)
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const sendCmd = async (_tab: string, command: AgentCmdInput): Promise<CmdRes> => {
      const id = ++reqId;
      if (command.cmd === "rect" && slowRects > 0) {
        slowRects--;
        await new Promise((done) => setTimeout(done, 250));
      }
      let timer: ReturnType<typeof setTimeout>;
      const response = new Promise<CmdRes>((done, fail) => {
        pending.set(id, done);
        timer = setTimeout(() => fail(new Error("fixture command timed out")), 5000);
      });
      try {
        const [result] = await Promise.all([
          response,
          remote.evaluate(
            ({ command, id }) => (window as any).__mirror_cmd({ ...command, reqId: id }),
            { command, id },
          ),
        ]);
        return result;
      } finally {
        clearTimeout(timer!);
        pending.delete(id);
      }
    };
    hub.onNeedSnapshot(() => sendCmd("tap", { cmd: "snapshot" }));
    const relay = createInputRelay({
      agentLink: { async *msgs() {}, sendCmd },
      send: async (_session, method, params) => cdp.send(method as never, params as never),
      sessionFor: () => "fixture",
      isDriver: () => true,
      allowsInput: () => true,
      noteInput: () => hub.noteInput(),
      viewportFor: () => viewport,
    });
    let controlWork = Promise.resolve();
    wss.on("connection", (socket: any) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      const viewerId = "tap-viewer";
      socket.send(
        JSON.stringify({
          t: "hello",
          viewerId,
          role: "driver",
          sessionId: "client-1",
          serverTs: Date.now(),
        }),
      );
      socket.send(
        JSON.stringify({
          t: "tabs",
          tabs: [{ id: "tap", title: "Tap fixture", url: remoteUrl, active: true }],
        }),
      );
      for (const down of hub.joinPayload()) socket.send(JSON.stringify(down));
      socket.on("message", (data: Buffer) => {
        const message = JSON.parse(String(data)) as Up;
        if (message.t === "ping")
          socket.send(
            JSON.stringify({
              t: "pong",
              id: message.id,
              sentTs: message.sentTs,
              serverTs: Date.now(),
            }),
          );
        if (message.t === "view")
          controlWork = controlWork.then(async () => {
            viewport = { w: message.w, h: message.h };
            hub.viewport = { ...viewport, dpr: 1 };
            await remote.setViewportSize({ width: message.w, height: message.h });
            hub.requestSnapshot("viewport");
          });
        if (message.t === "resync-req") hub.requestSnapshot("resync");
        if (message.t === "ptr" && message.kind !== "move") pointers.push(message);
        if (["ptr", "key", "text", "value", "scroll", "ime"].includes(message.t))
          dispatches.push(relay(viewerId, message as InputMsg));
      });
    });
    context = await browser.newContext({
      viewport: { width: device.width, height: device.height },
      isMobile: device.phone,
      hasTouch: device.phone,
      deviceScaleFactor: device.dpr,
    });
    await context.addInitScript(() => {
      try {
        localStorage.setItem("mirror.view-mode", "dom");
      } catch {}
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error(`${label} viewer error`, error.message));
    await page.goto(origin + "/?sid=client-1&inputlab=1");
    await page.waitForFunction(
      () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
    );
    await page.waitForFunction(
      () =>
        document
          .querySelector<HTMLIFrameElement>("#mirror-host iframe")
          ?.contentDocument?.querySelector("#edit") != null,
    );
    const settle = async () => {
      await Promise.all(dispatches);
      await page.waitForTimeout(250);
      await Promise.all(dispatches);
    };
    await settle();
    // The person scrolls the conversation to its end in what they see.
    const local = page.frameLocator("#mirror-host iframe");
    await local.locator("#pane").evaluate((pane) => {
      pane.scrollTop = pane.scrollHeight;
    });
    await settle();
    if (keyboard) {
      // The soft keyboard comes up over the composer (as on iOS and Android Chrome).
      await local.locator("#prompt").tap();
      await settle();
      const height = Math.round(device.height * 0.55);
      await page.evaluate(String.raw`((height) => {
        const visual = window.visualViewport;
        Object.defineProperty(visual, "height", { configurable: true, get: () => height });
        Object.defineProperty(visual, "offsetTop", { configurable: true, get: () => 0 });
        visual.dispatchEvent(new Event("resize"));
      })(${height})`);
      await page.waitForTimeout(400);
    }
    const states = ["as shown", "re-rendered", "busy page"] as const;
    for (const [index, state] of states.entries()) {
      const attempt = `${index + 1} (${state})`;
      if (keyboard) {
        // Typing in the composer, with the keyboard up: the replay is moved up over it.
        await local.locator("#prompt").tap();
        await settle();
      }
      const at = (await page.evaluate(`(${EDIT_IN_VIEWER})()`)) as {
        x: number;
        y: number;
        shift: string | null;
      } | null;
      assert.ok(at, `${label}: the replay shows no Edit button`);
      if (keyboard) assert.ok(Number(at.shift) > 0, `${label}: the keyboard moved nothing`);
      const before = await remote.evaluate(() => (window as any).clicks.length);
      // The page renders the toolbar anew (as while a reply streams in) and the replay has not
      // caught up yet: the Edit the person presses is one the page no longer has.
      const rerender = async () => {
        held = [];
        await remote.evaluate(() => (window as any).render());
      };
      if (device.phone) {
        if (state === "re-rendered") await rerender();
        if (state === "busy page") slowRects = 1;
        await page.touchscreen.tap(at.x, at.y);
      } else {
        // The mouse comes to Edit first: the page renders the toolbar for the hover, and the
        // replay shows that.
        await page.mouse.move(at.x, at.y, { steps: 4 });
        await settle();
        if (state === "re-rendered") await rerender();
        if (state === "busy page") slowRects = 1;
        await page.mouse.down();
        await page.mouse.up();
      }
      await settle();
      if (held !== null) {
        for (const text of held) for (const socket of sockets) socket.send(text);
        held = null;
        await settle();
      }
      const clicks = (await remote.evaluate(() => (window as any).clicks)).slice(before) as {
        id: string | null;
        x: number;
        y: number;
      }[];
      const editRect = await remote
        .locator("#edit")
        .evaluate((el) => JSON.stringify(el.getBoundingClientRect()));
      const where = JSON.stringify({
        at,
        clicks,
        editRect,
        pointers: pointers
          .splice(0)
          .map((m: any) => [m.kind, m.nodeId, m.rx, m.ry, m.vx, m.vy, m.anchors]),
        fallbacks: relay.rectFallbacksFor("tap"),
      });
      console.log(
        `${label} tap ${attempt}: ${where}`,
        await remote.evaluate(() => (window as any).events?.splice(0).join(" ")),
      );
      if (clicks.some((click) => click.id === "mode-toggle"))
        failures.push(`${label} tap ${attempt}: the tap clicked the toggle below Edit (${where})`);
      else if (clicks.filter((click) => click.id === "edit").length !== 1)
        failures.push(`${label} tap ${attempt}: Edit was not clicked once (${where})`);
      // Take the pointer away from the message again, as the person's finger lifts.
      await remote.mouse.move(1, 1);
      await settle();
    }
  } finally {
    server.off("upgrade", upgrade);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    await context?.close();
    await remote.close();
  }
}

try {
  for (const device of devices) {
    if (only && !only.includes(device.label)) continue;
    await scenario(device, false);
    if (device.phone) await scenario(device, true);
  }
} finally {
  clearTimeout(watchdog);
  await browser.close();
  server.close();
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("tap-target: Edit clicked once per tap, the toggle never, on phone and desktop");
