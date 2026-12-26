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
import { chromium, type BrowserContext, type Page } from "playwright";
import { type AgentMsg, type Up } from "../packages/protocol/src/index";
import { TabHub } from "../packages/gateway/src/hub/tabhub";
import { createInputRelay, type InputMsg } from "../packages/gateway/src/input/relay";
import { serveViewer } from "./lib/viewer-server.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { watchdog } from "./lib/wait.mts";
import {
  INPUT_TYPES,
  WebSocketServer,
  answerPing,
  applyView,
  greetViewer,
  recordPage,
} from "./lib/fixture-mirror.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use limited-run.sh");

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
/**
 * A long conversation in one tall element, and a composer that lies over its end, as in a code
 * session. The page's text is a little taller than the replay's, as with another font: far down,
 * the same fraction of the tall element is a long way further on.
 */
const longFixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
html,body{margin:0;height:100%;font:16px/1.4 sans-serif}
#pane{height:100%;overflow-y:auto;overflow-anchor:none}
#list{padding-bottom:180px}
.msg{width:60%;padding:8px 12px 16px}
.msg p{margin:0}
@media (min-resolution:1.5dppx){.msg p{line-height:1.385}}
#composer{position:absolute;inset:auto 0 0;height:130px;background:#eee}
#prompt{position:absolute;inset:0 0 56px;width:100%;box-sizing:border-box;border:0;background:none}
#send{position:absolute;right:12px;bottom:12px;width:44px;height:40px}
</style></head><body><div id="pane"><div id="list">
${Array.from({ length: 60 }, (_, i) => `<div class="msg"><p>${i}: ${lorem}</p></div>`).join("")}
</div></div><div id="composer"><textarea id="prompt" placeholder="Reply"></textarea><button id="send">Send</button></div>
<script>
window.clicks=[];
document.addEventListener('click',e=>{const el=e.target.closest('[id]');window.clicks.push({id:el?el.id:null,x:Math.round(e.clientX),y:Math.round(e.clientY)})},true);
</script></body></html>`;
const remoteUrl = "https://claude.ai/code/tap-target-fixture";

const { server, origin } = await serveViewer("Tap QA");
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
});
const timer = watchdog(270_000);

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
// TAP_DEVICES=iphone,desktop runs some of them; a name that is not a device fails at once.
const only = process.env.TAP_DEVICES?.split(",");
for (const name of only ?? [])
  assert.ok(
    devices.some((device) => device.label === name),
    `TAP_DEVICES: no device is called ${JSON.stringify(name)} (${devices.map((device) => device.label).join(", ")})`,
  );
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

/**
 * Presses beside the last messages, above the Send button: nothing is there, and nothing is to be
 * pressed in the page but the conversation.
 */
async function pressBlank(
  label: string,
  page: Page,
  remote: Page,
  device: Device,
  settle: () => Promise<void>,
): Promise<void> {
  for (const above of [12, 40, 72, 120, 200]) {
    const at = (await page.evaluate(`((above) => {
      const frame = document.querySelector("#mirror-host iframe");
      const doc = frame.contentDocument;
      const send = doc.querySelector("#send").getBoundingClientRect();
      const x = send.left + send.width / 2;
      const y = doc.querySelector("#composer").getBoundingClientRect().top - above;
      const rect = frame.getBoundingClientRect();
      const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
      return {
        x: rect.left + (frame.clientLeft + x) * scale,
        y: rect.top + (frame.clientTop + y) * scale,
        on: doc.elementFromPoint(x, y)?.id,
      };
    })(${above})`)) as { x: number; y: number; on: string };
    assert.equal(at.on, "list", `${label}: something is ${above} px above the composer`);
    if (device.phone) await page.touchscreen.tap(at.x, at.y);
    else await page.mouse.click(at.x, at.y);
    await settle();
    const clicks = (await remote.evaluate(() => (window as any).clicks.splice(0))) as {
      id: string | null;
    }[];
    console.log(`${label} ${above} px above the composer: ${JSON.stringify(clicks)}`);
    if (clicks.length !== 1 || clicks[0]!.id !== "list")
      failures.push(`${label}: ${above} px above the composer clicked ${JSON.stringify(clicks)}`);
  }
}

async function scenario(device: Device, keyboard: boolean, blank = false): Promise<void> {
  const label = `${device.label}${keyboard ? " keyboard" : ""}${blank ? " blank" : ""}`;
  const hub = new TabHub({ sessionId: "client-1", tabId: "tap", liveTree: false });
  const sockets = new Set<{ send(text: string): void }>();
  const dispatches: Promise<unknown>[] = [];
  const pointers: Up[] = [];
  let viewport = { w: device.width, h: device.height };
  /** What the replay has not been sent yet, while it is a moment behind the page. */
  let held = null as string[] | null;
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
    const { sendCmd, cdp } = await recordPage(remote, {
      url: remoteUrl,
      html: blank ? longFixture : fixture,
      onMessage: (message: AgentMsg) => {
        for (const down of hub.ingest(message)) {
          if (held !== null) held.push(JSON.stringify(down));
          else for (const socket of sockets) socket.send(JSON.stringify(down));
        }
      },
      // A page busy rendering answers a rect late.
      beforeCommand: async (command) => {
        if (command.cmd === "rect" && slowRects > 0) {
          slowRects--;
          await new Promise((done) => setTimeout(done, 250));
        }
      },
    });
    if (device.phone)
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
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
      const send = (text: string) => socket.send(text);
      greetViewer(send, { viewerId, tab: "tap", title: "Tap fixture", url: remoteUrl, hub });
      socket.on("message", (data: Buffer) => {
        const message = JSON.parse(String(data)) as Up;
        answerPing(send, message);
        if (message.t === "view")
          controlWork = controlWork.then(async () => {
            viewport = { w: message.w, h: message.h };
            await applyView(message, hub, remote);
          });
        if (message.t === "resync-req") hub.requestSnapshot("resync");
        if (message.t === "ptr" && message.kind !== "move") pointers.push(message);
        if (INPUT_TYPES.includes(message.t)) dispatches.push(relay(viewerId, message as InputMsg));
      });
    });
    context = await browser.newContext({
      viewport: { width: device.width, height: device.height },
      isMobile: device.phone,
      hasTouch: device.phone,
      deviceScaleFactor: device.dpr,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error(`${label} viewer error`, error.message));
    await page.goto(origin + "/?sid=client-1&inputlab=1");
    await page.waitForFunction(
      () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
    );
    await page.waitForFunction(
      (shown) =>
        document
          .querySelector<HTMLIFrameElement>("#mirror-host iframe")
          ?.contentDocument?.querySelector(shown) != null,
      blank ? "#send" : "#edit",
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
    if (blank) {
      await pressBlank(label, page, remote, device, settle);
      // Send lets presses through while there is nothing to send. It is pressed right after the first
      // letter, which the replay has not shown to enable it.
      const enable = (enabled: boolean) =>
        remote.evaluate((on) => {
          const send = document.querySelector<HTMLButtonElement>("#send")!;
          send.disabled = !on;
          send.style.pointerEvents = on ? "" : "none";
        }, enabled);
      await enable(false);
      await settle();
      held = [];
      await enable(true);
      const box = (await local.locator("#send").boundingBox())!;
      const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
      await (device.phone ? page.touchscreen.tap(...at) : page.mouse.click(...at));
      await settle();
      const clicks = (await remote.evaluate(() => (window as any).clicks.splice(0))) as {
        id: string | null;
      }[];
      console.log(`${label} Send, enabled just now: ${JSON.stringify(clicks)}`);
      if (clicks.length !== 1 || clicks[0]!.id !== "send")
        failures.push(`${label}: Send, enabled just now, clicked ${JSON.stringify(clicks)}`);
      return;
    }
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
    // The replay shows a change as it arrives. It waits for no clock and no frame, which a
    // workbench in a background tab does not even get.
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
    });
    await remote.evaluate(() => document.body.setAttribute("data-late", "shown"));
    await page
      .waitForFunction(
        () =>
          document.querySelector<HTMLIFrameElement>("#mirror-host iframe")?.contentDocument?.body
            .dataset.late === "shown",
        null,
        { polling: 50, timeout: 3_000 },
      )
      .catch(() => failures.push(`${label}: the replay waited for a frame to show a change`));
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
    await scenario(device, false, true);
  }
} finally {
  clearTimeout(timer);
  await browser.close();
  server.close();
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(
  "tap-target: Edit clicked once per tap, the toggle never, on phone and desktop, and changes shown as they arrive",
);
