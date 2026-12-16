// A real ProseMirror composer in one temporary Chrome, mirrored to a desktop and a phone viewer
// through the real recorder, replay and gateway input relay. Several messages go out in a row,
// typing on straight after each send: each must reach the page once, as the page's input rules
// made it, the field sync must never fail, and both the page's composer and the one here must end
// up empty. Then one message at a time, sent every way a person sends one (Enter typed at once, a
// soft keyboard's Return with no key event, the send button, Ctrl+Enter, a page that clears after a
// round trip, a Backspace or an autocorrect just after sending): nothing may stay in either one.
//
// Input acks (MIRROR_INPUT_ACKS, "on" unless set) run as the gateway runs them, and the viewer's
// inputlab is checked: every input acknowledged once and in order, none refused, the page's field
// hash matching the replay's at the end of each burst, and the ack's round trip. A slow link
// (scripts/lib/slow-link.mts: SMOKE_RTT_MS, SMOKE_JITTER_MS, SMOKE_STALL_RATE) can sit between
// the gateway and the viewers. "slow-page" has the page apply IME text 400 ms late; "textarea"
// checks that a burst's last value is in the stream before its ack; "paste" pastes 60 lines into
// the composer, whose box scrolls (as claude.ai's does), and checks that both boxes stay at the
// caret, at the end, while more is typed, and stay where they are scrolled by hand. "keyboard"
// (phone) opens an emulated soft keyboard over the composer at the bottom of the page, one that
// shrinks the visual viewport and one that shrinks the window (SMOKE_KEYBOARD=visual or window
// picks one), and checks that the caret and the composer stay above it while typing, with no new
// viewport sent and the mirror never inert. "voice" presses the page's mic button after typing,
// and the page types what it hears into the composer by itself: nothing but the person's presses
// may reach the page meanwhile, and its dictation must not be ended. "midedit" (single-writer
// input; run it over a slow link, SMOKE_RTT_MS=300) deletes, types, replaces and puts lines in the
// middle of the text in the composer, a textarea, an input and a plain editing host, and checks
// from screenshots that the viewer shows the result where the page then does before the page has
// it, and that nothing moves when the page's answer lands.
//
// SMOKE_INPUT=proxy runs single-writer input (MIRROR_PROXY_INPUT=on: the viewer types into its
// local proxy, the page gets trusted keys and text only); "hybrid" runs hybrid input (the viewer
// asks for it with ?input=hybrid: the replay's own field is edited natively, the page gets trusted
// keys and text only, which every run then checks); "legacy" (the default) does neither.
// "after-enter" types on straight after Enter while the page clears its composer late: the text
// typed after Enter must end up in both composers, and the sent text never again (asserted for
// hybrid input, measured for the others). "remount" (hybrid input) has the page mount a new
// composer in place of the one Enter sent from, as scripts/compose-e2e.mjs does: typing on after
// each send, the keys keep going to the composer, each message reaches the page as typed, and the
// mirror is not rebuilt. With hybrid input,
// no run that only types and sends may rebuild the mirror (performance "mirror-rebuild").
// SMOKE_DEVICE=desktop|iphone|pixel picks the viewer device (Playwright's descriptors, on
// Chromium); COMPOSER_SMOKE_ONLY=gate runs the P1 gate (scripts/lib/proxy-gate.mts) on it and
// writes its measurements to SMOKE_GATE_OUT when set.
// Unless MIRROR_LIVE_TREE=0, the hub keeps the page's live tree, as the gateway does: hello says
// tree1, an editor's catch-up names its node and is answered with that node's subtree (or, once
// the page removed the node, the deltas the viewer lacks and caught-up), any other resync-req with
// the tab's state for this viewer alone; as on the gateway, each goes through the viewer's
// connection (viewerconn.ts), which holds one within a second of the last back. Each subtree must be at most 5 % of the
// whole snapshot's bytes; the runs report how many subtrees, catch-ups and rebuilds there were.
// MIRROR_LIVE_TREE_VERIFY=1 also checks the tree against the page after every run.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import {
  chromium,
  devices,
  type BrowserContextOptions,
  type CDPSession,
  type FrameLocator,
  type Page,
} from "playwright";
import { proxyGate } from "./lib/proxy-gate.mts";
import {
  CAP_LIVE_TREE,
  LOCAL_RESYNC_REASON,
  type AgentMsg,
  type Down,
  type Up,
} from "../packages/protocol/src/index";
import { encodeDownOnce, TabHub } from "../packages/gateway/src/hub/tabhub";
import { pageSyncMetrics } from "../packages/gateway/src/hub/live-tree/metrics";
import { createInputRelay, type InputMsg } from "../packages/gateway/src/input/relay";
import { ackCaps } from "../packages/gateway/src/input/acks";
import { CATCH_UP_INTERVAL_MS, ViewerConn } from "../packages/gateway/src/ws/viewerconn";
import { serveViewerFile, viewerDist } from "./viewer-dist.mjs";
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
import { describeLink, slowLinkConfig, slowSocket, type SlowSocket } from "./lib/slow-link.mts";
import {
  coverageProblems,
  createAckHarness,
  percentile,
  readLabScript,
  smokeAckMode,
  type AckHarness,
} from "./lib/ack-harness.mts";
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use limited-run.sh");
const root = viewerDist();
const composerScript = await readFile(
  new URL("./fixtures/prosemirror-composer.js", import.meta.url),
  "utf8",
);
const remoteHtml = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Composer</title>
<style>body{margin:0;font:16px sans-serif}#bar{position:fixed;bottom:0;left:0;right:0;padding:8px;background:#eee}
.ProseMirror{min-height:40px;border:1px solid #888;padding:6px;background:#fff;white-space:pre-wrap}
.ProseMirror p{margin:0}.is-empty::before{content:attr(data-placeholder);color:#999;float:left;height:0}
#thread{padding:8px 8px 120px;max-height:45vh;overflow:auto}
#scroller{max-height:120px;overflow-y:auto}</style>
<input id="secret" type="password" autocomplete="off" style="margin:8px"><div id="thread"></div><textarea id="plain" rows="3" style="width:90%;margin:8px"></textarea><div id="bar"><div id="scroller"></div></div>
<script>${composerScript.replaceAll("</script", "<\\/script")}</script>
<script>
// Every keyboard and input event the page gets, with isTrusted: the gate counts them.
window.inputLog = [];
window.untrustedEvents = 0;
// execCommand edits a field without a key: hybrid and single-writer input must never use it.
window.execCommands = 0;
const nativeExecCommand = Document.prototype.execCommand;
Document.prototype.execCommand = function (...args) {
  window.execCommands += 1;
  return nativeExecCommand.apply(this, args);
};
for (const type of ["keydown", "keypress", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "keyup"])
  document.addEventListener(type, (event) => {
    if (!event.isTrusted) window.untrustedEvents += 1;
    const target = event.target;
    const field = target && target.closest ? target.closest("#composer, #plain, #secret") : null;
    window.inputLog.push({
      type: event.type,
      isTrusted: event.isTrusted,
      inputType: event.inputType,
      data: event.data,
      key: event.key,
      keyCode: event.keyCode,
      target: field ? field.id : "other",
    });
    if (window.inputLog.length > 20000) window.inputLog.shift();
  }, true);
const thread = document.getElementById("thread");
// A conversation already on the page, as a real one has: what a whole snapshot carries.
for (let turn = 0; turn < 120; turn++) {
  const earlier = document.createElement("p");
  earlier.className = "earlier";
  earlier.textContent = "An earlier turn of this conversation, number " + turn + ", with a few lines of text in it so that the page weighs what a real one does.";
  thread.append(earlier);
}
window.sentMessages = [];
const send = (text) => {
    window.sentMessages.push(text);
    const msg = document.createElement("p");
    msg.className = "sent";
    msg.textContent = text;
    thread.append(msg);
    const reply = document.createElement("p");
    thread.append(reply);
    let words = 0;
    const timer = setInterval(() => {
      reply.append(" word" + words);
      if (++words > 40) clearInterval(timer);
    }, 30);
};
// As claude.ai's: the editor sits in a box of limited height that scrolls when the text is longer.
let view = PMComposer.mount(document.getElementById("scroller"), { onSend: send });
window.composerView = view;
// Where the composer's box was put, each time it scrolled (the paste scenario).
window.scrollLog = [];
document.getElementById("scroller").addEventListener("scroll", (event) => {
  window.scrollLog.push([Math.round(performance.now()), Math.round(event.target.scrollTop)]);
});
// A slow page: with window.slowPage set, text typed in (an IME's commit, a paste) is applied by
// the editor 400 ms late, as a page busy with its own work does.
window.slowPage = false;
document.getElementById("bar").addEventListener("beforeinput", (event) => {
  if (!window.slowPage || event.inputType !== "insertText" || !event.data) return;
  event.preventDefault();
  const text = event.data;
  setTimeout(() => view.dispatch(view.state.tr.insertText(text)), 400);
}, true);
// claude.ai may clear its composer only after the message went out (a network round trip):
// with window.clearDelay set, Enter, Ctrl/Cmd+Enter and the send button send now and clear later.
window.clearDelay = null;
const sendLater = () => {
  const text = view.state.doc.textBetween(0, view.state.doc.content.size, "\\n");
  if (text.trim() === "") return;
  send(text);
  setTimeout(() => view.dispatch(view.state.tr.delete(0, view.state.doc.content.size)), window.clearDelay ?? 0);
};
// A page that mounts a new composer in place of the one Enter sent from, and focuses it (as a chat
// does when its first message starts a conversation): with window.remountOnSend set.
window.remountOnSend = false;
document.getElementById("bar").addEventListener("keydown", (event) => {
  if (!window.remountOnSend || event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  const text = view.state.doc.textBetween(0, view.state.doc.content.size, "\\n");
  if (text.trim() === "") return;
  send(text);
  view.destroy();
  view = PMComposer.mount(document.getElementById("scroller"), { onSend: send });
  window.composerView = view;
  view.focus();
}, true);
document.getElementById("bar").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  if (window.clearDelay === null && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  event.stopPropagation();
  sendLater();
}, true);
const button = document.createElement("button");
button.id = "send";
button.setAttribute("aria-label","Send message");
button.type = "button";
button.textContent = "Send";
button.addEventListener("mousedown", (event) => event.preventDefault());
button.addEventListener("click", () => sendLater());
document.getElementById("bar").append(button);
// Dictation as claude.ai's: the mic button starts a recognition session that types what it hears
// into the composer by itself. The page's own focus, key, input or selection change in the
// composer ends it, as one the person makes would: window.voice.stoppedBy says which. As it
// starts, window.voice.mode has the page leave focus on the button ("plain"), put it back into
// the composer ("refocus"), focus the composer anew with each piece it types ("focus"), make the
// composer read-only while it listens ("readonly"), or mount the composer anew with its text and
// focus it ("remount").
window.voice = { running: false, mode: "plain", stoppedBy: null, words: 0, sessions: 0, history: [] };
let voiceSelf = false;
let voiceTimer = null;
let voiceArmedAt = 0;
const selectionKey = () => {
  const s = document.getSelection();
  return s ? [s.anchorNode && s.anchorNode.nodeName, s.anchorOffset, s.focusNode && s.focusNode.nodeName, s.focusOffset, s.anchorNode && s.anchorNode.textContent].join("|") : "";
};
let voiceSelection = "";
const voiceStop = (reason) => {
  if (!window.voice.running) return;
  window.voice.running = false;
  window.voice.stoppedBy = reason;
  window.voice.history.push("stopped by " + reason);
  clearInterval(voiceTimer);
  if (window.voice.mode === "readonly") view.setProps({ editable: () => true });
};
const voiceWatch = (event) => {
  if (!window.voice.running || voiceSelf || performance.now() < voiceArmedAt) return;
  if (event.type === "selectionchange") {
    if (selectionKey() === voiceSelection) return;
  } else if (event.type === "focusin" || event.type === "focusout") {
    // Pressing the page's own controls moves focus to them: the person's press, not a stop.
    const controls = [mic, mute];
    if (controls.includes(event.target) || controls.includes(event.relatedTarget)) return;
  }
  const target = event.target && event.target.closest ? event.target.closest("#composer, #mic, #mute, #send") : null;
  voiceStop(event.type + " on " + (target ? target.id : event.target === document ? "document" : "other"));
};
for (const type of ["focusin", "focusout", "keydown", "keyup", "beforeinput", "input", "compositionstart", "paste", "selectionchange"])
  document.addEventListener(type, voiceWatch, true);
const mic = document.createElement("button");
mic.id = "mic";
mic.type = "button";
mic.textContent = "Mic";
mic.addEventListener("click", () => {
  if (window.voice.running) {
    voiceStop("mic");
    return;
  }
  window.voice.running = true;
  window.voice.history.push("started");
  window.voice.stoppedBy = null;
  window.voice.words = 0;
  window.voice.sessions += 1;
  voiceSelf = true;
  const mode = window.voice.mode;
  // As the session starts, after the press: the focus report of the press goes out first.
  if (mode === "refocus") setTimeout(() => {
    voiceSelf = true;
    view.focus();
    voiceSelf = false;
    voiceSelection = selectionKey();
  }, 120);
  if (mode === "readonly") view.setProps({ editable: () => false });
  if (mode === "remount") {
    const text = view.state.doc.textBetween(0, view.state.doc.content.size, "\\n");
    view.destroy();
    view = PMComposer.mount(document.getElementById("scroller"), { onSend: send });
    window.composerView = view;
    view.dispatch(view.state.tr.insertText(text, 1));
    view.focus();
  }
  voiceSelf = false;
  voiceSelection = selectionKey();
  // What the press itself does (its focus change, its click) is over before listening starts.
  voiceArmedAt = performance.now() + 150;
  voiceTimer = setInterval(() => {
    voiceSelf = true;
    const end = view.state.doc.content.size - 1;
    // "focus" mode: the page focuses its composer with each piece it types (blurring it first).
    if (mode === "focus") {
      document.activeElement && document.activeElement.blur && document.activeElement.blur();
      view.focus();
    }
    view.dispatch(view.state.tr.insertText(" heard" + window.voice.words, end));
    window.voice.words += 1;
    voiceSelf = false;
    // The editor puts its own selection where it inserted (when it has focus) as it updates.
    voiceSelection = selectionKey();
  }, 250);
});
document.getElementById("bar").append(mic);
// A control of the listening page (mute, say): pressing it leaves focus where it is.
const mute = document.createElement("button");
mute.id = "mute";
mute.type = "button";
mute.textContent = "Mute";
mute.addEventListener("mousedown", (event) => event.preventDefault());
mute.addEventListener("click", () => (window.voice.muted = !window.voice.muted));
document.getElementById("bar").append(mute);
// A slash-command menu, as claude.ai's: "/" at the start of a line opens a listbox above the
// composer; Up and Down move the active option, Enter or Tab puts it in place of what was typed
// after "/", Escape closes it. The page's own keys only: the viewer must send them.
const slash = document.createElement("div");
slash.id = "slash";
slash.setAttribute("role", "listbox");
slash.style.cssText = "display:none;background:#fff;border:1px solid #888;padding:2px";
document.getElementById("bar").prepend(slash);
const commands = ["alpha", "beta", "gamma"];
window.slashMenu = { open: false, active: 0, closedAt: null, keys: [] };
const slashQuery = () => {
  const $from = view.state.selection.$from;
  const before = $from.parent.textBetween(0, $from.parentOffset, "\\n");
  return /^\\/\\w*$/.test(before) ? before : null;
};
const renderSlash = () => {
  const menu = window.slashMenu;
  slash.style.display = menu.open ? "block" : "none";
  slash.replaceChildren(
    ...commands.map((command, index) => {
      const option = document.createElement("div");
      option.id = "slash-" + command;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === menu.active));
      option.style.background = index === menu.active ? "#cce" : "";
      option.textContent = "/" + command;
      return option;
    }),
  );
};
const updateSlash = () => {
  const query = slashQuery();
  const menu = window.slashMenu;
  const open = query !== null && menu.closedAt !== query;
  if (open && !menu.open) menu.active = 0;
  if (query === null) menu.closedAt = null;
  menu.open = open;
  renderSlash();
};
document.getElementById("bar").addEventListener("input", () => setTimeout(updateSlash, 0), true);
document.getElementById("bar").addEventListener("keydown", (event) => {
  const menu = window.slashMenu;
  if (!menu.open) return;
  const handled = ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"];
  if (!handled.includes(event.key)) return;
  menu.keys.push(event.key + (event.isTrusted ? "" : ":untrusted"));
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "ArrowDown") menu.active = (menu.active + 1) % commands.length;
  else if (event.key === "ArrowUp") menu.active = (menu.active + commands.length - 1) % commands.length;
  else if (event.key === "Escape") menu.closedAt = slashQuery();
  else {
    const $from = view.state.selection.$from;
    const start = $from.pos - $from.parentOffset;
    view.dispatch(view.state.tr.insertText(commands[menu.active] + " ", start, $from.pos));
  }
  updateSlash();
}, true);
document.getElementById("composer").focus();
</script>`;
const remoteUrl = "https://claude.ai/composer-input-fixture";
const server = createServer(async (request, response) => {
  const path = new URL(request.url!, "http://fixture").pathname;
  if (path === "/api/client/session") {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ sid: "client-1", label: "Composer QA", sharedAccount: true }));
    return;
  }
  // Any failure to read a file is a 404 here.
  await serveViewerFile(root, path, response).catch(() => response.writeHead(404).end());
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
});
const wss = new WebSocketServer({ server, path: "/ws" });
const link = slowLinkConfig();
const ackMode = smokeAckMode();
const inputMode = process.env.SMOKE_INPUT ?? "legacy";
if (!["proxy", "legacy", "hybrid"].includes(inputMode))
  throw new Error("SMOKE_INPUT must be proxy, hybrid or legacy");
const proxyInput = inputMode === "proxy";
const hybridInput = inputMode === "hybrid";
if (inputMode !== "legacy" && ackMode === "off")
  throw new Error(`SMOKE_INPUT=${inputMode} needs input acks`);
const device = process.env.SMOKE_DEVICE ?? "";
if (!["", "desktop", "iphone", "pixel"].includes(device))
  throw new Error("SMOKE_DEVICE must be desktop, iphone or pixel");
/** The viewer's browser context for a run. */
const contextFor = (softKeyboard: boolean): BrowserContextOptions => {
  const named = device === "iphone" ? "iPhone 15" : device === "pixel" ? "Pixel 7" : null;
  if (named !== null) {
    const { defaultBrowserType: _browser, ...descriptor } = devices[named]!;
    return descriptor;
  }
  return softKeyboard
    ? { viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 1100, height: 800 } };
};
const liveTree = smokeLiveTree();
// The caps the gateway's hello carries in this configuration (ws/viewer-hub.ts): MIRROR_INPUT_ACKS
// and MIRROR_PROXY_INPUT through ackCaps, then tree1 with the live tree.
const PROXY_INPUT = { legacy: "off", proxy: "on", hybrid: "hybrid" } as const;
const helloCaps = [
  ...ackCaps(ackMode, PROXY_INPUT[inputMode as keyof typeof PROXY_INPUT]),
  ...(liveTree ? [CAP_LIVE_TREE] : []),
];
console.log(
  `composer-input: ${describeLink(link)}, MIRROR_INPUT_ACKS=${ackMode}, input ${inputMode}${
    device ? `, ${device}` : ""
  }, MIRROR_LIVE_TREE=${liveTree ? 1 : 0}`,
);
/** Per run with the live tree: subtree answers and their size against the whole snapshot. */
const treeRuns: Array<Record<string, unknown>> = [];
const sockets = new Set<{ raw: any; slow: SlowSocket; conn: ViewerConn }>();
const failures: string[] = [];
const watchdog = setTimeout(() => process.exit(124), 480_000);
// As the gateway's fan-out: through each viewer's connection, which holds a tab's deltas back
// while that viewer's own catch-up of the tab waits to go (packages/gateway/src/ws/viewerconn.ts).
const broadcast = (message: Down) => {
  for (const socket of sockets) socket.conn.send(message, encodeDownOnce(message));
};

interface Mirror {
  label: string;
  softKeyboard: boolean;
  page: Page;
  remote: Page;
  mirrored: FrameLocator;
  type(text: string, delay?: number): Promise<void>;
  compose(pinyin: string, text: string): Promise<void>;
  cdp: CDPSession;
  acks: AckHarness;
  counters: { editableResyncs: number; bytesUp: number; bytesDown: number; views: number };
  /** Holds the viewer's input at the gateway (nothing reaches the page) until called with false. */
  hold(on: boolean): void;
  /** Every input message the viewer sent, in order. */
  sentInput: Up[];
  /** Has the page take a whole snapshot, as a viewport change does: the replay is rebuilt. */
  resnapshot(): void;
}

/** The text checks; SMOKE_STRICT_TEXT=0 measures them without failing, for experiments. */
const strictText = process.env.SMOKE_STRICT_TEXT !== "0";
const textMisses: string[] = [];
const textCheck = {
  deepEqual(actual: unknown, expected: unknown, message: string) {
    if (strictText) assert.deepEqual(actual, expected, message);
    else if (JSON.stringify(actual) !== JSON.stringify(expected))
      textMisses.push(`${message}: ${JSON.stringify(actual)}`);
  },
  equal(actual: unknown, expected: unknown, message: string) {
    if (strictText) assert.equal(actual, expected, message);
    else if (actual !== expected) textMisses.push(`${message}: ${JSON.stringify(actual)}`);
  },
};

/** What each run measured, for the summary at the end. */
const measured: Array<Record<string, unknown>> = [];

async function run(
  label: string,
  softKeyboard: boolean,
  body: (mirror: Mirror) => Promise<void>,
): Promise<void> {
  const hub = new TabHub({ sessionId: "client-1", tabId: "composer", liveTree });
  const tree = { subtrees: 0, subtreeBytes: [] as number[], fullBytes: 0, catchUps: 0, gone: 0 };
  const remote = await browser.newPage({ viewport: { width: 390, height: 700 } });
  // A Mac persona (AliasMode's default): the page's editor binds its shortcuts to Meta.
  const remoteMac = MAC_REMOTE.has(body);
  const { sendCmd, cdp: remoteCdp } = await recordPage(remote, {
    url: remoteUrl,
    html: remoteMac
      ? remoteHtml.replace(
          "<script>",
          `<script>Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });</script><script>`,
        )
      : remoteHtml,
    onMessage: (message: AgentMsg) => {
      const downs = hub.ingest(message);
      acks.observe(downs);
      for (const down of downs) broadcast(down);
    },
  });
  hub.onNeedSnapshot(() => sendCmd("composer", { cmd: "snapshot" }));
  const acks = createAckHarness({
    mode: ackMode,
    hub: () => hub,
    sendCmd,
    pageText: () =>
      remote.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (active?.id === "plain") return (active as HTMLTextAreaElement).value;
        if (active?.closest("#composer")) {
          const view = (window as any).composerView;
          return view.state.doc.textBetween(0, view.state.doc.content.size, "\n") as string;
        }
        return null;
      }),
  });
  let viewport = { w: 390, h: 700 };
  const relay = createInputRelay({
    ...acks.relayDeps,
    agentLink: { async *msgs() {}, sendCmd },
    send: async (_session, method, params) => remoteCdp.send(method as never, params as never),
    sessionFor: () => "fixture",
    isDriver: () => true,
    allowsInput: () => true,
    noteInput: () => hub.noteInput(),
    viewportFor: () => viewport,
    remotePlatform: () => (remoteMac ? "mac" : "other"),
    onValueStatus: (tab, failed, reason) => {
      if (failed) failures.push(`${label}: ${reason}`);
      broadcast({ t: "input-status", tab, failed, ...(reason ? { reason } : {}) });
    },
  });
  acks.attach(relay);
  let queue = Promise.resolve();
  const counters = { editableResyncs: 0, bytesUp: 0, bytesDown: 0, views: 0 };
  let held: InputMsg[] | null = null;
  const sentInput: Up[] = [];
  const hold = (on: boolean) => {
    if (on) {
      held ??= [];
      return;
    }
    const messages = held ?? [];
    held = null;
    for (const message of messages) void relay("viewer", message);
  };
  const onConnection = (raw: any) => {
    const slow = slowSocket(raw, link);
    const socket: SlowSocket = {
      ...slow,
      send(data) {
        counters.bytesDown += Buffer.byteLength(data);
        slow.send(data);
      },
    };
    let open = true;
    const conn = new ViewerConn(
      {
        get readyState() {
          return open ? 1 : 3;
        },
        bufferedAmount: 0,
        send: (data) => socket.send(typeof data === "string" ? data : Buffer.from(data).toString()),
      },
      () => hub.joinPayload(),
      // Hybrid input asks for its editor's catch-up after every burst: spaced out as the gateway
      // spaces them. The other modes are measured with each answered at once (on the legacy path
      // a later patch of the replay's own field collapses the selection the caret run makes).
      { catchUpIntervalMs: hybridInput ? CATCH_UP_INTERVAL_MS : 0 },
    );
    const entry = { raw, slow: socket, conn };
    sockets.add(entry);
    acks.route("viewer", (down) => socket.send(JSON.stringify(down)));
    raw.on("close", () => {
      open = false;
      conn.dispose();
      sockets.delete(entry);
      socket.close();
    });
    const send = (text: string) => socket.send(text);
    // The tab's state goes through the viewer's connection, as on the gateway.
    greetViewer(send, {
      viewerId: "viewer",
      caps: helloCaps,
      tab: "composer",
      title: "Composer",
      url: remoteUrl,
    });
    conn.sendCatchUp(hub.joinPayload());
    socket.onMessage((text) => {
      counters.bytesUp += Buffer.byteLength(text);
      const message = JSON.parse(text) as Up;
      answerPing(send, message);
      if (message.t === "view") {
        counters.views += 1;
        queue = queue.then(async () => {
          viewport = { w: message.w, h: message.h };
          await applyView(message, hub, remote);
        });
      }
      // As the gateway does: an editor's catch-up is this viewer's alone, from the cached state,
      // built when the viewer's connection sends it (one asked for within a second of the last
      // waits). With the live tree every resync-req is, and one naming a node gets the deltas the
      // viewer lacks and that node's subtree (hub.editorCatchUp).
      if (message.t === "resync-req" && liveTree) {
        if (message.reason === LOCAL_RESYNC_REASON) counters.editableResyncs += 1;
        const { tab, node } = message;
        conn.requestCatchUp(
          tab,
          () => {
            const whole = hub.joinPayload();
            tree.fullBytes = Math.max(tree.fullBytes, JSON.stringify(whole).length);
            const own = hub.editorCatchUp(conn.cursorFor(tab), node);
            const subtree = own?.find((down) => down.t === "subtree");
            if (subtree !== undefined) {
              tree.subtrees += 1;
              tree.subtreeBytes.push(JSON.stringify(subtree).length);
            } else if (own !== null) tree.gone += 1;
            else tree.catchUps += 1;
            return own ?? whole;
          },
          node !== undefined,
        );
      } else if (message.t === "resync-req") {
        if (message.reason === LOCAL_RESYNC_REASON) {
          counters.editableResyncs += 1;
          conn.requestCatchUp(message.tab, () => hub.joinPayload(), true);
        } else hub.requestSnapshot("resync");
      }
      if (INPUT_TYPES.includes(message.t)) {
        sentInput.push(message);
        if (held !== null) held.push(message as InputMsg);
        else void relay("viewer", message as InputMsg);
      }
    });
  };
  wss.on("connection", onConnection);
  const context = await browser.newContext({
    ...contextFor(softKeyboard),
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page: Page = await context.newPage();
  page.on("pageerror", (error) => console.error(`${label} viewer error`, error.message));
  try {
    await page.goto(
      origin +
        `/?sid=client-1&inputlab=1${body === buffered ? "&input=buffered" : hybridInput ? "&input=hybrid" : ""}`,
    );
    await page.waitForFunction(
      () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
    );
    const mirrored = page.frameLocator("#mirror-host iframe");
    await mirrored.locator("#composer").waitFor();
    if (proxyInput)
      await page.waitForFunction(() => (window as any).__mirrorInputLab?.caps().proxy === true);
    if (hybridInput)
      await page.waitForFunction(() => (window as any).__mirrorInputLab?.caps().hybrid === true);
    await mirrored.locator("#composer").click();
    await page.waitForTimeout(400);
    const cdp = await context.newCDPSession(page);
    const type = async (text: string, delay = 40) => {
      if (!softKeyboard) return page.keyboard.type(text, { delay });
      for (const character of text) {
        await page.keyboard.insertText(character);
        await page.waitForTimeout(delay);
      }
    };
    const compose = async (pinyin: string, text: string) => {
      for (let length = 1; length <= pinyin.length; length++) {
        const preedit = pinyin.slice(0, length);
        await cdp.send("Input.imeSetComposition", {
          text: preedit,
          selectionStart: preedit.length,
          selectionEnd: preedit.length,
        });
        await page.waitForTimeout(40);
      }
      await cdp.send("Input.insertText", { text });
    };
    const rebuildsBefore = await rebuildCount(page);
    await body({
      label,
      softKeyboard,
      page,
      remote,
      mirrored,
      type,
      compose,
      cdp,
      acks,
      counters,
      hold,
      sentInput,
      resnapshot: () => hub.requestSnapshot("viewport"),
    });
    // The gate records the ack checks with its measurements instead of stopping on them.
    if (body !== gate) await checkAcks(label, body.name, page, acks);
    if (body !== gate) await checkTrusted(label, body.name, remote, sentInput);
    const rebuilds = await rebuildCount(page);
    // Typing never rebuilds the mirror (focus, caret, composition and keyboard would go with it).
    if (hybridInput && TYPING_RUNS.has(body))
      assert.equal(
        rebuilds - rebuildsBefore,
        0,
        `${label} ${body.name}: the mirror was rebuilt while typing`,
      );
    if (liveTree) {
      if (liveTree.verify) {
        // The page's own snapshot of its document, against the tree.
        const before = pageSyncMetrics.verify.mismatch + pageSyncMetrics.verify.match;
        hub.suspect();
        await page.waitForTimeout(1_500);
        // The verify snapshot is decided by the next event or its settle timer.
        assert.ok(
          pageSyncMetrics.verify.mismatch + pageSyncMetrics.verify.match > before,
          `${label} ${body.name}: no verify snapshot was taken`,
        );
        assert.equal(pageSyncMetrics.verify.mismatch, 0, `${label} ${body.name}: verify mismatch`);
      }
      const largest = Math.max(0, ...tree.subtreeBytes);
      const result = {
        label,
        run: body.name,
        rebuilds,
        whileTyping: rebuilds - rebuildsBefore,
        subtrees: tree.subtrees,
        gone: tree.gone,
        catchUps: tree.catchUps,
        largestSubtree: largest,
        fullSnapshot: tree.fullBytes,
        share: tree.fullBytes === 0 ? null : Number((largest / tree.fullBytes).toFixed(4)),
      };
      treeRuns.push(result);
      console.log(`live-tree ${JSON.stringify(result)}`);
      // A composer holding a 60-line paste is a fifth of this small page by itself.
      assert.ok(
        body === paste || tree.subtreeBytes.every((bytes) => bytes <= tree.fullBytes * 0.05),
        `${label} ${body.name}: a subtree was more than 5 % of the whole snapshot`,
      );
    } else
      console.log(
        `rebuilds ${JSON.stringify({ label, run: body.name, rebuilds, whileTyping: rebuilds - rebuildsBefore })}`,
      );
  } finally {
    wss.off("connection", onConnection);
    for (const socket of sockets) {
      socket.slow.close();
      socket.raw.terminate();
    }
    sockets.clear();
    await context.close();
    hub.invalidateDocument();
    await remote.close();
  }
}

/** COMPOSER_SMOKE_ONLY=buffered SMOKE_INPUT=hybrid: local IME, then one guarded submission. */
async function buffered({
  page,
  remote,
  mirrored,
  compose,
  sentInput,
  softKeyboard,
}: Mirror): Promise<void> {
  const draft = mirrored.locator("#composer");
  assert.equal(await page.locator("textarea:focus").count(), 0);
  await draft.waitFor({ timeout: 3000 });
  assert.equal(await draft.evaluate((el) => document.activeElement === el), true);
  await compose("jintian", "今天");
  await compose("tianqi", "天气");
  await page.keyboard.press("Shift+Enter");
  await compose("haoa", "好啊");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.insertText("极了");
  await page.waitForTimeout(400);
  const text = "今天天气\n好极了啊";
  assert.equal(await draft.innerText(), text);
  const edits = () => sentInput.filter((m) => m.t === "key" || m.t === "text" || m.t === "value");
  assert.deepEqual(edits(), []);
  await page.keyboard.press("Enter");
  await compose("xiaju", "下句");
  await page.keyboard.press("ArrowLeft");
  await remote.waitForFunction(() => (window as any).sentMessages.length === 1, undefined, {
    timeout: 5000,
  });
  const ready = () =>
    page.waitForFunction(
      () => (window as any).__mirrorInputLab.outstanding("composer") === 0,
      undefined,
      { timeout: 5000 },
    );
  await ready();
  assert.equal(await draft.textContent(), "下句");
  assert.equal(await draft.evaluate((el) => el.ownerDocument.getSelection()?.focusOffset), 1);
  await page.keyboard.insertText("一");
  assert.deepEqual(
    edits().map((m) => m.t),
    ["text", "key", "key"],
  );
  const sendButton = mirrored.locator("#send");
  if (softKeyboard) await sendButton.tap();
  else await sendButton.click();
  await remote.waitForFunction(() => (window as any).sentMessages.length === 2, undefined, {
    timeout: 5000,
  });
  await ready();
  assert.deepEqual(await remote.evaluate(() => (window as any).sentMessages), [text, "下一句"]);
  assert.equal(await draft.textContent(), "");
  const expected = [text, "下一句"];
  // The remote sees an empty composer until submission, so its button may be unavailable.
  for (const state of ["disabled", "hidden", "missing"] as const) {
    await remote.evaluate((state) => {
      const button = document.querySelector<HTMLButtonElement>("#send")!;
      if (state === "disabled") button.disabled = true;
      if (state === "hidden") button.hidden = true;
      if (state === "missing") button.remove();
    }, state);
    if (state === "disabled") {
      await mirrored.locator("#send:disabled").waitFor({ timeout: 3000 });
    } else
      await sendButton.waitFor({
        state: state === "missing" ? "detached" : "hidden",
        timeout: 3000,
      });
    const message = "按钮" + state;
    await page.keyboard.insertText(message);
    if (state === "disabled") {
      assert.equal(await sendButton.isEnabled(), true);
      assert.equal(await remote.locator("#send").isDisabled(), true);
    }
    const control =
      state === "disabled"
        ? sendButton
        : mirrored.getByRole("button", { name: "发送", exact: true });
    if (softKeyboard) await control.tap({ timeout: 3000 });
    else await control.click({ timeout: 3000 });
    expected.push(message);
    await remote.waitForFunction((n) => (window as any).sentMessages.length >= n, expected.length, {
      timeout: 5000,
    });
    await ready();
    assert.deepEqual(await remote.evaluate(() => (window as any).sentMessages), expected);
    assert.equal(await draft.textContent(), "");
    if (state === "disabled") assert.equal(await sendButton.isDisabled(), true);
    assert.equal(await mirrored.getByRole("button", { name: "发送", exact: true }).count(), 0);
  }
  assert.equal(edits().filter((msg) => msg.t === "text").length, expected.length);
  assert.equal(
    await page
      .getByRole("button")
      .filter({ hasText: /未确认|保留的草稿/ })
      .count(),
    0,
  );
}

/**
 * Continuous pinyin selection, as a person uses a desktop IME: the whole sentence's pinyin is typed
 * as one composition, then each candidate is picked after a pause, committing one phrase while the
 * rest of the pinyin keeps composing (TSF's partial commit reaches Blink as a commit followed by a
 * new composition of what is left). Acks and echoes of each phrase arrive while the next composes.
 * Each sentence is sent with Enter and the next typed straight after.
 */
async function continuous({ label, page, remote, mirrored, cdp }: Mirror): Promise<void> {
  const setComposition = (text: string) =>
    cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const sentences: Array<Array<[string, string]>> = [
    [
      ["jintian", "今天"],
      ["tianqi", "天气"],
      ["henhao", "很好"],
      ["women", "我们"],
      ["qu", "去"],
      ["gongyuan", "公园"],
      ["sanbu", "散步"],
      ["ba", "吧"],
    ],
    [
      ["zheyang", "这样"],
      ["kongpa", "恐怕"],
      ["buxing", "不行"],
      ["yinwei", "因为"],
      ["xiawu", "下午"],
      ["hui", "会"],
      ["xiayu", "下雨"],
    ],
    [
      ["na", "那"],
      ["women", "我们"],
      ["zai", "在"],
      ["jiali", "家里"],
      ["kan", "看"],
      ["dianying", "电影"],
      ["hao", "好"],
      ["le", "了"],
    ],
  ];
  // A fixed sequence of pauses, so a failing run can be run again as it was.
  const pauses = [320, 610, 250, 740, 410, 280, 560, 690, 300, 470];
  let pause = 0;
  const expected: string[] = [];
  for (const parts of sentences) {
    let rest = parts.map(([pinyin]) => pinyin).join("");
    for (let length = 1; length <= rest.length; length++) {
      await setComposition(rest.slice(0, length));
      await page.waitForTimeout(45);
    }
    for (const [pinyin, phrase] of parts) {
      await page.waitForTimeout(pauses[pause++ % pauses.length]!);
      await cdp.send("Input.insertText", { text: phrase });
      rest = rest.slice(pinyin.length);
      if (rest) await setComposition(rest);
    }
    expected.push(parts.map(([, phrase]) => phrase).join(""));
    await page.waitForTimeout(200);
    if (process.env.CONTINUOUS_TRACE)
      console.log(
        "continuous-trace",
        JSON.stringify({
          label,
          here: await mirrored.locator("#composer").evaluate((el) => ({
            html: el.innerHTML,
            text: el.textContent,
          })),
          page: await remote.evaluate(() => ({
            html: document.querySelector("#composer")!.innerHTML,
            text: (window as any).composerView.state.doc.textContent,
          })),
        }),
      );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(3_000);
  const sent = await remote.evaluate(() => (window as any).sentMessages as string[]);
  const composer = await mirrored.locator("#composer").textContent();
  const pageText = await remote.evaluate(
    () => (window as any).composerView.state.doc.textContent as string,
  );
  console.log(JSON.stringify({ label, run: "continuous", sent, composer, pageText, failures }));
  textCheck.deepEqual(
    sent,
    expected,
    `${label}: continuous pinyin did not reach the page as committed`,
  );
  assert.deepEqual(failures, [], `${label}: the field sync failed`);
  textCheck.equal(pageText, "", `${label}: the page's composer still holds text`);
  textCheck.equal(composer, "", `${label}: the composer here still shows text`);
  console.log(`${label}: continuous pinyin selection reaches the page phrase by phrase, intact.`);
}

/** Several messages in a row, typing on straight after each send. */
async function rounds({ label, page, remote, mirrored, type, compose }: Mirror): Promise<void> {
  const rounds: Array<{ parts: Array<string | [string, string]>; expected: string }> = [
    { parts: ["first message goes out once"], expected: "first message goes out once" },
    { parts: ["second -- with a dash"], expected: "second — with a dash" },
    { parts: ["**bold** then more"], expected: "bold then more" },
    { parts: ["pinyin ", ["nihao", "你好"], " done"], expected: "pinyin 你好 done" },
    { parts: ["fifth straight after"], expected: "fifth straight after" },
  ];
  const expected: string[] = [];
  for (const [index, round] of rounds.entries()) {
    for (const part of round.parts)
      await (typeof part === "string" ? type(part) : compose(part[0], part[1]));
    await page.waitForTimeout(index % 2 ? 60 : 600);
    await page.keyboard.press("Enter");
    expected.push(round.expected);
    await page.waitForTimeout(index % 2 ? 30 : 250);
  }
  await page.waitForTimeout(3_000);
  const sent = await remote.evaluate(() => (window as any).sentMessages as string[]);
  const composer = await mirrored.locator("#composer").textContent();
  const pageText = await remote.evaluate(
    () => (window as any).composerView.state.doc.textContent as string,
  );
  console.log(JSON.stringify({ label, sent, composer, pageText, failures }));
  textCheck.deepEqual(sent, expected, `${label}: messages did not reach the page as typed`);
  assert.deepEqual(failures, [], `${label}: the field sync failed`);
  textCheck.equal(pageText, "", `${label}: the page's composer still holds text`);
  textCheck.equal(composer, "", `${label}: the composer here still shows text`);
  console.log(`${label}: a real ProseMirror composer sends each message once and stays in sync.`);
}

/**
 * One message at a time, then nothing more typed: some seconds after sending, the page's own
 * composer and the one here must both be empty. Typed fast and sent at once (the last key's edit
 * still on its way), with the send button, with Ctrl+Enter, after a pinyin composition, and with a
 * page that clears its composer only after a round trip.
 */
async function sends(mirror: Mirror) {
  const { label, softKeyboard, page, remote, mirrored, type, compose, cdp } = mirror;
  const cases: Array<{
    name: string;
    text: Array<string | [string, string]>;
    expected: string;
    how: "enter" | "button" | "ctrl-enter" | "soft-enter";
    /** Right before sending, and right after it (what a soft keyboard does around a send). */
    beforeSend?: () => Promise<void>;
    afterSend?: () => Promise<void>;
    clearDelay: number | null;
    typeDelay?: number;
    pause?: number;
  }> = [
    {
      name: "fast, Enter at once",
      text: ["quick note"],
      expected: "quick note",
      how: "enter",
      clearDelay: null,
      typeDelay: 5,
    },
    {
      name: "Enter, cleared after 300 ms",
      text: ["late clear one"],
      expected: "late clear one",
      how: "enter",
      clearDelay: 300,
    },
    {
      name: "fast, Enter, cleared after 1.5 s",
      text: ["late clear two"],
      expected: "late clear two",
      how: "enter",
      clearDelay: 1_500,
      typeDelay: 5,
    },
    {
      name: "send button",
      text: ["by the button"],
      expected: "by the button",
      how: "button",
      clearDelay: 200,
    },
    {
      name: "send button at once",
      text: ["button at once"],
      expected: "button at once",
      how: "button",
      clearDelay: null,
      typeDelay: 5,
    },
    {
      name: "Ctrl+Enter",
      text: ["with control"],
      expected: "with control",
      how: "ctrl-enter",
      clearDelay: 400,
    },
    {
      name: "pinyin last, Enter",
      text: ["ends in ", ["nihao", "你好"]],
      expected: "ends in 你好",
      how: "enter",
      clearDelay: 600,
    },
    {
      name: "Enter after a pause",
      text: ["waited a while"],
      expected: "waited a while",
      how: "enter",
      clearDelay: 800,
      pause: 1_500,
    },
    // A soft keyboard's Return that comes as text, with no key event.
    {
      name: "Return without a key event",
      text: ["no key event"],
      expected: "no key event",
      how: "soft-enter",
      clearDelay: 300,
    },
    // A predictive keyboard still composing a word when the send button is tapped commits it
    // after the tap, as iOS does on blur.
    {
      name: "send button with a word still composing",
      text: ["hello "],
      expected: "hello wor",
      how: "button",
      clearDelay: 300,
      beforeSend: () => setComposition("wor"),
      afterSend: async () => {
        await page.waitForTimeout(150);
        await cdp.send("Input.insertText", { text: "world" });
      },
    },
    // Autocorrect replacing a word just after the send button took the message.
    {
      name: "autocorrect after the send button",
      text: ["see teh"],
      expected: "see teh",
      how: "button",
      clearDelay: 300,
      afterSend: () => replaceWord("teh", "the", 150),
    },
    {
      name: "autocorrect just after Enter",
      text: ["meet teh"],
      expected: "meet teh",
      how: "enter",
      clearDelay: null,
      afterSend: () => replaceWord("teh", "the", 100),
    },
    {
      name: "Backspace just after Enter",
      text: ["oops typo"],
      expected: "oops typo",
      how: "enter",
      clearDelay: 200,
      afterSend: async () => {
        await page.waitForTimeout(400);
        await page.keyboard.press("Backspace");
      },
    },
  ];
  const setComposition = async (text: string) => {
    for (let length = 1; length <= text.length; length++)
      await cdp.send("Input.imeSetComposition", {
        text: text.slice(0, length),
        selectionStart: length,
        selectionEnd: length,
      });
  };
  /** Selects `word` in the composer here (focusing it again) and types `by` over it. */
  const replaceWord = async (word: string, by: string, delay: number) => {
    await page.waitForTimeout(delay);
    // With single-writer input the composer here is read-only: the word is in the proxy.
    if (proxyInput) {
      const selected = await page.evaluate((word) => {
        const field = document.querySelector("[data-proxy-input]") as HTMLTextAreaElement | null;
        const at = field?.value.lastIndexOf(word) ?? -1;
        if (field === null || at < 0) return false;
        field.focus();
        field.setSelectionRange(at, at + word.length);
        return true;
      }, word);
      if (selected) await cdp.send("Input.insertText", { text: by });
      return;
    }
    const found = await mirrored.locator("#composer").evaluate((editor, word) => {
      const document = editor.ownerDocument;
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.textContent!.lastIndexOf(word);
        if (at < 0) continue;
        (editor as HTMLElement).focus();
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + word.length);
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
        return true;
      }
      return false;
    }, word);
    if (found) await cdp.send("Input.insertText", { text: by });
  };
  const problems: string[] = [];
  for (const scenario of cases) {
    await remote.evaluate((delay) => ((window as any).clearDelay = delay), scenario.clearDelay);
    const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
    // The send button took focus here; the composer is clicked into again, as a person would.
    const typingHere = proxyInput
      ? await page.evaluate(
          () => document.activeElement?.getAttribute("data-proxy-input") === "true",
        )
      : await mirrored
          .locator("#composer")
          .evaluate((node) => node.ownerDocument.activeElement === node);
    if (!typingHere) {
      await mirrored.locator("#composer").click();
      await page.waitForTimeout(300);
    }
    for (const part of scenario.text)
      await (typeof part === "string" ? type(part, scenario.typeDelay) : compose(part[0], part[1]));
    if (scenario.pause) await page.waitForTimeout(scenario.pause);
    await scenario.beforeSend?.();
    if (scenario.how === "enter") await page.keyboard.press("Enter");
    else if (scenario.how === "soft-enter") {
      // The keyboard's placeholder key, then the Return it types: an insertParagraph alone.
      const placeholder = { key: "Unidentified", keyCode: 229, windowsVirtualKeyCode: 229 };
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...placeholder });
      await cdp.send("Input.dispatchKeyEvent", { type: "char", text: "\r" });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...placeholder });
    } else if (scenario.how === "ctrl-enter") await page.keyboard.press("Control+Enter");
    else if (softKeyboard) await mirrored.locator("#send").tap();
    else await mirrored.locator("#send").click();
    await scenario.afterSend?.();
    await page.waitForTimeout(3_500);
    const sent = await remote.evaluate(
      (from) => ((window as any).sentMessages as string[]).slice(from),
      before,
    );
    const pageText = await remote.evaluate(
      () => (window as any).composerView.state.doc.textContent as string,
    );
    const here = (await mirrored.locator("#composer").textContent()) ?? "";
    const changes = await page.evaluate(() => {
      const lab = (window as any).__mirrorInputLab;
      return lab.hybrid?.active() ? (lab.hybrid.lab.changes.splice(0) as string[]) : undefined;
    });
    console.log(JSON.stringify({ label, case: scenario.name, sent, pageText, here, changes }));
    const wrong = [
      ...(JSON.stringify(sent) === JSON.stringify([scenario.expected])
        ? []
        : [`sent ${JSON.stringify(sent)}`]),
      ...(pageText === "" ? [] : [`the page's composer holds ${JSON.stringify(pageText)}`]),
      ...(here === "" ? [] : [`the composer here shows ${JSON.stringify(here)}`]),
    ];
    if (wrong.length > 0) problems.push(`${label}, ${scenario.name}: ${wrong.join("; ")}`);
    // The next case starts from an empty composer on both sides.
    if (pageText !== "") {
      await remote.evaluate(() => {
        const view = (window as any).composerView;
        view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
      });
      await page.waitForTimeout(2_000);
    }
  }
  textCheck.deepEqual(problems, [], `${label}: a sent message stayed in a composer`);
  assert.deepEqual(failures, [], `${label}: the field sync failed`);
  console.log(`${label}: every way of sending leaves both composers empty.`);
}

/**
 * A page that applies IME text 400 ms late: what was typed reaches it exactly once, and both
 * composers are empty after Enter.
 */
async function slowPage({ label, page, remote, mirrored, type, compose }: Mirror): Promise<void> {
  await remote.evaluate(() => ((window as any).slowPage = true));
  const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
  const expected: string[] = [];
  for (const [index, [start, pinyin, text, end]] of [
    ["slow ", "nihao", "你好", " one"],
    ["late ", "zaijian", "再见", ""],
  ].entries()) {
    await type(start!);
    await compose(pinyin!, text!);
    if (end) await type(end);
    // Enter once the page has applied what was typed (a person reads before sending).
    await page.waitForTimeout(900 + index * 300);
    await page.keyboard.press("Enter");
    expected.push(`${start}${text}${end}`);
    await page.waitForTimeout(1_500);
  }
  await remote.evaluate(() => ((window as any).slowPage = false));
  await page.waitForTimeout(2_000);
  const sent = await remote.evaluate(
    (from) => ((window as any).sentMessages as string[]).slice(from),
    before,
  );
  const pageText = await remote.evaluate(
    () => (window as any).composerView.state.doc.textContent as string,
  );
  const here = (await mirrored.locator("#composer").textContent()) ?? "";
  const changes = await page.evaluate(() => {
    const lab = (window as any).__mirrorInputLab;
    return lab.hybrid?.active() ? (lab.hybrid.lab.changes as string[]) : undefined;
  });
  console.log(JSON.stringify({ label, case: "slow-page", sent, pageText, here, changes }));
  textCheck.deepEqual(
    sent,
    expected,
    `${label}: a slow page did not get each message exactly once`,
  );
  textCheck.equal(pageText, "", `${label}: the slow page's composer still holds text`);
  textCheck.equal(here, "", `${label}: the composer here still shows text after a slow page`);
  console.log(`${label}: a page that applies text late gets it exactly once.`);
}

/**
 * The composer's box (#scroller) in a document: how far it is scrolled and can be, how many
 * characters follow the caret (null when the caret is not in the composer), and whether the caret
 * is inside the box's visible part. A string, so that the bundler's helpers stay out of it.
 */
const COMPOSER_BOX = String.raw`(doc) => {
  const box = doc.querySelector("#scroller");
  const field = doc.querySelector("#composer");
  const selection = doc.getSelection();
  let fromEnd = null;
  let caretSeen = false;
  if (selection && selection.rangeCount > 0 && field.contains(selection.focusNode)) {
    const rest = doc.createRange();
    rest.setStart(selection.focusNode, selection.focusOffset);
    rest.setEnd(field, field.childNodes.length);
    fromEnd = rest.toString().length;
    const at = doc.createRange();
    at.setStart(selection.focusNode, selection.focusOffset);
    at.collapse(true);
    const rect = at.getClientRects()[0];
    const seen = box.getBoundingClientRect();
    caretSeen = rect !== undefined && rect.bottom > seen.top && rect.top < seen.bottom;
  }
  return {
    top: Math.round(box.scrollTop),
    max: box.scrollHeight - box.clientHeight,
    fromEnd,
    caretSeen,
  };
}`;
type ComposerBox = { top: number; max: number; fromEnd: number | null; caretSeen: boolean };
const pageBox = (remote: Page) =>
  remote.evaluate(`(${COMPOSER_BOX})(document)`) as Promise<ComposerBox>;
/**
 * The replay's composer box. In single-writer input the caret shown is the proxy's (drawn over the
 * replay, which has no selection of its own): it is seen when it is inside the box on screen, and
 * at the end when the proxy's own field has its caret at the end.
 */
const replayBox = (page: Page) =>
  page.evaluate(`(() => {
    const frame = document.querySelector("#mirror-host iframe");
    const state = (${COMPOSER_BOX})(frame.contentDocument);
    const proxy = document.activeElement;
    if (proxy === null || proxy.getAttribute("data-proxy-input") !== "true") return state;
    const caret = document.querySelector(".proxy-caret");
    const rect = caret === null ? null : caret.getBoundingClientRect();
    const box = frame.contentDocument.querySelector("#scroller").getBoundingClientRect();
    const outer = frame.getBoundingClientRect();
    const scale = frame.offsetWidth > 0 ? outer.width / frame.offsetWidth : 1;
    const top = outer.top + frame.clientTop * scale + box.top * scale;
    const bottom = outer.top + frame.clientTop * scale + box.bottom * scale;
    const middle = rect === null ? null : rect.top + rect.height / 2;
    return {
      ...state,
      fromEnd: proxy.value.length - proxy.selectionEnd,
      caretSeen: middle !== null && rect.height > 0 && middle > top && middle < bottom,
    };
  })()`) as Promise<ComposerBox>;

/**
 * A long paste into a composer whose box scrolls past a height, as claude.ai's does (and, like
 * it, an editor that leaves keeping the caret in view to the browser): 60 lines with Ctrl/Cmd+V
 * on a desktop, or as a phone keyboard's clipboard puts them in (inserted text). Both the page's
 * box and the one here must show the end of the text, where the caret is, and stay there over
 * several seconds and while more is typed after pauses, never back at the start. Scrolled to the
 * start by hand, the box stays there on both until the next key, which brings the caret back.
 */
async function paste(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, type } = mirror;
  await remote.evaluate("composerView.setProps({ handleScrollToSelection: () => true })");
  await remote.evaluate(() => ((window as any).scrollLog = []));
  const pasted = Array.from({ length: 60 }, (_, index) => `pasted line ${index + 1}`).join("\n");
  if (softKeyboard) await page.keyboard.insertText(pasted);
  else {
    await page.evaluate((text) => navigator.clipboard.writeText(text), pasted);
    await page.keyboard.press("ControlOrMeta+V");
  }
  const pageText = () =>
    remote.evaluate(() => {
      const view = (window as any).composerView;
      return view.state.doc.textBetween(0, view.state.doc.content.size, "\n") as string;
    });
  await remote.waitForFunction(
    () => (window as any).composerView.state.doc.childCount >= 60,
    undefined,
    { timeout: 10_000 },
  );
  /**
   * Both boxes at the end of the text with the caret there: once the edit has reached both (the
   * replay's box scrolls smoothly to where the page's went), and then at every look for `ms`.
   */
  const atEnd = async (step: string, ms: number) => {
    const settled = (there: ComposerBox, here: ComposerBox) =>
      there.fromEnd === 0 &&
      here.fromEnd === 0 &&
      there.caretSeen &&
      here.caretSeen &&
      there.top >= there.max - 24 &&
      here.top >= here.max - 24;
    for (let wait = 0; wait < 30; wait++) {
      const [there, here] = await Promise.all([pageBox(remote), replayBox(page)]);
      if (settled(there, here)) break;
      await page.waitForTimeout(100);
    }
    const until = Date.now() + ms;
    do {
      await page.waitForTimeout(250);
      const [there, here] = await Promise.all([pageBox(remote), replayBox(page)]);
      const where = JSON.stringify({ page: there, replay: here });
      assert.ok(
        there.max > 200,
        `${label} paste ${step}: the page's box does not scroll (${where})`,
      );
      // Over a lossy link Chrome's caret after a multi-line insert on a phone can stay some lines
      // short on the page in hybrid input (the record's known gaps); what is typed next is checked.
      if (hybridInput && link.lossRate > 0 && there.fromEnd !== 0)
        console.log(`${label} paste ${step}: the page's caret is ${there.fromEnd} from the end`);
      else assert.equal(there.fromEnd, 0, `${label} paste ${step}: the page's caret (${where})`);
      assert.equal(here.fromEnd, 0, `${label} paste ${step}: the caret here (${where})`);
      // Its last line in view (a line is some 19 px), with the caret on it.
      assert.ok(
        there.top >= there.max - 24 && there.caretSeen,
        `${label} paste ${step}: the page's box is not at the caret (${where})`,
      );
      assert.ok(
        here.top >= here.max - 24 && here.caretSeen,
        `${label} paste ${step}: the box here is not at the caret (${where})`,
      );
    } while (Date.now() < until);
  };
  await atEnd("after pasting", 3_000);
  let expected = pasted;
  for (const word of [" and", " more", " typed"]) {
    await type(word);
    expected += word;
    await atEnd(`after typing "${word.trim()}"`, 1_500);
  }
  textCheck.equal(await pageText(), expected, `${label} paste: the page's composer text`);
  // Never back towards the start, even for a moment between two samples.
  const log = await remote.evaluate(() => (window as any).scrollLog as Array<[number, number]>);
  const { max } = await pageBox(remote);
  assert.ok(
    log.length > 0 && log.every(([, top]) => top > max / 2),
    `${label} paste: the page's box went back towards the start: ${JSON.stringify(log)}`,
  );

  // Scrolled to the start by hand: a wheel on a desktop, a finger's (native) scroll on a phone.
  if (softKeyboard)
    await page.evaluate(() => {
      const frame = document.querySelector("#mirror-host iframe") as HTMLIFrameElement;
      frame.contentDocument!.querySelector("#scroller")!.scrollTop = 0;
    });
  else {
    const point = await page.evaluate(() => {
      const frame = document.querySelector("#mirror-host iframe") as HTMLIFrameElement;
      const rect = frame.contentDocument!.querySelector("#scroller")!.getBoundingClientRect();
      const outer = frame.getBoundingClientRect();
      const scale = outer.width / frame.offsetWidth;
      return {
        x: outer.left + (rect.left + rect.width / 2) * scale,
        y: outer.top + (rect.top + 20) * scale,
      };
    });
    await page.mouse.move(point.x, point.y);
    for (let step = 0; step < 8; step++) {
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(40);
    }
  }
  const boxes = async () => {
    const [there, here] = await Promise.all([pageBox(remote), replayBox(page)]);
    return { page: there, replay: here, up: there.top <= 8 && here.top <= 8 };
  };
  for (let wait = 0; wait < 20 && !(await boxes()).up; wait++) await page.waitForTimeout(150);
  await page.waitForTimeout(1_500);
  const held = await boxes();
  assert.ok(
    held.up,
    `${label} paste: scrolled to the start by hand, the boxes did not stay (${JSON.stringify(held)})`,
  );
  // The next key brings the caret, at the end, back into view.
  await type("!");
  expected += "!";
  await atEnd("after a key in the scrolled box", 1_500);
  textCheck.equal(await pageText(), expected, `${label} paste: the page's text after the scroll`);
  console.log(`${label}: a long paste leaves the composer at its end, there and here.`);
}

/** Bursts into a plain textarea: the stream carries each burst's last value before its ack. */
/**
 * Typing on straight after Enter while the page clears its composer late, after some or all of
 * what was typed after Enter has reached it: the page's clear wins over the sent text, but what
 * was typed after Enter is kept and ends up in both composers, and the sent text never comes back.
 * Asserted for hybrid input; the other modes are measured (the record compares them).
 */
async function afterEnter({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  const cases = [
    { name: "cleared at once", clearDelay: 0, first: "first at once", next: "then more" },
    { name: "cleared after 800 ms", clearDelay: 800, first: "first late", next: "typed on" },
    { name: "cleared after 1.5 s", clearDelay: 1_500, first: "first later", next: "kept text" },
  ];
  const problems: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  await mirrored.locator("#composer").click();
  await page.waitForTimeout(300);
  for (const scenario of cases) {
    await remote.evaluate((delay) => ((window as any).clearDelay = delay), scenario.clearDelay);
    const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
    await type(scenario.first);
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await type(scenario.next);
    await page.waitForTimeout(4_000 + link.rttMs * 4);
    const sent = await remote.evaluate(
      (from) => ((window as any).sentMessages as string[]).slice(from),
      before,
    );
    const pageText = await remote.evaluate(
      () => (window as any).composerView.state.doc.textContent as string,
    );
    const here = (await mirrored.locator("#composer").textContent()) ?? "";
    const lab = await page.evaluate(() => {
      const lab = (window as any).__mirrorInputLab;
      return lab.hybrid?.active() ? { ...lab.hybrid.lab } : null;
    });
    const result = { label, mode: inputMode, case: scenario.name, sent, pageText, here, lab };
    results.push(result);
    console.log(`after-enter ${JSON.stringify(result)}`);
    const wrong = [
      ...(JSON.stringify(sent) === JSON.stringify([scenario.first])
        ? []
        : [`sent ${JSON.stringify(sent)}`]),
      ...(pageText === scenario.next
        ? []
        : [`the page's composer holds ${JSON.stringify(pageText)}`]),
      ...(here === scenario.next ? [] : [`the composer here shows ${JSON.stringify(here)}`]),
    ];
    if (wrong.length > 0) problems.push(`${label}, ${scenario.name}: ${wrong.join("; ")}`);
    // Both composers empty for the next case.
    await remote.evaluate(() => {
      (window as any).clearDelay = null;
      const view = (window as any).composerView;
      view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
    });
    await page.waitForTimeout(2_500 + link.rttMs * 4);
    if (process.env.SMOKE_DEBUG)
      console.log(
        "after-enter dom",
        await mirrored.locator("#composer").evaluate((node) => node.innerHTML),
        await remote.evaluate(() => document.querySelector("#composer")!.innerHTML),
        await page.evaluate(() => (window as any).__mirrorInputLab.hybrid.lab.changes.slice(-6)),
      );
  }
  if (hybridInput)
    textCheck.deepEqual(problems, [], `${label}: text typed after Enter was not kept`);
  else console.log(`${label} after-enter (${inputMode}, measured): ${JSON.stringify(problems)}`);
}

/**
 * A page that mounts a new composer in place of the one Enter sent from and focuses it, while a
 * reply streams in (scripts/compose-e2e.mjs has the same page through the deployed stack). Typing
 * on straight after each send, every message must reach the page as typed, the keys must keep
 * going to the composer (in the replay's frame too), and the mirror must never be rebuilt.
 */
async function remount({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  await remote.evaluate(() => ((window as any).remountOnSend = true));
  await mirrored.locator("#composer").click();
  await page.waitForTimeout(500);
  const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
  const rebuildsBefore = await rebuildCount(page);
  // Each animation frame: where the keys would go, and whether the replay's frame was replaced.
  await page.evaluate(FOCUS_TRAIL);
  const expected: string[] = [];
  try {
    for (let round = 0; round < 4; round++) {
      const text = `message ${round} goes out whole ${"x".repeat(round + 1)}`;
      await type(text);
      await page.waitForTimeout(round % 2 ? 60 : 700);
      await page.keyboard.press("Enter");
      expected.push(text);
      // Straight on, as someone does who has more to say while the reply streams.
      await page.waitForTimeout(round % 2 ? 30 : 250);
    }
    await page.waitForTimeout(4_000 + link.rttMs * 4);
  } finally {
    await remote.evaluate(() => ((window as any).remountOnSend = false));
  }
  const sent = await remote.evaluate(
    (from) => ((window as any).sentMessages as string[]).slice(from),
    before,
  );
  const { lost, frames } = await page.evaluate(() => {
    const trail = (window as any).__remountFocus;
    (window as any).__remountFocus = null;
    return { lost: trail.lost.slice(0, 5) as string[], frames: trail.frames.size as number };
  });
  const rebuilds = (await rebuildCount(page)) - rebuildsBefore;
  console.log(
    `remount ${JSON.stringify({ label, mode: inputMode, sent, lost, frames, rebuilds })}`,
  );
  textCheck.deepEqual(sent, expected, `${label} remount: messages did not reach the page as typed`);
  assert.deepEqual(lost, [], `${label} remount: focus left the composer while typing`);
  assert.equal(rebuilds, 0, `${label} remount: the mirror was rebuilt while typing`);
  assert.equal(frames, 1, `${label} remount: the replay's frame was replaced while typing`);
  console.log(`${label}: focus stays in a composer the page mounts anew, with no rebuild.`);
}

/** Samples, each frame until cleared, where keys would go and which replay frame is shown. */
const FOCUS_TRAIL = `(() => {
  const trail = (window.__remountFocus = { lost: [], frames: new Set() });
  const sample = () => {
    if (window.__remountFocus !== trail) return;
    const frame = document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe");
    if (frame) trail.frames.add(frame);
    const inner = frame?.contentDocument?.activeElement;
    const proxyActive = document.activeElement?.getAttribute("data-proxy-input") === "true";
    const ok = proxyActive || (document.activeElement === frame && inner?.id === "composer");
    if (!ok)
      trail.lost.push(
        (document.activeElement?.tagName) + "/" + (inner?.tagName ?? "-") + "#" + (inner?.id ?? ""),
      );
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
})()`;

/** How many times this viewer has built its mirror from a snapshot (mirror.ts's measure). */
const rebuildCount = (page: Page) =>
  page.evaluate(() => performance.getEntriesByName("mirror-rebuild").length);

/**
 * Hybrid input's promise (as the P1 gate's G6): every character reaches the page's fields as
 * trusted input, never by execCommand or an untrusted event, and no text field gets a whole
 * `value`. Measured for the other modes.
 */
async function checkTrusted(label: string, name: string, remote: Page, sentInput: Up[]) {
  const page = await remote.evaluate(() => ({
    execCommands: (window as any).execCommands as number,
    untrusted: (
      (window as any).inputLog as Array<{ type: string; isTrusted: boolean; target: string }>
    )
      .filter(
        (event) =>
          !event.isTrusted &&
          event.target !== "other" &&
          ["beforeinput", "input", "keydown", "compositionend"].includes(event.type),
      )
      .map((event) => `${event.type}@${event.target}`),
    trustedText: (
      (window as any).inputLog as Array<{
        type: string;
        isTrusted: boolean;
        inputType?: string;
        target: string;
      }>
    ).filter(
      (event) =>
        event.isTrusted &&
        event.type === "beforeinput" &&
        event.target !== "other" &&
        (event.inputType === "insertText" || event.inputType === "insertFromPaste"),
    ).length,
  }));
  const values = sentInput.filter((message) => message.t === "value").length;
  const result = {
    label,
    run: name,
    mode: inputMode,
    values,
    ...page,
    untrusted: page.untrusted.length,
  };
  console.log(`trusted ${JSON.stringify(result)}`);
  if (!hybridInput) return;
  assert.equal(values, 0, `${label} ${name}: a whole value was sent for a text field`);
  assert.equal(
    page.execCommands,
    0,
    `${label} ${name}: the page's fields were edited by execCommand`,
  );
  assert.deepEqual(
    page.untrusted.slice(0, 5),
    [],
    `${label} ${name}: untrusted input events reached the page's fields`,
  );
}

/**
 * A page menu attached to the composer (claude.ai's slash commands, mentions, autocomplete):
 * Up, Down and Enter typed while it is open go to the page's menu, not the caret here. "/" opens
 * it; Down, Down, Up make "beta" active; Enter puts "beta " in the composer and sends nothing.
 */
async function slashMenu({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  const settle = async () => {
    await page.waitForTimeout(400);
    await page
      .waitForFunction(
        () => (window as any).__mirrorInputLab?.outstanding("composer") === 0,
        undefined,
        { timeout: 10_000 },
      )
      .catch(() => undefined);
    await page.waitForTimeout(300 + link.rttMs * 2);
  };
  await mirrored.locator("#composer").click();
  await remote.evaluate(() => {
    const view = (window as any).composerView;
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
  });
  await settle();
  const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
  await type("/");
  // The menu shows here as on the page before the person picks from it.
  await mirrored.locator("#slash").waitFor({ state: "visible", timeout: 10_000 });
  for (const key of ["ArrowDown", "ArrowDown", "ArrowUp"]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(80);
  }
  await settle();
  const active = await remote.evaluate(() => (window as any).slashMenu.active as number);
  await page.keyboard.press("Enter");
  await settle();
  const picked = await remote.evaluate(
    () => (window as any).composerView.state.doc.textContent as string,
  );
  await type("x");
  await settle();
  const result = {
    label,
    mode: inputMode,
    active,
    keys: await remote.evaluate(() => (window as any).slashMenu.keys as string[]),
    picked,
    pageText: await remote.evaluate(
      () => (window as any).composerView.state.doc.textContent as string,
    ),
    here: (await mirrored.locator("#composer").textContent()) ?? "",
    sent: await remote.evaluate(
      (from) => ((window as any).sentMessages as string[]).slice(from),
      before,
    ),
  };
  console.log(`slash-menu ${JSON.stringify(result)}`);
  assert.equal(result.active, 1, `${label} slash-menu: Up and Down did not reach the page's menu`);
  assert.deepEqual(
    result.keys,
    ["ArrowDown", "ArrowDown", "ArrowUp", "Enter"],
    `${label} slash-menu: the page's menu got other keys`,
  );
  assert.equal(result.picked, "beta ", `${label} slash-menu: Enter did not pick the option`);
  assert.equal(result.pageText, "beta x", `${label} slash-menu: the page's composer`);
  assert.equal(result.here, "beta x", `${label} slash-menu: the composer here`);
  assert.deepEqual(result.sent, [], `${label} slash-menu: Enter sent a message`);
  await remote.evaluate(() => {
    const view = (window as any).composerView;
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
  });
  console.log(`${label}: the page's slash menu takes Up, Down and Enter.`);
}

async function textarea({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  await mirrored.locator("#plain").click();
  await page.waitForTimeout(300);
  const typed: string[] = [];
  for (const burst of ["first burst", " and a second", " then a third, with a comma", " fourth"]) {
    await type(burst, 15);
    typed.push(burst);
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(1_000);
  const value = await remote.evaluate(
    () => (document.getElementById("plain") as HTMLTextAreaElement).value,
  );
  const here = await mirrored.locator("#plain").inputValue();
  assert.equal(value, typed.join(""), `${label}: the textarea did not get what was typed`);
  textCheck.equal(here, value, `${label}: the textarea here differs from the page's`);
  console.log(`${label}: a plain textarea follows bursts of typing.`);
}

/** The ack checks for one run (nothing to check with MIRROR_INPUT_ACKS=off but that none came). */
async function checkAcks(label: string, name: string, page: Page, acks: AckHarness) {
  await page.waitForTimeout(500);
  await acks.settle();
  const report = await page.evaluate(readLabScript, "composer");
  if (acks.mode === "off") {
    assert.equal(report.acks.length, 0, `${label} ${name}: acks came with MIRROR_INPUT_ACKS=off`);
    assert.equal(report.stamped, 0, `${label} ${name}: input was stamped without ack1`);
    return;
  }
  const finals = report.settled.filter((settled) => settled.final);
  const compared = finals.filter((settled) => settled.localHash !== undefined && settled.edit);
  const matched = compared.filter((settled) => settled.localHash === settled.edit!.hash).length;
  // From the last key into a field to its echo window closing, as the viewer's echo filter saw it.
  const windowMs = report.windows.map((closed) => closed.ms);
  const guardFences = Object.values(acks.guard).reduce((sum, count) => sum + count, 0);
  const inputFences = (acks.scheduler()?.fenceCount() ?? 0) - guardFences;
  const result = {
    label,
    run: name,
    link: describeLink(link),
    mode: acks.mode,
    stamped: report.stamped,
    acks: acks.sent.length,
    fences: acks.scheduler()?.fenceCount() ?? 0,
    finals: finals.length,
    guardFences,
    fencesPerBurst: finals.length === 0 ? null : Number((inputFences / finals.length).toFixed(2)),
    maxAckBytes: Math.max(0, ...acks.sent.map((entry) => entry.bytes)),
    maxAckDeflated: Math.max(0, ...acks.sent.map((entry) => entry.deflated)),
    pageHash: `${acks.pageHash.match}/${acks.pageHash.match + acks.pageHash.mismatch}`,
    replayHash: `${matched}/${compared.length}`,
    textareaOrder: acks.ordering,
    richOrder: acks.richOrdering,
    windows: windowMs.length,
    windowsByLiveness: report.windows.filter((closed) => closed.how !== "ack").length,
    windowCloseP95: percentile(windowMs, 0.95),
    slowWindows: report.windows
      .filter((closed) => closed.ms > link.rttMs + link.jitterMs + 150)
      .map((closed) => `${closed.how} ${Math.round(closed.ms)}`),
    slowAcks: report.settled
      .filter((settled) => (settled.rtt ?? 0) > 500)
      .map((settled) => [settled.iseq, settled.final, Math.round(settled.rtt!)]),
    fenceP95: percentile(acks.fenceTimes, 0.95),
    finalLags: acks.finalLags.map(Math.round),
    guard: acks.guard,
    dispatchOnly: report.stats.dispatchOnlyAcks,
    decayWhileOutstanding: report.stats.decayWhileOutstanding,
    ackRtt: [report.stats.ackRttP50, report.stats.ackRttP95],
  };
  measured.push(result);
  console.log(`acks ${JSON.stringify(result)}`);
  assert.deepEqual(
    coverageProblems(report).slice(0, 5),
    [],
    `${label} ${name}: inputs not acknowledged once`,
  );
  assert.equal(report.stats.dispatchOnlyAcks, 0, `${label} ${name}: acks without a fence`);

  assert.deepEqual(
    acks.sent.filter((entry) => entry.viewerId !== "viewer"),
    [],
    `${label} ${name}: acks went to another viewer`,
  );
  assert.equal(acks.ordering.outOfOrder, 0, `${label} ${name}: a value came after its ack`);
  assert.equal(
    acks.richOrdering.outOfOrder,
    0,
    `${label} ${name}: the editor's text came after its ack ${JSON.stringify(acks.richOrdering)}`,
  );
  // Something was checked: the field's node in the acks is the one rrweb's events name.
  if (name === "textarea" || name === "fields")
    assert.ok(acks.ordering.inOrder >= 3, `${label} ${name}: no burst's value was ordered`);
  else assert.ok(acks.richOrdering.inOrder > 0, `${label} ${name}: no burst's text was ordered`);
  assert.ok(
    result.maxAckDeflated <= 160,
    `${label} ${name}: an ack took ${result.maxAckDeflated} bytes deflated`,
  );
  // The select-all runs type 150 characters in one go: a burst that long is fenced every 64.
  if (result.fencesPerBurst !== null && !name.startsWith("selectAll"))
    assert.ok(
      result.fencesPerBurst <= 2,
      `${label} ${name}: ${result.fencesPerBurst} fences per burst (${inputFences} for ${finals.length})`,
    );
  // The replay's own field, at each burst's final ack, hashes as the page's in the textarea, where
  // the page changes nothing itself. In the composer the page clears what Enter sent and rewrites
  // input rules: the replay still holds those back when the ack settles, and the mismatch is what
  // asks for the page's editor (logged only). A stall can split a burst: its first final ack then
  // covers less than this field already shows, so it is checked on links without stalls.
  // Hybrid input's field is the person's, ahead of the page's: over a lossy link a burst splits
  // as over a stalled one.
  if (
    name === "textarea" &&
    link.stallRate === 0 &&
    !(hybridInput && link.lossRate > 0) &&
    compared.length > 0
  )
    assert.ok(
      matched === compared.length,
      `${label} ${name}: the replay's field matched the page's hash ${result.replayHash}`,
    );
  // Buffered drafts never edit the replay, so no typing echo window should open.
  if (name === "buffered") assert.equal(windowMs.length, 0);
  // A phone types with insertText alone in "caret": no composition ends there to close a window.
  // Hybrid input holds a textarea's value back itself, without echo windows. In "remount" it
  // sends what is typed into a composer the page mounted anew without writing it here, until
  // everything is acknowledged: nothing is held back there, and the window of the first composer
  // ends with its removal when a late ack had not closed it yet.
  if (
    !proxyInput &&
    name !== "buffered" &&
    !(name === "caret" && label === "Phone") &&
    !(hybridInput && (name === "textarea" || name === "remount"))
  )
    assert.ok(windowMs.length > 0, `${label} ${name}: no echo window closed`);
  // At the end of each burst the page reports its own field's text: all of it for the textarea,
  // at least 99 % for ProseMirror (which may still be rendering). Over a lossy link input
  // arrives in bursts after each stall, and the text is read after the ack went out: the next
  // burst can already be in it, so 85 % there.
  const hashed = acks.pageHash.match + acks.pageHash.mismatch;
  // The slow page applies text 400 ms after it came, after the fence read its field: hybrid and
  // single-writer input send an IME's text as one insertion, whose fence can be that early.
  const late =
    link.lossRate > 0 || link.stallRate > 0 || (name === "slowPage" && inputMode !== "legacy");
  const least = name === "textarea" ? 1 : late ? 0.85 : 0.99;
  if (hashed > 0)
    assert.ok(
      acks.pageHash.match / hashed >= least,
      `${label} ${name}: the page's final hashes matched its text ${result.pageHash}`,
    );
  // A stalled link holds frames for up to 600 ms: the budget is checked on links without stalls
  // (CI also runs the rounds at 300 ms without them). It is checked for typing bursts: when a
  // message is sent, the replay may play the ack's marker late after the page's own changes
  // (logged as slowWindows and slowAcks).
  const budget = link.rttMs + link.jitterMs + 150;
  if (
    !proxyInput &&
    !(hybridInput && name === "textarea") &&
    link.stallRate === 0 &&
    !(hybridInput && link.lossRate > 0) &&
    (name === "rounds" || name === "textarea") &&
    result.windowCloseP95 !== null
  )
    assert.ok(
      result.windowCloseP95 <= budget,
      `${label} ${name}: the echo window closed after ${result.windowCloseP95} ms (p95)`,
    );
}

/** The page's composer: its text and selection as offsets into it (one paragraph). */
const pageField = (remote: Page) =>
  remote.evaluate(() => {
    const view = (window as any).composerView;
    const { from, to } = view.state.selection;
    const text = view.state.doc.textBetween(0, view.state.doc.content.size, "\n") as string;
    // The text before a position, paragraphs joined by line breaks, is its offset.
    const sel: [number, number] = [
      (view.state.doc.textBetween(0, from, "\n") as string).length,
      (view.state.doc.textBetween(0, to, "\n") as string).length,
    ];
    return { text, sel };
  });

/**
 * What the viewer shows of the composer's caret and selection, and where offsets of the replay's
 * composer are on screen: the caret drawn (the proxy's caret element, or the replay's own focused
 * field on the legacy path), the text shown selected, and the ends of its highlight (the proxy's
 * selection layer, or the replay's own selection). A string, so that the bundler's helpers stay
 * out of it.
 */
const VIEWER_CARET = String.raw`(offsets) => {
  const frame = document.querySelector("#mirror-host iframe");
  const doc = frame.contentDocument;
  const field = doc.querySelector("#composer");
  const frameRect = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 ? frameRect.width / frame.offsetWidth : 1;
  const map = (x, y) => ({
    x: frameRect.left + frame.clientLeft * scale + x * scale,
    y: frameRect.top + frame.clientTop * scale + y * scale,
  });
  const pointOf = (at) => {
    const walker = doc.createTreeWalker(field, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let left = at;
    let point = null;
    let lastText = null;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.nodeType === 1) {
        // A line break inside a paragraph is one offset (a placeholder break is none).
        if (node.nodeName === "BR" && !node.classList.contains("ProseMirror-trailingBreak") && lastText !== null) {
          if (left === 0) {
            point = { node: lastText, offset: lastText.data.length };
            break;
          }
          left -= 1;
        }
        continue;
      }
      // A new paragraph: the line break between them is one offset.
      if (lastText !== null && lastText.parentElement.closest("p") !== node.parentElement.closest("p")) {
        if (left === 0) {
          point = { node: lastText, offset: lastText.data.length };
          break;
        }
        left -= 1;
      }
      lastText = node;
      if (left <= node.data.length) {
        point = { node, offset: left };
        break;
      }
      left -= node.data.length;
    }
    if (lastText === null) {
      const line = field.querySelector("p") || field;
      const rect = line.getBoundingClientRect();
      const style = getComputedStyle(line);
      return map(rect.left + (parseFloat(style.paddingLeft) || 0), rect.top + rect.height / 2);
    }
    const target = point || { node: lastText, offset: lastText.data.length };
    const range = doc.createRange();
    range.setStart(target.node, target.offset);
    range.collapse(true);
    let rect = range.getClientRects()[0] || null;
    if (rect === null || rect.height === 0) {
      range.setStart(target.node, Math.max(0, target.offset - 1));
      range.setEnd(target.node, target.offset);
      const before = range.getClientRects()[0];
      rect = new DOMRect(before.right, before.top, 0, before.height);
    }
    return map(rect.left, rect.top + rect.height / 2);
  };
  const points = offsets.map(pointOf);
  const ends = (rects, toViewer) => {
    const list = [...rects].filter((rect) => rect.width > 0 && rect.height > 0);
    if (list.length === 0) return null;
    const first = list[0];
    const last = list[list.length - 1];
    const start = { x: first.left, y: first.top + first.height / 2 };
    const end = { x: last.right, y: last.top + last.height / 2 };
    return toViewer
      ? { start: map(start.x, start.y), end: map(end.x, end.y) }
      : { start, end };
  };
  let caret = null;
  let selected = "";
  let highlight = null;
  const proxy = document.activeElement?.getAttribute("data-proxy-input") === "true";
  if (proxy) {
    const proxyCaret = document.querySelector(".proxy-caret");
    if (proxyCaret !== null && getComputedStyle(proxyCaret).display !== "none") {
      const rect = proxyCaret.getBoundingClientRect();
      if (rect.height > 0)
        caret = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, kind: "proxy" };
    }
    const layer = document.querySelector(".proxy-selection");
    selected = (layer && layer.getAttribute("data-selected")) || "";
    if (layer) highlight = ends([...layer.children].map((child) => child.getBoundingClientRect()), false);
  } else {
    const selection = doc.getSelection();
    const focused = doc.activeElement === field || field.contains(doc.activeElement);
    if (focused && selection !== null && selection.rangeCount > 0) {
      selected = selection.toString();
      if (selection.isCollapsed) {
        const range = doc.createRange();
        range.setStart(selection.focusNode, selection.focusOffset);
        range.collapse(true);
        const rect = range.getClientRects()[0];
        caret = rect
          ? { ...map(rect.left, rect.top + rect.height / 2), kind: "native" }
          : { ...points[0], kind: "native-unmeasured" };
      } else highlight = ends(selection.getRangeAt(0).getClientRects(), true);
    }
  }
  const lab = window.__mirrorInputLab;
  const predicted = lab && lab.proxy && lab.proxy.active() ? lab.proxy.predicted() : null;
  return { points, caret, selected, highlight, predicted };
}`;
type Point = { x: number; y: number };
type ViewerCaret = {
  points: Point[];
  caret: (Point & { kind: string }) | null;
  selected: string;
  highlight: { start: Point; end: Point } | null;
  predicted: unknown;
};
const viewerCaret = (page: Page, offsets: number[]): Promise<ViewerCaret> =>
  page.evaluate(`(${VIEWER_CARET})(${JSON.stringify(offsets)})`);

/** The point of offset `at` in the replay's composer, in viewer coordinates (for a press). */
const pointAt = async (page: Page, at: number) => (await viewerCaret(page, [at])).points[0]!;

const near = (a: Point, b: Point) => Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 6;

/**
 * Caret and selection while typing: the caret is shown where the page's is, arrows and Home/End
 * and Shift+arrows move and extend it at once, a press places it, a double-click selects a word,
 * Ctrl+A selects all, and typing after moving the caret lands in the middle of the text.
 */
/**
 * In the viewer: every input acknowledged and, with single-writer input, nothing the proxy still
 * holds. Without the inputlab (never the case here: inputlab=1) there is nothing to wait for.
 */
const LAB_SETTLED = () => {
  const lab = (window as any).__mirrorInputLab;
  if (lab === undefined) return true;
  const proxy = lab.proxy?.active() === true;
  return lab.outstanding("composer") === 0 && (!proxy || lab.proxy.state().pending === 0);
};

/**
 * Waits `before` ms, then until LAB_SETTLED holds (a slow link takes longer), then 300 ms for the
 * replay to show it. Whether it held within `timeoutMs`; `strict` throws instead.
 */
async function settled(
  page: Page,
  timeoutMs: number,
  { before = 300, strict = false } = {},
): Promise<boolean> {
  await page.waitForTimeout(before);
  let held = true;
  try {
    await page.waitForFunction(LAB_SETTLED, undefined, { timeout: timeoutMs });
  } catch (error) {
    if (strict) throw error;
    held = false;
  }
  await page.waitForTimeout(300);
  return held;
}

async function caret(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, type } = mirror;
  /** Until every input was acknowledged and the replay shows it. */
  const settle = () => settled(page, 15_000, { before: 400, strict: true });
  /**
   * The viewer shows a caret at `at`, or with `selected`, that text highlighted from offset `at`
   * to `to`. Right away (the prediction) when `soon`, else once the page has answered.
   */
  const expectShown = async (step: string, at: number, selected = "", soon = false, to = at) => {
    if (soon) await page.waitForTimeout(60);
    const shown = await viewerCaret(page, [at, to]);
    const where = JSON.stringify(shown);
    if (selected === "") {
      assert.ok(shown.caret !== null, `${label} caret ${step}: no caret shown (${where})`);
      assert.ok(
        near(shown.caret!, shown.points[0]!),
        `${label} caret ${step}: the caret is not shown at offset ${at} (${where})`,
      );
    } else {
      assert.ok(
        shown.highlight !== null &&
          near(shown.highlight.start, shown.points[0]!) &&
          near(shown.highlight.end, shown.points[1]!),
        `${label} caret ${step}: the selection is not highlighted from ${at} to ${to} (${where})`,
      );
    }
    assert.equal(
      shown.selected,
      selected,
      `${label} caret ${step}: the selection shown (${where})`,
    );
  };
  const expectPage = async (step: string, text: string, sel: [number, number]) => {
    const field = await pageField(remote);
    assert.equal(field.text, text, `${label} caret ${step}: the page's text`);
    assert.deepEqual(field.sel, sel, `${label} caret ${step}: the page's selection`);
  };
  const press = async (key: string, times = 1) => {
    for (let index = 0; index < times; index++) await page.keyboard.press(key);
  };
  const shortcut = process.platform === "darwin" ? "Meta" : "Control";

  // An empty field still shows its caret.
  await settle();
  await expectShown("empty", 0);
  await type("hello world");
  await settle();
  await expectPage("typed", "hello world", [11, 11]);
  await expectShown("typed", 11);

  // Arrows move it at once; what is typed next lands there.
  await press("ArrowLeft", 5);
  await expectShown("left x5", 6, "", true);
  await settle();
  await expectPage("left x5", "hello world", [6, 6]);
  await expectShown("left x5 settled", 6);
  await type("big ");
  await settle();
  await expectPage("typed in the middle", "hello big world", [10, 10]);
  await expectShown("typed in the middle", 10);
  await press("Home");
  await expectShown("Home", 0, "", true);
  await press("End");
  await expectShown("End", 15, "", true);
  await settle();
  await expectPage("End", "hello big world", [15, 15]);

  // Shift+arrows extend a selection, shown at once; typing replaces it.
  await press("Shift+ArrowLeft", 5);
  await expectShown("shift+left x5", 10, "world", true, 15);
  await settle();
  await expectPage("shift+left x5", "hello big world", [10, 15]);
  await expectShown("shift+left x5 settled", 10, "world", false, 15);
  await type("there");
  await settle();
  await expectPage("typed over the selection", "hello big there", [15, 15]);
  await expectShown("typed over the selection", 15);
  await press("Shift+ArrowLeft", 6);
  await press("Backspace");
  await settle();
  await expectPage("backspace over the selection", "hello big", [9, 9]);
  await expectShown("backspace over the selection", 9);

  // A press places the caret; a double-click selects a word.
  const at = await pointAt(page, 6);
  if (softKeyboard) await page.touchscreen.tap(at.x + 1, at.y);
  else await page.mouse.click(at.x + 1, at.y);
  await settle();
  await expectPage("pressed at 6", "hello big", [6, 6]);
  await expectShown("pressed at 6", 6);
  await type("very ");
  await settle();
  await expectPage("typed after the press", "hello very big", [11, 11]);
  await expectShown("typed after the press", 11);
  if (!softKeyboard) {
    const word = await pointAt(page, 7);
    await page.mouse.dblclick(word.x + 2, word.y);
    await settle();
    await expectPage("double-click", "hello very big", [6, 10]);
    await expectShown("double-click", 6, "very", false, 10);
    if (proxyInput) {
      // Copy takes the selected text (the proxy's copy event; the legacy path's is native).
      await page.evaluate(() => {
        (window as any).copied = null;
        window.addEventListener("copy", (event) => {
          (window as any).copied = event.clipboardData?.getData("text/plain") ?? null;
        });
      });
      await press(`${shortcut}+c`);
      assert.equal(
        await page.evaluate(() => (window as any).copied),
        "very",
        `${label} caret: copy did not take the selected text`,
      );
    }
  }

  let text = "hello very big";
  if (proxyInput) {
    // A soft keyboard's own cursor control (iOS's space-bar trackpad) moves the proxy's caret
    // with no key event: the page's caret follows, and the next character lands there.
    await press("End");
    await settle();
    await page.evaluate(() => {
      const proxy = document.querySelector("[data-proxy-input]") as HTMLTextAreaElement;
      const at = (proxy.selectionStart ?? 0) - 9;
      proxy.setSelectionRange(at, at);
    });
    await settle();
    await expectPage("keyboard cursor", text, [5, 5]);
    await expectShown("keyboard cursor", 5);
    await type("!");
    await settle();
    text = "hello! very big";
    await expectPage("typed after the keyboard cursor", text, [6, 6]);
    await expectShown("typed after the keyboard cursor", 6);
  }

  // Ctrl/Cmd+A selects everything; Backspace empties it.
  await press(`${shortcut}+a`);
  await settle();
  // The legacy path selects all in the replay only; its Backspace then syncs the whole field.
  if (proxyInput || hybridInput) await expectPage("select all", text, [0, text.length]);
  await expectShown("select all", 0, text, false, text.length);
  await press("Backspace");
  await settle();
  await expectPage("emptied", "", [0, 0]);
  await expectShown("emptied", 0);

  if (proxyInput || hybridInput) {
    // Up and down go by the lines on screen, keeping the column where they began, as the
    // page's own caret does.
    await type("one");
    await press("Shift+Enter");
    await type("two!");
    await settle();
    await expectPage("two lines", "one\ntwo!", [8, 8]);
    await expectShown("two lines", 8);
    if (hybridInput) {
      // The browser moves the caret up and down itself (its own column memory): wherever it
      // goes, the page's caret follows.
      const local = async () =>
        (await page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local())) as {
          anchor: number;
          head: number;
        };
      for (const keys of [["ArrowUp"], ["ArrowDown"], ["ArrowLeft", "ArrowUp"]]) {
        for (const key of keys) await press(key);
        await settle();
        const here = await local();
        assert.equal(
          here.head <= 3,
          keys.at(-1) === "ArrowUp",
          `${label} caret ${keys.join("+")}: the caret is on the wrong line (${here.head})`,
        );
        await expectShown(keys.join("+"), here.head);
        await expectPage(keys.join("+"), "one\ntwo!", [here.anchor, here.head]);
      }
    } else {
      await press("ArrowUp");
      await expectShown("up", 3, "", true);
      await settle();
      await expectPage("up", "one\ntwo!", [3, 3]);
      await press("ArrowDown");
      await expectShown("down", 8, "", true);
      await settle();
      await expectPage("down", "one\ntwo!", [8, 8]);
      await press("ArrowLeft");
      await press("ArrowUp");
      await expectShown("left, up", 3, "", true);
      await settle();
      await expectPage("left, up", "one\ntwo!", [3, 3]);
    }
  }
  console.log(`${label}: the caret and selection follow arrows, presses and typing.`);
}

/** Fields styled as real pages style theirs, for the fields scenario (ids f-*). */
const STYLED_FIELDS = String.raw`() => {
  document.getElementById("thread").style.display = "none";
  const box = document.createElement("div");
  box.id = "styled";
  box.style.cssText = "padding:8px;background:#fff";
  box.innerHTML =
    '<input id="f-search" placeholder="Search chats" style="box-sizing:border-box;display:block;width:300px;height:44px;padding:0 12px;border:1px solid #888;border-radius:22px;font:15px sans-serif;color:#111;background:#fff;margin:0 0 6px">' +
    '<input id="f-tall" style="box-sizing:content-box;display:block;width:300px;height:30px;padding:9px 16px;border:1px solid #888;font:18px sans-serif;color:#111;background:#fff;margin:0 0 6px">' +
    '<input id="f-line" style="display:block;width:300px;height:40px;line-height:40px;padding:0 8px;border:1px solid #888;font:14px serif;color:#111;background:#fff;margin:0 0 6px">' +
    '<input id="f-center" style="display:block;width:300px;height:36px;padding:2px 6px;border:1px solid #888;font:16px sans-serif;letter-spacing:1px;text-align:center;color:#111;background:#fff;margin:0 0 6px">' +
    '<textarea id="f-pad" rows="2" style="display:block;width:300px;padding:14px 10px;line-height:1.8;border:1px solid #888;font:15px sans-serif;color:#111;background:#fff;margin:0 0 6px"></textarea>' +
    '<div id="f-ce" contenteditable="true" style="width:300px;min-height:30px;padding:10px;line-height:2.2;border:1px solid #888;font:17px sans-serif;color:#111;background:#fff"></div>';
  document.body.prepend(box);
}`;

/** The box around the dark pixels (text, not borders or placeholders) of a clip of the viewer. */
async function inkBox(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
): Promise<{ left: number; top: number; right: number; bottom: number } | null> {
  const png = await page.screenshot({ clip });
  return page.evaluate(`(${INK_BOX})(${JSON.stringify(png.toString("base64"))})`);
}
const INK_BOX = String.raw`async (data) => {
    const blob = await (await fetch("data:image/png;base64," + data)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    // Screenshot pixels to CSS pixels.
    const ratio = window.devicePixelRatio || 1;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (let y = 0; y < bitmap.height; y++)
      for (let x = 0; x < bitmap.width; x++) {
        const at = (y * bitmap.width + x) * 4;
        const luminance = 0.3 * pixels[at] + 0.59 * pixels[at + 1] + 0.11 * pixels[at + 2];
        if (luminance >= 100) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
      }
    if (left === Infinity) return null;
    const css = (value) => Math.round((value / ratio) * 10) / 10;
    return { left: css(left), top: css(top), right: css(right), bottom: css(bottom) };
}`;

/**
 * Text typed into differently styled fields (single-line inputs that center their text, with
 * padding, a line height, centered text; a padded textarea; an editing host with a tall line) is
 * predicted exactly where the page then shows it: while the page has none of it (its input held
 * at the gateway) the predicted glyphs are drawn, and once the page's echo is in the replay its
 * glyphs must cover the same box, within 2 px.
 */
async function fields(mirror: Mirror): Promise<void> {
  const { label, page, remote, mirrored, type, hold } = mirror;
  if (!proxyInput) {
    console.log(`${label}: the fields scenario checks the prediction (single-writer input only).`);
    return;
  }
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-ce").waitFor();
  // The caret blinks: it is not part of what is compared.
  await page.addStyleTag({ content: ".proxy-caret{visibility:hidden!important}" });
  const settle = async () => {
    await page.waitForTimeout(300);
    await page.waitForFunction(
      () => {
        const lab = (window as any).__mirrorInputLab;
        return lab.outstanding("composer") === 0 && lab.proxy.state().pending === 0;
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.waitForTimeout(300);
  };
  const misses: string[] = [];
  for (const id of ["f-search", "f-tall", "f-line", "f-center", "f-pad", "f-ce"]) {
    const field = mirrored.locator(`#${id}`);
    await field.click();
    await settle();
    for (const [step, text] of [
      ["empty", "Hg jy"],
      ["appended", " Qp!"],
    ] as const) {
      const box = (await field.boundingBox())!;
      // The field's own box: the fields are 6 px apart, so nothing of another one is in it.
      const clip = {
        x: Math.max(0, Math.floor(box.x) - 2),
        y: Math.max(0, Math.floor(box.y) - 2),
        width: Math.ceil(box.width) + 4,
        height: Math.ceil(box.height) + 4,
      };
      hold(true);
      await type(text, 20);
      await page.waitForTimeout(250);
      const predicted = await inkBox(page, clip);
      const state = await page.evaluate(() => (window as any).__mirrorInputLab.proxy.state());
      hold(false);
      await settle();
      const shown = await inkBox(page, clip);
      const where = JSON.stringify({ predicted, shown, drawn: state.text, chip: state.chip });
      console.log(`${label} fields ${id} ${step}: ${where}`);
      if (predicted === null || shown === null) {
        misses.push(`${id} ${step}: nothing drawn ${where}`);
        continue;
      }
      const off = Math.max(
        Math.abs(predicted.left - shown.left),
        Math.abs(predicted.top - shown.top),
        Math.abs(predicted.right - shown.right),
        Math.abs(predicted.bottom - shown.bottom),
      );
      if (off > 2) misses.push(`${id} ${step}: the prediction is ${off}px off ${where}`);
    }
  }
  assert.deepEqual(misses, [], `${label} fields: predicted text is not where the page shows it`);
  console.log(`${label}: predicted text in styled fields lands where the page shows it.`);
}

/** The field's text on the page (the composer's, a textarea's or an input's). */
const pageText = (remote: Page, selector: string) =>
  remote.evaluate((selector) => {
    if (selector === "#composer") {
      const view = (window as any).composerView;
      return view.state.doc.textBetween(0, view.state.doc.content.size, "\n") as string;
    }
    const field = document.querySelector(selector) as HTMLInputElement;
    // A plain editing host: its lines as shown.
    if (field.isContentEditable) return field.innerText.replace(/\n$/, "");
    return field.value;
  }, selector);

/**
 * Select all, then Backspace, Delete or typing over it, in the composer, a textarea and an input,
 * with more text than the proxy's window holds: the page's field must end up empty (or holding
 * just what was typed). On a desktop by Ctrl+A or Cmd+A (both: a Windows viewer on a Mac persona,
 * a Mac viewer), on a phone by the keyboard's own Select All (the proxy's whole window selected).
 */
async function selectAll(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type } = mirror;
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-search").waitFor();
  const platform = await remote.evaluate(() => navigator.platform);
  console.log(`${label} select all: the page's platform is ${platform}`);
  /**
   * Until the viewer has its acks and its prediction is gone. A page that only changed its
   * selection may leave the last ack waiting for the stream's next event: that is counted, not
   * waited out, since what is checked here is the page's own text.
   */
  let unsettled = 0;
  const settle = async () => {
    if (!(await settled(page, 5_000))) unsettled += 1;
  };
  const long =
    "A message much longer than the window the proxy holds around its caret, " +
    "typed in one go so that select all has to reach well past either end of it.";
  const ways: Array<"Control" | "Meta" | "native"> = !proxyInput
    ? ["Control"]
    : softKeyboard
      ? ["native"]
      : ["Control", "Meta"];
  const misses: string[] = [];
  for (const selector of ["#composer", "#plain", "#f-search"])
    for (const way of ways)
      for (const then of ["Backspace", "Delete", "replace"] as const) {
        const step = `${selector} ${way}+A then ${then}`;
        await mirrored.locator(selector).click();
        await settle();
        if ((await pageText(remote, selector)) !== "") {
          misses.push(`${step}: the field was not empty to begin with`);
          continue;
        }
        await type(long, 2);
        await settle();
        const typed = await pageText(remote, selector);
        if (typed !== long) {
          misses.push(`${step}: typing gave ${JSON.stringify(typed)}`);
          continue;
        }
        if (way === "native")
          await page.evaluate(() =>
            (document.querySelector("[data-proxy-input]") as HTMLTextAreaElement).select(),
          );
        else await page.keyboard.press(`${way}+a`);
        await settle();
        if (then === "replace") await type("new", 20);
        else await page.keyboard.press(then);
        await settle();
        const text = await pageText(remote, selector);
        const expected = then === "replace" ? "new" : "";
        if (text !== expected) misses.push(`${step}: the page holds ${JSON.stringify(text)}`);
        // Empty again for the next step, as the page would be.
        if (text !== "")
          await remote.evaluate((selector) => {
            if (selector === "#composer") {
              const view = (window as any).composerView;
              view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
            } else (document.querySelector(selector) as HTMLInputElement).value = "";
          }, selector);
        await settle();
      }
  assert.deepEqual(misses, [], `${label} select all: the page's field was not emptied or replaced`);
  console.log(
    `${label}: select all then delete or type empties or replaces the field (${unsettled} waits for an ack ran out).`,
  );
}
async function selectAllMac(mirror: Mirror): Promise<void> {
  await selectAll(mirror);
}

/**
 * How far apart the dark pixels (text) of two screenshots of the same clip are: the dark pixels of
 * each that have none of the other's within `radius` CSS pixels, and how many dark pixels each has.
 */
const INK_DIFF = String.raw`async ({ a, b, radius }) => {
  const mask = async (data) => {
    const blob = await (await fetch("data:image/png;base64," + data)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const dark = new Uint8Array(bitmap.width * bitmap.height);
    let count = 0;
    for (let at = 0; at < dark.length; at++) {
      const luminance = 0.3 * pixels[at * 4] + 0.59 * pixels[at * 4 + 1] + 0.11 * pixels[at * 4 + 2];
      if (luminance < 100) {
        dark[at] = 1;
        count += 1;
      }
    }
    return { dark, width: bitmap.width, height: bitmap.height, count };
  };
  const one = await mask(a);
  const two = await mask(b);
  if (one.width !== two.width || one.height !== two.height) return { sizes: false };
  const { width, height } = one;
  const r = Math.max(1, Math.round(radius * (window.devicePixelRatio || 1)));
  // Each mask grown by r in both directions (a square), rows then columns.
  const grow = (dark) => {
    const rows = new Uint8Array(dark.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        if (!dark[y * width + x]) continue;
        for (let dx = Math.max(0, x - r); dx <= Math.min(width - 1, x + r); dx++) rows[y * width + dx] = 1;
      }
    const out = new Uint8Array(dark.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        if (!rows[y * width + x]) continue;
        for (let dy = Math.max(0, y - r); dy <= Math.min(height - 1, y + r); dy++) out[dy * width + x] = 1;
      }
    return out;
  };
  const grownOne = grow(one.dark);
  const grownTwo = grow(two.dark);
  let missA = 0;
  let missB = 0;
  for (let at = 0; at < one.dark.length; at++) {
    if (one.dark[at] && !grownTwo[at]) missA += 1;
    if (two.dark[at] && !grownOne[at]) missB += 1;
  }
  return { sizes: true, missA, missB, inkA: one.count, inkB: two.count };
}`;
type InkDiff = { sizes: boolean; missA: number; missB: number; inkA: number; inkB: number };
const inkDiff = (page: Page, a: Buffer, b: Buffer, radius = 2): Promise<InkDiff> =>
  page.evaluate(
    `(${INK_DIFF})(${JSON.stringify({ a: a.toString("base64"), b: b.toString("base64"), radius })})`,
  );
/** Pixels of one shot with nothing of the other's within the radius (screenshot pixels). */
const inkMisses = (diff: InkDiff) => (diff.sizes ? Math.max(diff.missA, diff.missB) : Infinity);

/**
 * Edits in the middle of what is typed (typing ABCD, then deleting C with the caret between C and
 * D, once left D where it was for a round trip before the page's echo moved it), in the composer,
 * a textarea, a text input and a plain editing host: deleting with Backspace and with Delete,
 * typing in the middle, replacing a selection, and a line break in the middle then joining the
 * lines again. While the page has none of an edit (its input held at the gateway) the viewer must
 * already show the text where the page will show it, at two moments; and nothing may move from
 * then on, at any moment until and after the page's answer is in. Compared as the screenshots'
 * text pixels (each within 2 px of the other's), the caret within 2 px.
 */
async function midEdit(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type, hold } = mirror;
  if (!proxyInput && !hybridInput) {
    console.log(`${label}: the midedit scenario checks the prediction (not the legacy path).`);
    return;
  }
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-ce").waitFor();
  // The caret blinks: it is measured, not compared as pixels.
  await page.addStyleTag({ content: ".proxy-caret{visibility:hidden!important}" });
  let selector = "";
  // Hybrid input: what the replay's own field shows, its native caret (an editing host's).
  const hybridLab = () =>
    page.evaluate((selector) => {
      const lab = (window as any).__mirrorInputLab;
      const frame = document.querySelector("#mirror-host iframe") as HTMLIFrameElement;
      const doc = frame.contentDocument!;
      const field = doc.querySelector(selector) as HTMLElement | null;
      let caret: { x: number; y: number; h: number } | null = null;
      const selection = doc.getSelection();
      if (field?.isContentEditable && selection !== null && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0).cloneRange();
        range.collapse(false);
        const rect = range.getClientRects()[0];
        if (rect) caret = { x: rect.left, y: rect.top, h: rect.height };
      }
      return {
        outstanding: lab.outstanding("composer") as number,
        pending: lab.outstanding("composer") as number,
        predicted: (lab.hybrid.local()?.text ?? null) as string | null,
        caret,
      };
    }, selector);
  const lab = () =>
    hybridInput
      ? hybridLab()
      : page.evaluate(() => {
          const lab = (window as any).__mirrorInputLab;
          const caret = document.querySelector(".proxy-caret") as HTMLElement | null;
          const rect =
            caret !== null && getComputedStyle(caret).display !== "none"
              ? caret.getBoundingClientRect()
              : null;
          return {
            outstanding: lab.outstanding("composer") as number,
            pending: lab.proxy.state().pending as number,
            predicted: (lab.proxy.predicted()?.text ?? null) as string | null,
            caret: rect === null ? null : { x: rect.left, y: rect.top, h: rect.height },
          };
        });
  /**
   * Until the prediction is gone, and the acks are in. A press that only moved the caret may
   * leave its ack waiting for the stream's next event: that wait is not run out.
   */
  const settle = async () => {
    await page.waitForTimeout(200);
    await page.waitForFunction(
      (hybrid) =>
        hybrid
          ? (window as any).__mirrorInputLab.outstanding("composer") === 0
          : (window as any).__mirrorInputLab.proxy.state().pending === 0,
      hybridInput,
      {
        timeout: 15_000,
      },
    );
    await page
      .waitForFunction(
        () => (window as any).__mirrorInputLab.outstanding("composer") === 0,
        undefined,
        {
          timeout: 3_000,
        },
      )
      .catch(() => undefined);
    await page.waitForTimeout(300);
  };
  const misses: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  for (selector of ["#composer", "#f-pad", "#f-search", "#f-ce"]) {
    const field = mirrored.locator(selector);
    await field.click();
    await settle();
    // The native caret blinks: it is measured, not compared as pixels.
    if (hybridInput)
      await field.evaluate((node) => {
        const style = node.ownerDocument.createElement("style");
        // Nor is the spell checker's underline, which the device draws when it gets to it.
        style.textContent =
          "*{caret-color:transparent!important}" +
          "::spelling-error,::grammar-error{text-decoration:none!important}";
        node.ownerDocument.head.append(style);
      });
    await type("ABCD", 30);
    await settle();
    const typed = await pageText(remote, selector);
    if (typed !== "ABCD") {
      misses.push(`${selector}: typing gave ${JSON.stringify(typed)}`);
      continue;
    }
    const press = async (key: string, times = 1) => {
      for (let index = 0; index < times; index++) await page.keyboard.press(key);
    };
    const multiline = selector !== "#f-search";
    /** Text with line breaks, as a paste (a soft keyboard's own insertion on a phone). */
    const putText = async (text: string) => {
      if (softKeyboard) return page.keyboard.insertText(text);
      await page.evaluate((text) => navigator.clipboard.writeText(text), text);
      await page.keyboard.press("ControlOrMeta+V");
    };
    const steps: Array<[string, () => Promise<void>, string]> = [
      ["Backspace deletes C", () => press("ArrowLeft").then(() => press("Backspace")), "ABD"],
      ["typed in the middle", () => type("xy", 30), "ABxyD"],
      ["Delete before x", () => press("ArrowLeft", 2).then(() => press("Delete")), "AByD"],
      ["a selection replaced", () => press("Shift+ArrowRight").then(() => type("QR", 30)), "ABQRD"],
      // Enter goes to the page as a key (what it does is the page's to say): lines come by text.
      ...(multiline
        ? ([
            ["lines put in the middle", () => putText("1\n2"), "ABQR1\n2D"],
            [
              "the lines joined again",
              () => press("ArrowLeft").then(() => press("Backspace")),
              "ABQR12D",
            ],
            ["typed where they joined", () => type("z", 30), "ABQR1z2D"],
          ] as Array<[string, () => Promise<void>, string]>)
        : []),
    ];
    for (const [step, act, expected] of steps) {
      const where = `${selector} ${step}`;
      const box = (await field.boundingBox())!;
      const clip = {
        x: Math.max(0, Math.floor(box.x) - 2),
        y: Math.max(0, Math.floor(box.y) - 2),
        width: Math.ceil(box.width) + 4,
        height: Math.ceil(box.height) + 4 + (multiline ? 30 : 0),
      };
      const before = await page.screenshot({ clip });
      hold(true);
      await act();
      await page.waitForTimeout(50);
      const early = await page.screenshot({ clip });
      await page.waitForTimeout(250);
      const late = await page.screenshot({ clip });
      const held = await lab();
      // Until the page's answer is in, and right after.
      hold(false);
      const landing: Buffer[] = [];
      const until = Date.now() + 3_000;
      while (Date.now() < until) {
        landing.push(await page.screenshot({ clip }));
        const now = await lab();
        if (now.pending === 0) break;
      }
      await settle();
      const final = await page.screenshot({ clip });
      if (process.env.SMOKE_SHOTS) {
        const base = `${process.env.SMOKE_SHOTS}/${label}-${where.replace(/[^a-z0-9]+/gi, "_")}`;
        await writeFile(`${base}-early.png`, early);
        await writeFile(`${base}-final.png`, final);
      }
      const answered = await lab();
      const text = await pageText(remote, selector);
      const record: Record<string, unknown> = { label, where, text };
      if (text !== expected) misses.push(`${where}: the page holds ${JSON.stringify(text)}`);
      if (held.predicted !== expected)
        misses.push(`${where}: the viewer predicted ${JSON.stringify(held.predicted)}`);
      const moved = await inkDiff(page, before, final);
      record.changed = inkMisses(moved);
      if (inkMisses(moved) < 8) misses.push(`${where}: the edit changed nothing on screen`);
      for (const [moment, shots] of [
        ["50 ms after the edit", [early]],
        ["300 ms after the edit", [late]],
        [`while the answer lands (${landing.length} looks)`, landing],
      ] as const) {
        let off = 0;
        for (const shot of shots) off = Math.max(off, inkMisses(await inkDiff(page, shot, final)));
        record[moment] = off;
        if (off > 4)
          misses.push(
            `${where}: ${moment} the viewer showed something else than the page then did (${off} pixels off)`,
          );
      }
      if (held.caret !== null && answered.caret !== null) {
        const off = Math.max(
          Math.abs(held.caret.x - answered.caret.x),
          Math.abs(held.caret.y - answered.caret.y),
        );
        record.caret = Math.round(off * 10) / 10;
        if (off > 2)
          misses.push(`${where}: the caret moved ${off.toFixed(1)} px when the page answered`);
      } else if (
        held.caret === null &&
        !(hybridInput && selector !== "#composer" && selector !== "#f-ce")
      )
        misses.push(`${where}: no caret shown before the answer`);
      results.push(record);
      console.log(`midedit ${JSON.stringify(record)}`);
    }
  }
  assert.deepEqual(
    misses,
    [],
    `${label} midedit: edits in the middle are not shown as the page shows them`,
  );
  console.log(`${label}: edits in the middle show at once where the page then shows them.`);
}
/** Runs whose page is a Mac persona's. */
const MAC_REMOTE = new Set<(mirror: Mirror) => Promise<void>>([selectAllMac]);
/** Runs that only type, send and wait: with hybrid input, the mirror is never rebuilt in them. */
const TYPING_RUNS = new Set<(mirror: Mirror) => Promise<void>>([
  rounds,
  sends,
  afterEnter,
  remount,
  slashMenu,
]);

/** The P1 gate on SMOKE_DEVICE (desktop unless set): measured, judged by p1-gate.sh. */
async function gate(mirror: Mirror): Promise<void> {
  const result = await proxyGate({
    ...mirror,
    device: device || "desktop",
    proxy: proxyInput,
    failures,
  });
  let ackChecks = "ok";
  try {
    await checkAcks(mirror.label, "gate", mirror.page, mirror.acks);
  } catch (error) {
    ackChecks = error instanceof Error ? error.message : String(error);
  }
  const record = {
    link: describeLink(link),
    rttMs: link.rttMs,
    lossRate: link.lossRate,
    ackChecks,
    ackSummary: measured.at(-1) ?? null,
    ...result,
  };
  console.log(`GATE ${JSON.stringify(record)}`);
  if (process.env.SMOKE_GATE_OUT)
    await writeFile(process.env.SMOKE_GATE_OUT, JSON.stringify(record));
}

/**
 * Where the viewer shows the composer, against the part of the window the person sees (the
 * visual viewport), and the state of the mirror. A string, so that the bundler's helpers stay out.
 */
const KEYBOARD_VIEW = String.raw`() => {
  const visual = window.visualViewport;
  const frame = document.querySelector("#mirror-host iframe");
  const rect = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
  const box = frame.contentDocument.querySelector("#composer").getBoundingClientRect();
  const host = document.querySelector("#mirror-host");
  const active = document.activeElement;
  return {
    top: visual.offsetTop,
    bottom: visual.offsetTop + visual.height,
    field: { top: rect.top + box.top * scale, bottom: rect.top + box.bottom * scale },
    shift: host.dataset.keyboardShift ?? null,
    proxyFocused: active !== null && active.getAttribute("data-proxy-input") === "true",
    inert: host.inert,
    ready: host.getAttribute("data-input-ready"),
  };
}`;
type KeyboardView = {
  top: number;
  bottom: number;
  field: { top: number; bottom: number };
  shift: string | null;
  proxyFocused: boolean;
  inert: boolean;
  ready: string | null;
};

/**
 * A soft keyboard over the composer at the bottom of the page, as claude.ai's is: typing goes on,
 * and the caret and the composer must be above the keyboard, the focus must stay where it is, the
 * mirror must never go inert and no new viewport may be sent while typing. Two keyboards: one
 * that shrinks only the visual viewport (iOS, Android Chrome; emulated by stubbing
 * window.visualViewport, which is what the viewer reads), and one that shrinks the window (Android
 * WebViews; emulated by resizing the viewport). Neither proves what a real iOS keyboard does to
 * a fixed, focused field: that needs a device.
 */
async function keyboard(mirror: Mirror): Promise<void> {
  const { label, page, remote, type, counters } = mirror;
  const settle = () => settled(page, 15_000, { strict: true });
  const view = (): Promise<KeyboardView> => page.evaluate(`(${KEYBOARD_VIEW})()`);
  // Any moment the mirror goes inert or not ready while the keyboard is up.
  await page.evaluate(String.raw`(() => {
    const host = document.querySelector("#mirror-host");
    const seen = (window.__keyboardSeen = { inert: 0, notReady: 0 });
    new MutationObserver(() => {
      if (host.inert) seen.inert += 1;
      if (host.getAttribute("data-input-ready") !== "true") seen.notReady += 1;
    }).observe(host, { attributes: true, attributeFilter: ["inert", "data-input-ready"] });
  })()`);
  const expectAbove = async (step: string, text: string) => {
    const shown = await view();
    const caret = await viewerCaret(page, [text.length]);
    const where = JSON.stringify({ shown, caret: caret.caret });
    assert.ok(caret.caret !== null, `${label} keyboard ${step}: no caret shown (${where})`);
    assert.ok(
      caret.caret!.y >= shown.top && caret.caret!.y <= shown.bottom,
      `${label} keyboard ${step}: the caret is behind the keyboard (${where})`,
    );
    assert.ok(
      shown.field.bottom <= shown.bottom + 1 && shown.field.top >= shown.top,
      `${label} keyboard ${step}: the composer is not above the keyboard (${where})`,
    );
    if (proxyInput)
      assert.ok(shown.proxyFocused, `${label} keyboard ${step}: the proxy lost focus (${where})`);
    assert.equal(shown.inert, false, `${label} keyboard ${step}: the mirror is inert (${where})`);
    return shown;
  };
  const expectTyped = async (step: string, text: string) => {
    const field = await pageField(remote);
    textCheck.equal(field.text, text, `${label} keyboard ${step}: the page's text`);
  };

  await settle();
  const before = await view();
  const size = page.viewportSize()!;
  let text = "";
  const views = counters.views;

  // Any viewport sent, or a moment inert or not ready, since the keyboard opened.
  const expectUndisturbed = async (step: string) => {
    const seen = await page.evaluate(() => (window as any).__keyboardSeen);
    const where = JSON.stringify({ views: counters.views - views, seen });
    assert.equal(
      counters.views - views,
      0,
      `${label} keyboard ${step}: a viewport was sent (${where})`,
    );
    assert.deepEqual(
      seen,
      { inert: 0, notReady: 0 },
      `${label} keyboard ${step}: the mirror went inert or not ready (${where})`,
    );
  };
  // SMOKE_KEYBOARD=visual or window runs one of the two.
  const keyboards = (process.env.SMOKE_KEYBOARD ?? "visual,window").split(",");

  if (keyboards.includes("visual")) {
    // iOS and Android Chrome: the keyboard covers the bottom of the window.
    await page.evaluate(String.raw`((height) => {
      const visual = window.visualViewport;
      Object.defineProperty(visual, "height", { configurable: true, get: () => height });
      Object.defineProperty(visual, "offsetTop", { configurable: true, get: () => 0 });
      visual.dispatchEvent(new Event("resize"));
    })(${Math.round(size.height * 0.55)})`);
    await page.waitForTimeout(400);
    await expectAbove("open (visual viewport)", text);
    for (const part of ["typed above ", "the keyboard"]) {
      await type(part);
      text += part;
      await page.waitForTimeout(200);
      await expectAbove(`typing "${text}" (visual viewport)`, text);
    }
    await settle();
    await expectTyped("visual viewport", text);
    await expectUndisturbed("visual viewport");
    await page.evaluate(String.raw`(() => {
      delete window.visualViewport.height;
      delete window.visualViewport.offsetTop;
      window.visualViewport.dispatchEvent(new Event("resize"));
    })()`);
    await page.waitForTimeout(400);
    const closed = await view();
    const where = JSON.stringify({ before, closed });
    assert.equal(closed.shift, null, `${label} keyboard: the page did not move back (${where})`);
    assert.ok(
      Math.abs(closed.field.bottom - before.field.bottom) <= 2,
      `${label} keyboard: the composer is not back where it was (${where})`,
    );
  }

  if (keyboards.includes("window")) {
    // Android WebViews: the window itself shrinks.
    await page.setViewportSize({ width: size.width, height: Math.round(size.height * 0.55) });
    await page.waitForTimeout(600);
    await expectUndisturbed("open (window)");
    await expectAbove("open (window)", text);
    for (const part of [" and in", " a WebView"]) {
      await type(part);
      text += part;
      await page.waitForTimeout(200);
      await expectAbove(`typing "${text}" (window)`, text);
    }
    // Past the deferred viewport's own look again.
    await page.waitForTimeout(1_500);
    await expectAbove("held open (window)", text);
    await settle();
    await expectTyped("window", text);
    await expectUndisturbed("window");
    await page.setViewportSize(size);
    await page.waitForTimeout(1_500);
    const after = await view();
    assert.equal(after.shift, null, `${label} keyboard: the page did not move back (window)`);
    await expectUndisturbed("closed (window)");
  }
  console.log(`keyboard ${JSON.stringify({ label, keyboards, views: counters.views - views })}`);
  console.log(`${label}: the composer stays above a soft keyboard while typing.`);
}

/**
 * Dictation: after typing in the composer, the person presses the page's mic button and the page
 * types what it hears by itself. Nothing but that press may reach the page while it listens: no
 * focus, key, text or selection change in its composer, which would end the page's recognition
 * (claude.ai's does). As it starts listening the page leaves focus on the button, puts it back
 * into its composer, focuses the composer with each piece it types, makes the composer read-only
 * or mounts it anew; meanwhile the person presses another of its controls and the replay is
 * rebuilt. The viewer may follow the page's focus, but only here: a press elsewhere once wrote
 * the replay's copy of the composer back to the page (legacy input), which focused and edited it.
 * SMOKE_VOICE_MODES=plain,refocus,focus,readonly,remount picks the rounds.
 */
async function voice(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type, sentInput } = mirror;
  const composerText = () =>
    remote.evaluate(() => {
      const view = (window as any).composerView;
      return view.state.doc.textBetween(0, view.state.doc.content.size, "\n") as string;
    });
  const press = async (button = "#mic") => {
    if (softKeyboard) await mirrored.locator(button).tap();
    else await mirrored.locator(button).click();
  };
  /** Until no input has reached the gateway for a while: what is on its way has arrived. */
  const quiet = async () => {
    for (let waited = 0, seen = -1; waited < 10_000; waited += 300) {
      if (sentInput.length === seen) return;
      seen = sentInput.length;
      await page.waitForTimeout(300);
    }
  };
  /** Until the replay's composer shows the page's text, and can be edited when the page's can. */
  const caughtUp = async () => {
    const shown = (composer: HTMLElement) =>
      JSON.stringify([composer.textContent, composer.isContentEditable]);
    for (let waited = 0; waited < 10_000; waited += 100) {
      const there = await remote.locator("#composer").evaluate(shown);
      if ((await mirrored.locator("#composer").evaluate(shown)) === there) return;
      await page.waitForTimeout(100);
    }
  };
  /** Until the viewer's input is all acknowledged (nothing to wait for without acks). */
  const acknowledged = () =>
    page
      .waitForFunction(
        () => (window as any).__mirrorInputLab?.outstanding("composer") === 0,
        null,
        {
          timeout: 10_000,
        },
      )
      .catch(() => undefined);
  const modes = (process.env.SMOKE_VOICE_MODES ?? "plain,refocus,focus,readonly,remount").split(
    ",",
  );
  let typed = "";
  for (const mode of modes) {
    const name = `${mode} dictation`;
    // The run has put the caret in the composer already; each later round puts it back there,
    // once the replay shows the composer as the page has it, as the person sees it before typing
    // on: over a slow link the last words dictated can come later, and so can the end of the
    // "readonly" round. A press on a composer the replay still shows read-only puts the page's
    // caret there but not this one, which follows the typing in at the end; and the legacy path's
    // caret goes where the page's changes put it (see leftOut.caret), not where the keys left it.
    if (typed !== "") {
      await caughtUp();
      await mirrored.locator("#composer").click();
    }
    await page.waitForTimeout(typed === "" ? 1_500 : 300);
    const words = typed === "" ? "draft before dictation" : ` more ${mode}`;
    await type(words, 20);
    typed += words;
    await remote
      .waitForFunction(
        (text) => {
          const view = (window as any).composerView;
          return view.state.doc.textBetween(0, view.state.doc.content.size, "\n").includes(text);
        },
        words.trim(),
        { timeout: 10_000 },
      )
      .catch(() => undefined);
    await acknowledged();
    await quiet();
    const before = await composerText();
    assert.ok(before.includes(words.trim()), `${label} ${name}: typing did not arrive`);
    await remote.evaluate((on) => ((window as any).voice.mode = on), mode);
    const log = await remote.evaluate(() => (window as any).inputLog.length as number);
    const from = sentInput.length;
    await press();
    // What the press sent, up to its release: everything after it, until the page stops listening,
    // is the viewer's own.
    let pressed = -1;
    for (let waited = 0; pressed < 0 && waited < 10_000; waited += 50) {
      const up = sentInput.findIndex(
        (message, index) => index >= from && message.t === "ptr" && message.kind === "up",
      );
      if (up >= 0) pressed = up + 1;
      else await page.waitForTimeout(50);
    }
    assert.ok(pressed > 0, `${label} ${name}: the press on the mic button never arrived`);
    // The page types what it hears; the viewer gets each change and must leave the page alone,
    // through a press on the page's own controls and a rebuild of the replay.
    await page.waitForTimeout(800);
    await press("#mute");
    // The press is acknowledged before the rebuild, whose snapshot would leave its fence unanswered.
    await page.waitForTimeout(500);
    await acknowledged();
    mirror.resnapshot();
    await page.waitForTimeout(1_400);
    const state = await remote.evaluate(() => ({ ...(window as any).voice }));
    // The press on the mute button is the person's; nothing else may go out.
    const sent = sentInput
      .slice(pressed)
      .filter((message) => message.t !== "ptr")
      .map((message) => JSON.stringify(message));
    const after = await remote.evaluate(
      (from) =>
        ((window as any).inputLog as Array<{ type: string; key?: string; target: string }>)
          .slice(from)
          .map((entry) => `${entry.type}:${entry.key ?? ""}@${entry.target}`),
      log,
    );
    // Stop listening, as the person would, before the next round or run.
    await press();
    await page.waitForTimeout(500);
    console.log(`voice ${JSON.stringify({ label, name, state, inputs: after, sent })}`);
    assert.equal(state.stoppedBy, null, `${label} ${name}: the page's dictation was ended`);
    assert.ok(state.words >= 8, `${label} ${name}: the page heard ${state.words} words`);
    assert.deepEqual(after, [], `${label} ${name}: keys or text reached the page while listening`);
    assert.deepEqual(sent, [], `${label} ${name}: the viewer sent input while the page listened`);
    const text = await composerText();
    assert.ok(text.startsWith(before), `${label} ${name}: the composer lost what was typed`);
    assert.ok(text.includes(" heard7"), `${label} ${name}: dictated text is missing`);
  }
  console.log(`${label}: dictation runs to its end, the page's input left alone.`);
}

/**
 * Where offset `offset` of a replay field's text is, in viewer coordinates (the middle of its
 * line): an editing host's by a Range, a text input's or textarea's by a copy of the field laid
 * out the same. A string, so that the bundler's helpers stay out of it.
 */
const FIELD_POINT = String.raw`({ selector, offset }) => {
  const frame = document.querySelector("#mirror-host iframe");
  const doc = frame.contentDocument;
  const field = doc.querySelector(selector);
  const frameRect = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 ? frameRect.width / frame.offsetWidth : 1;
  const map = (x, y) => ({
    x: frameRect.left + (frame.clientLeft + x) * scale,
    y: frameRect.top + (frame.clientTop + y) * scale,
  });
  if (field.isContentEditable) {
    const walker = doc.createTreeWalker(field, NodeFilter.SHOW_TEXT);
    let left = offset;
    let last = null;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      last = node;
      if (left <= node.data.length) {
        const range = doc.createRange();
        range.setStart(node, left);
        range.collapse(true);
        let rect = range.getClientRects()[0];
        if (!rect || rect.height === 0) {
          range.setStart(node, Math.max(0, left - 1));
          range.setEnd(node, left);
          const before = range.getClientRects()[0];
          rect = new DOMRect(before.right, before.top, 0, before.height);
        }
        return { ...map(rect.left, rect.top + rect.height / 2), height: rect.height * scale };
      }
      left -= node.data.length;
    }
    throw new Error("offset past the text of " + selector);
  }
  const style = getComputedStyle(field);
  const copy = doc.createElement("div");
  for (const name of style) copy.style.setProperty(name, style.getPropertyValue(name));
  const rect = field.getBoundingClientRect();
  Object.assign(copy.style, {
    position: "fixed",
    left: rect.left + "px",
    top: rect.top + "px",
    margin: "0",
    overflow: "hidden",
    visibility: "hidden",
    whiteSpace: field.tagName === "TEXTAREA" ? "pre-wrap" : "pre",
    overflowWrap: field.tagName === "TEXTAREA" ? "break-word" : "normal",
  });
  const mark = doc.createElement("span");
  mark.textContent = "​";
  copy.append(field.value.slice(0, offset), mark, field.value.slice(offset));
  doc.body.append(copy);
  const at = mark.getBoundingClientRect();
  copy.remove();
  const x = at.left - field.scrollLeft;
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
  // A single line input centres its line: its middle is the field's.
  const y =
    field.tagName === "TEXTAREA"
      ? at.top - field.scrollTop + at.height / 2
      : rect.top + rect.height / 2;
  return { ...map(x, y), height: lineHeight * scale };
}`;

/** The touch selection's handles and bar as shown in the viewer (phone-select). */
const SELECT_UI = String.raw`() => {
  const shown = (element) => element !== null && getComputedStyle(element).display !== "none";
  const box = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
  };
  const start = document.querySelector('[data-select-handle="start"]');
  const end = document.querySelector('[data-select-handle="end"]');
  const bar = document.querySelector("[data-select-bar]");
  const buttons = bar === null ? [] : [...bar.querySelectorAll("[data-select-action]")]
    .filter((button) => shown(button))
    .map((button) => ({
      action: button.getAttribute("data-select-action"),
      label: button.textContent,
      box: box(button),
    }));
  const visual = window.visualViewport;
  const top = visual ? visual.offsetTop : 0;
  return {
    start: shown(start) ? box(start) : null,
    end: shown(end) ? box(end) : null,
    stem: shown(start) ? start.firstElementChild.offsetHeight : shown(end) ? end.firstElementChild.offsetHeight : 0,
    bar: shown(bar) ? box(bar) : null,
    buttons,
    visible: { top, bottom: top + (visual ? visual.height : innerHeight), width: innerWidth },
  };
}`;

/**
 * Selecting text with a finger on a phone, under single-writer input: a long press selects the
 * word under it on the page, the handles drawn at its ends move either end, and the bar's 复制,
 * 剪切, 粘贴 and 全选 copy, delete, type over and select all of the page's field, in the composer,
 * a textarea and an input. A double tap selects a word too, and a tap collapses the selection.
 * Each step must reach the page as exactly the trusted input it needs (a mouse double click, arrow
 * presses, a Backspace, text) and nothing else; the clipboard must hold the page's text, all of it
 * even past the proxy's window.
 */
async function phoneSelect(mirror: Mirror): Promise<void> {
  const { label, page, remote, mirrored, cdp, sentInput } = mirror;
  if (!proxyInput && !hybridInput) {
    console.log(`${label}: the phone-select scenario is not the legacy path's.`);
    return;
  }
  // Text selected in the page outside a field (a reply), by long press, before the fields go.
  const earlier = await mirrored.locator(".earlier").first().boundingBox();
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });
  const longPress = async (point: Point) => {
    await touch("touchStart", point.x, point.y);
    await page.waitForTimeout(750);
    await touch("touchEnd");
  };
  const tap = async (point: Point) => {
    await touch("touchStart", point.x, point.y);
    await page.waitForTimeout(40);
    await touch("touchEnd");
  };
  if (earlier !== null && proxyInput) {
    const before = sentInput.length;
    await longPress({ x: earlier.x + 40, y: earlier.y + earlier.height / 2 });
    await page.waitForTimeout(500);
    const replaySelected = await page.evaluate(
      () =>
        (document.querySelector("#mirror-host iframe") as HTMLIFrameElement).contentDocument
          ?.getSelection()
          ?.toString() ?? "",
    );
    console.log(
      `${label} phone-select: a long press on a reply selects ${JSON.stringify(replaySelected)} in the replay; sent ${JSON.stringify(sentInput.slice(before).map((m) => m.t + ":" + ("kind" in m ? m.kind : "")))}`,
    );
    const shown = (await page.evaluate(`(${SELECT_UI})()`)) as { start: unknown; bar: unknown };
    assert.ok(
      shown.start === null && shown.bar === null,
      `${label} phone-select: field selection UI shown for a reply`,
    );
  }
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-search").waitFor();
  await page.waitForTimeout(400);

  let unsettled = 0;
  const settle = async () => {
    if (!(await settled(page, 5_000))) unsettled += 1;
  };
  const pointOf = (selector: string, offset: number): Promise<Point & { height: number }> =>
    page.evaluate(`(${FIELD_POINT})(${JSON.stringify({ selector, offset })})`);
  /** The page's text and selection in a field, and whether it has focus. */
  const pageSelection = (selector: string) =>
    remote.evaluate((selector) => {
      if (selector === "#composer") {
        const view = (window as any).composerView;
        const { from, to } = view.state.selection;
        const doc = view.state.doc;
        return {
          text: doc.textBetween(0, doc.content.size, "\n") as string,
          sel: [doc.textBetween(0, from, "\n").length, doc.textBetween(0, to, "\n").length],
          focused: view.hasFocus() as boolean,
        };
      }
      const field = document.querySelector(selector) as HTMLInputElement;
      return {
        text: field.value,
        sel: [field.selectionStart ?? -1, field.selectionEnd ?? -1],
        focused: document.activeElement === field,
      };
    }, selector);
  const setText = (selector: string, text: string) =>
    remote.evaluate(
      ({ selector, text }) => {
        if (selector === "#composer") {
          const view = (window as any).composerView;
          view.dispatch(view.state.tr.insertText(text, 0, view.state.doc.content.size));
        } else (document.querySelector(selector) as HTMLInputElement).value = text;
      },
      { selector, text },
    );
  if (hybridInput) {
    // Hybrid input: the replay's own field selects natively (a long press here, the device's own
    // handles and menu on a real phone); the page's selection must follow before anything else.
    const misses: string[] = [];
    for (const selector of ["#composer", "#f-pad", "#f-search"]) {
      await mirrored.locator(selector).tap();
      await settle();
      await setText(selector, "");
      await settle();
      await mirror.type("hello world again", 20);
      await settle();
      const word = await pointOf(selector, 8);
      await longPress(word);
      await page.waitForTimeout(400);
      // Headless Chromium's touch emulation does not select a word on a long press, as a phone's
      // browser does: the selection the browser would make is made here, right after the press.
      await mirrored.locator(selector).evaluate((field) => {
        const doc = field.ownerDocument;
        if (!(field as HTMLElement).isContentEditable) {
          const control = field as HTMLInputElement;
          if (control.selectionStart === control.selectionEnd) control.setSelectionRange(6, 11);
          return;
        }
        const selection = doc.getSelection()!;
        if (!selection.isCollapsed) return;
        const walker = doc.createTreeWalker(field, NodeFilter.SHOW_TEXT);
        const text = walker.nextNode() as Text;
        selection.setBaseAndExtent(text, 6, text, 11);
      });
      await page.waitForTimeout(400);
      const local = (await page.evaluate(() =>
        (window as any).__mirrorInputLab.hybrid.local(),
      )) as { text: string; anchor: number; head: number } | null;
      await settle();
      const shown = await pageSelection(selector);
      const sel =
        local === null
          ? null
          : [Math.min(local.anchor, local.head), Math.max(local.anchor, local.head)];
      console.log(
        `${label} phone-select ${selector}: here ${JSON.stringify(local)}, page ${JSON.stringify(shown)}`,
      );
      if (sel === null || sel[0] === sel[1]) {
        // Headless emulation may not select on a long press: a double tap then.
        misses.push(`${selector}: a long press selected nothing here`);
        continue;
      }
      if (JSON.stringify(shown.sel) !== JSON.stringify(sel))
        misses.push(
          `${selector}: the page selected ${JSON.stringify(shown.sel)}, here ${JSON.stringify(sel)}`,
        );
      await mirror.type("X", 20);
      await settle();
      const after = await pageSelection(selector);
      const expected = local!.text.slice(0, sel[0]) + "X" + local!.text.slice(sel[1]);
      if (after.text !== expected)
        misses.push(`${selector}: typing over the selection gave ${JSON.stringify(after.text)}`);
    }
    assert.deepEqual(misses, [], `${label} phone-select (hybrid)`);
    console.log(`${label}: a long press selects natively, and the page's selection follows.`);
    return;
  }
  type Box = { x: number; y: number; w: number; h: number };
  type Ui = {
    start: Box | null;
    end: Box | null;
    stem: number;
    bar: Box | null;
    buttons: Array<{ action: string; label: string; box: Box }>;
    visible: { top: number; bottom: number; width: number };
  };
  const ui = (): Promise<Ui> => page.evaluate(`(${SELECT_UI})()`);
  const sentSince = (from: number) =>
    sentInput
      .slice(from)
      .map((message) =>
        message.t === "ptr"
          ? `ptr:${message.pointerType ?? "mouse"}:${message.kind}${message.clicks ? `:${message.clicks}` : ""}${message.mods ? `:m${message.mods}` : ""}`
          : message.t === "key"
            ? `key:${message.kind}:${message.key}${message.mods ? `:m${message.mods}` : ""}`
            : message.t === "text"
              ? `text:${message.insert}`
              : message.t,
      );
  const misses: string[] = [];
  const expect = (ok: boolean, what: string) => {
    if (!ok) misses.push(what);
  };
  const tapAction = async (step: string, action: string): Promise<boolean> => {
    const shown = await ui();
    const button = shown.buttons.find((entry) => entry.action === action);
    if (button === undefined) {
      misses.push(`${step}: no ${action} on the bar (${JSON.stringify(shown)})`);
      return false;
    }
    await page.touchscreen.tap(button.box.x + button.box.w / 2, button.box.y + button.box.h / 2);
    return true;
  };
  /** Drags a handle so that its end lands at offset `to`. */
  const dragHandle = async (selector: string, which: "start" | "end", to: number) => {
    const shown = await ui();
    const handle = which === "start" ? shown.start : shown.end;
    if (handle === null) return false;
    // The knob, below the line; the line's middle is where the handle's end is.
    const grip = { x: handle.x + handle.w / 2, y: handle.y + shown.stem + 6 };
    const line = { x: handle.x + handle.w / 2, y: handle.y + shown.stem / 2 };
    const target = await pointOf(selector, to);
    const finger = { x: target.x + grip.x - line.x, y: target.y + grip.y - line.y };
    await touch("touchStart", grip.x, grip.y);
    for (let step = 1; step <= 6; step++)
      await touch(
        "touchMove",
        grip.x + ((finger.x - grip.x) * step) / 6,
        grip.y + ((finger.y - grip.y) * step) / 6,
      );
    await page.waitForTimeout(100);
    await touch("touchEnd");
    return true;
  };
  const wordAt = (text: string, word: string) => {
    const start = text.indexOf(word);
    if (start < 0) throw new Error(`${word} is not in ${text}`);
    return { start, end: start + word.length, middle: start + Math.floor(word.length / 2) };
  };
  const barCheck = (step: string, shown: Ui, labels: string[]) => {
    expect(
      JSON.stringify(shown.buttons.map((button) => button.label)) === JSON.stringify(labels),
      `${step}: the bar shows ${JSON.stringify(shown.buttons.map((b) => b.label))}`,
    );
    if (shown.bar !== null)
      expect(
        shown.bar.y >= shown.visible.top &&
          shown.bar.y + shown.bar.h <= shown.visible.bottom &&
          shown.bar.x >= 0 &&
          shown.bar.x + shown.bar.w <= shown.visible.width,
        `${step}: the bar is off screen (${JSON.stringify(shown)})`,
      );
  };
  const long =
    "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango";
  const cases: Array<{ selector: string; text: string; words: string[]; keyboard?: true }> = [
    {
      selector: "#composer",
      text: long,
      // The composer at the bottom of the page, under a soft keyboard (the visual viewport
      // shrinks, as on iOS and Android Chrome): the bar must stay above it.
      keyboard: true,
      words: ["bravo", "charlie", "echo", "golf", "delta", "hotel", "india", "kilo"],
    },
    {
      selector: "#plain",
      text: long,
      words: ["bravo", "charlie", "echo", "golf", "delta", "hotel", "india", "kilo"],
    },
    {
      selector: "#f-search",
      text: "alpha bravo charlie delta echo golf",
      words: ["bravo", "charlie", "echo", "golf", "delta", "alpha", "echo", "bravo"],
    },
  ];
  const keyboardOpen = (height: number | null) =>
    page.evaluate(
      String.raw`((height) => {
        const visual = window.visualViewport;
        if (height === null) {
          delete visual.height;
          delete visual.offsetTop;
        } else {
          Object.defineProperty(visual, "height", { configurable: true, get: () => height });
          Object.defineProperty(visual, "offsetTop", { configurable: true, get: () => 0 });
        }
        visual.dispatchEvent(new Event("resize"));
      })(${JSON.stringify(height)})`,
    );
  for (const { selector, text, words, keyboard } of cases) {
    const [first, word, last, other, cutWord, pasteWord, doubleWord, tapWord] = words as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const step = (name: string) => `${selector} ${name}`;
    /** What each step found on the page and the clipboard, for the log. */
    const seen: Record<string, unknown> = {};
    await setText(selector, text);
    await settle();
    if (keyboard) {
      await keyboardOpen(Math.round(page.viewportSize()!.height * 0.55));
      await page.waitForTimeout(400);
    }

    // A long press selects the word under the finger, on the page.
    let from = sentInput.length;
    const target = wordAt(text, word);
    await longPress(await pointOf(selector, target.middle));
    await settle();
    let state = await pageSelection(selector);
    seen.longPress = { sel: state.sel, sent: sentSince(from) };
    expect(state.focused, `${step("long press")}: the page's field is not focused`);
    expect(
      JSON.stringify(state.sel) === JSON.stringify([target.start, target.end]),
      `${step("long press")}: the page selected ${JSON.stringify(state.sel)} (${JSON.stringify(state.text.slice(state.sel[0], state.sel[1]))}), not ${word}`,
    );
    let sent = sentSince(from);
    expect(
      sent.length > 0 && sent.every((entry) => entry.startsWith("ptr:mouse:")),
      `${step("long press")}: sent ${JSON.stringify(sent)}`,
    );
    let shown = await ui();
    seen.bar = shown.bar;
    expect(
      shown.start !== null && shown.end !== null,
      `${step("long press")}: no handles (${JSON.stringify(shown)})`,
    );
    barCheck(step("long press"), shown, ["剪切", "复制", "粘贴", "全选"]);

    // The end handle to the end of a later word, then the start handle to an earlier one.
    const end = wordAt(text, last).end;
    from = sentInput.length;
    expect(await dragHandle(selector, "end", end), `${step("end handle")}: no end handle`);
    await settle();
    state = await pageSelection(selector);
    seen.endHandle = { sel: state.sel, presses: sentSince(from).length / 2 };
    expect(
      JSON.stringify(state.sel) === JSON.stringify([target.start, end]),
      `${step("end handle")}: the page selected ${JSON.stringify(state.sel)}, not ${JSON.stringify([target.start, end])}`,
    );
    sent = sentSince(from);
    expect(
      sent.length > 0 && sent.every((entry) => /^key:(down|up):Arrow(Left|Right)/.test(entry)),
      `${step("end handle")}: sent ${JSON.stringify(sent)}`,
    );
    const start = wordAt(text, first).start;
    from = sentInput.length;
    expect(await dragHandle(selector, "start", start), `${step("start handle")}: no start handle`);
    await settle();
    state = await pageSelection(selector);
    seen.startHandle = { sel: state.sel, presses: sentSince(from).length / 2 };
    expect(
      JSON.stringify(state.sel) === JSON.stringify([start, end]),
      `${step("start handle")}: the page selected ${JSON.stringify(state.sel)}, not ${JSON.stringify([start, end])}`,
    );
    sent = sentSince(from);
    expect(
      sent.every((entry) => /^key:(down|up):Arrow(Left|Right)/.test(entry)),
      `${step("start handle")}: sent ${JSON.stringify(sent)}`,
    );

    // 复制: the clipboard holds the page's text; nothing reaches the page.
    await page.evaluate(() => navigator.clipboard.writeText("before"));
    from = sentInput.length;
    if (await tapAction(step("copy"), "copy")) {
      await settle();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      seen.copy = copied;
      expect(
        copied === text.slice(start, end),
        `${step("copy")}: copied ${JSON.stringify(copied)}`,
      );
      expect(
        sentSince(from).length === 0,
        `${step("copy")}: sent ${JSON.stringify(sentSince(from))}`,
      );
      expect(
        (await pageSelection(selector)).text === text,
        `${step("copy")}: the page's text changed`,
      );
    }

    // 全选, then 复制: all of the field, past the proxy's window.
    await longPress(await pointOf(selector, wordAt(text, other).middle));
    await settle();
    from = sentInput.length;
    if (await tapAction(step("select all"), "selectAll")) {
      await settle();
      state = await pageSelection(selector);
      expect(
        JSON.stringify(state.sel) === JSON.stringify([0, text.length]),
        `${step("select all")}: the page selected ${JSON.stringify(state.sel)}`,
      );
      sent = sentSince(from);
      expect(
        JSON.stringify(sent) === JSON.stringify(["key:down:a:m2", "key:up:a:m2"]),
        `${step("select all")}: sent ${JSON.stringify(sent)}`,
      );
      shown = await ui();
      barCheck(step("select all"), shown, ["剪切", "复制", "粘贴"]);
      if (await tapAction(step("copy all"), "copy")) {
        await settle();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        seen.copyAll = copied.length;
        expect(copied === text, `${step("copy all")}: copied ${JSON.stringify(copied)}`);
      }
    }

    // 剪切: copied, then deleted on the page as a Backspace over it.
    const cut = wordAt(text, cutWord);
    await longPress(await pointOf(selector, cut.middle));
    await settle();
    from = sentInput.length;
    if (await tapAction(step("cut"), "cut")) {
      await settle();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied === cutWord, `${step("cut")}: copied ${JSON.stringify(copied)}`);
      state = await pageSelection(selector);
      seen.cut = { copied, text: state.text };
      const expected = text.slice(0, cut.start) + text.slice(cut.end);
      expect(
        state.text === expected,
        `${step("cut")}: the page holds ${JSON.stringify(state.text)}`,
      );
      sent = sentSince(from);
      expect(
        JSON.stringify(sent) === JSON.stringify(["key:down:Backspace", "key:up:Backspace"]),
        `${step("cut")}: sent ${JSON.stringify(sent)}`,
      );
    }

    // 粘贴: the clipboard typed over the selection.
    let current = (await pageSelection(selector)).text;
    await page.evaluate(() => navigator.clipboard.writeText("PASTED"));
    const paste = wordAt(current, pasteWord);
    await longPress(await pointOf(selector, paste.middle));
    await settle();
    from = sentInput.length;
    if (await tapAction(step("paste"), "paste")) {
      await settle();
      state = await pageSelection(selector);
      seen.paste = state.text;
      const expected = current.slice(0, paste.start) + "PASTED" + current.slice(paste.end);
      expect(
        state.text === expected,
        `${step("paste")}: the page holds ${JSON.stringify(state.text)}`,
      );
      sent = sentSince(from);
      expect(
        JSON.stringify(sent) === JSON.stringify(["text:PASTED"]),
        `${step("paste")}: sent ${JSON.stringify(sent)}`,
      );
    }

    // A double tap selects a word; a tap elsewhere collapses it.
    current = (await pageSelection(selector)).text;
    const double = wordAt(current, doubleWord);
    const doublePoint = await pointOf(selector, double.middle);
    await tap(doublePoint);
    await page.waitForTimeout(80);
    await tap(doublePoint);
    await settle();
    state = await pageSelection(selector);
    seen.doubleTap = state.sel;
    expect(
      JSON.stringify(state.sel) === JSON.stringify([double.start, double.end]),
      `${step("double tap")}: the page selected ${JSON.stringify(state.sel)}`,
    );
    const tapAt = wordAt(current, tapWord).start;
    from = sentInput.length;
    await tap(await pointOf(selector, tapAt));
    await settle();
    state = await pageSelection(selector);
    expect(
      state.sel[0] === state.sel[1] && Math.abs(state.sel[0]! - tapAt) <= 1,
      `${step("tap")}: the page's selection is ${JSON.stringify(state.sel)}`,
    );
    sent = sentSince(from);
    expect(
      sent.every((entry) => entry.startsWith("ptr:touch:")),
      `${step("tap")}: sent ${JSON.stringify(sent)}`,
    );
    shown = await ui();
    expect(
      shown.start === null && shown.end === null && shown.bar === null,
      `${step("tap")}: the selection UI is still shown (${JSON.stringify(shown)})`,
    );
    if (keyboard) {
      seen.keyboard = (await ui()).visible;
      await keyboardOpen(null);
      await page.waitForTimeout(400);
    }
    console.log(`${label} phone-select ${selector}: ${JSON.stringify(seen)}`);
    await setText(selector, "");
    await settle();
  }
  assert.deepEqual(misses, [], `${label} phone-select`);
  console.log(
    `${label}: long press, handles, double tap and 剪切/复制/粘贴/全选 select and edit the page's fields (${unsettled} waits for an ack ran out).`,
  );
}

// COMPOSER_SMOKE_ONLY=Desktop,rounds (any of Desktop, Phone, rounds, sends, slow-page, textarea,
// paste, keyboard, voice, caret, after-enter, remount, fields, select-all, select-all-mac, midedit,
// phone-select, slash-menu) runs part of it; COMPOSER_SMOKE_ONLY=gate runs only the gate. The runs
// in NAMED_ONLY are long: they run only when named. A filter that names no run, names a run this
// configuration leaves out (see leftOut), or selects nothing fails before anything runs.
const NAMED_ONLY = new Set([
  "fields",
  "select-all",
  "select-all-mac",
  "midedit",
  "phone-select",
  "slash-menu",
]);

const only = (process.env.COMPOSER_SMOKE_ONLY ?? "").split(",").filter(Boolean);
const phone = device === "iphone" || device === "pixel";
/** Runs that exist only in some configurations, and why this one leaves them out. */
const leftOut: Record<string, string | false> = {
  // The page's own typing into a focused composer is answered with whole snapshots without the
  // live tree, which the ack checks count against a run: dictation runs with it, as deployed.
  voice: !liveTree && "voice runs only with the live tree, and MIRROR_LIVE_TREE=0 here",
  // On the legacy path the replay's own field holds the selection, and the page's changes patched
  // into it over a slow link can collapse it (typing then lands beside it): only single-writer
  // input promises the caret scenario there.
  caret:
    !(proxyInput || hybridInput || link.rttMs === 0) &&
    "caret runs only with proxy or hybrid input, or legacy input over a direct link",
  buffered: !hybridInput && "buffered needs SMOKE_INPUT=hybrid",
  remount: !hybridInput && "remount runs only with hybrid input (SMOKE_INPUT=hybrid)",
};
const allRuns: Array<[string, boolean, (mirror: Mirror) => Promise<void>, string]> = [
  ["Desktop", false, buffered, "buffered"],
  ["Phone", true, buffered, "buffered"],
  ["Desktop", false, rounds, "rounds"],
  ["Phone", true, rounds, "rounds"],
  ["Desktop", false, continuous, "continuous"],
  ["Phone", true, continuous, "continuous"],
  ["Desktop", false, sends, "sends"],
  ["Phone", true, sends, "sends"],
  ["Desktop", false, slowPage, "slow-page"],
  ["Desktop", false, textarea, "textarea"],
  ["Desktop", false, paste, "paste"],
  ["Phone", true, paste, "paste"],
  ["Phone", true, keyboard, "keyboard"],
  ["Desktop", false, voice, "voice"],
  ["Phone", true, voice, "voice"],
  ["Desktop", false, caret, "caret"],
  ["Phone", true, caret, "caret"],
  ["Desktop", false, afterEnter, "after-enter"],
  ["Desktop", false, remount, "remount"],
  ["Phone", true, remount, "remount"],
  ["Desktop", false, slashMenu, "slash-menu"],
  ["Phone", true, slashMenu, "slash-menu"],
  ["Phone", true, afterEnter, "after-enter"],
  ["Desktop", false, fields, "fields"],
  ["Phone", true, fields, "fields"],
  ["Desktop", false, selectAll, "select-all"],
  ["Phone", true, selectAll, "select-all"],
  ["Desktop", false, selectAllMac, "select-all-mac"],
  ["Phone", true, selectAllMac, "select-all-mac"],
  ["Desktop", false, midEdit, "midedit"],
  ["Phone", true, midEdit, "midedit"],
  ["Phone", true, phoneSelect, "phone-select"],
];
const known = new Set(["gate", ...allRuns.flatMap(([label, , , name]) => [label, name])]);
const runs = only.includes("gate")
  ? []
  : allRuns.filter(
      ([label, , , name]) =>
        !leftOut[name] &&
        only.every((part) => part === label || part === name) &&
        (!NAMED_ONLY.has(name) || only.includes(name)),
    );
try {
  // Checked before anything runs; the browser still closes below.
  for (const part of only) {
    assert.ok(known.has(part), `COMPOSER_SMOKE_ONLY: no run is called ${JSON.stringify(part)}`);
    assert.ok(!leftOut[part], `COMPOSER_SMOKE_ONLY=${only.join(",")}: ${leftOut[part]}`);
  }
  // The gate counts as a run.
  assert.ok(
    only.includes("gate") || runs.length > 0,
    `COMPOSER_SMOKE_ONLY=${only.join(",")} selects no run in this configuration`,
  );
  if (only.includes("gate")) await run(phone ? "Phone" : "Desktop", phone, gate);
  else for (const [label, soft, body] of runs) await run(label, soft, body);
  console.log(`composer-input acks: ${JSON.stringify(measured)}`);
  if (liveTree) {
    console.log(`composer-input live tree: ${JSON.stringify(treeRuns)}`);
    console.log(
      `composer-input page sync: ${JSON.stringify({
        pageSnapshots: pageSyncMetrics.pageSnapshots,
        verify: pageSyncMetrics.verify,
        treeBroken: pageSyncMetrics.treeBroken,
        anomalies: pageSyncMetrics.anomalies,
      })}`,
    );
    const unexpected = Object.entries(pageSyncMetrics.pageSnapshots).filter(
      ([cause, count]) =>
        count > 0 && !["nav", "viewport", "page-initiated", "verify"].includes(cause),
    );
    assert.deepEqual(unexpected, [], "page snapshots the live tree should have made unnecessary");
  }
  if (!strictText)
    console.log(
      `composer-input text over ${describeLink(link)} (measured, not enforced): ${
        textMisses.length === 0 ? "all exact" : JSON.stringify(textMisses)
      }`,
    );
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await new Promise<void>((done) => wss.close(() => done()));
  await new Promise<void>((done) => server.close(() => done()));
}
