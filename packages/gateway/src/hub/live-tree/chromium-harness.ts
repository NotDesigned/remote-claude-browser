/**
 * Real Chromium with the real agent, for the live tree's acceptance run (../live-tree.accept.ts)
 * and bench (scripts/live-tree-bench.mts): fixture pages, the recorded rrweb stream of one tab,
 * and a second browser that replays streams with the viewer's patched @rrweb/replay and writes
 * out the DOM it built, to compare with the page.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { EventType, resolveSheetRefs, type AgentMsg, type eventWithTime } from "@mirror/protocol";
import { createAgentLink } from "../../browser/agentlink";
import { launchBrowser, type BrowserHandle } from "../../browser/launch";
import { ScratchDirectory } from "../../browser/scratch-directory.test-util";
import type { AgentLink, TargetRef } from "../../types";

const repo = (path: string) => fileURLToPath(new URL(`../../../../../${path}`, import.meta.url));

export const FRAME_HTML = `<!doctype html><meta charset="utf-8"><title>frame</title>
<style>p{margin:2px}</style><body><p id="count">frame 0</p><ul id="list"></ul>
<script>
let n = 0;
addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.op === "settled") event.ports[0].postMessage(0);
  if (data.op === "run") new Function(data.script)();
  if (data.op !== "mutate") return;
  for (let i = 0; i < (data.n || 1); i++) {
    n += 1;
    document.getElementById("count").textContent = "frame " + n;
    const list = document.getElementById("list");
    const li = document.createElement("li");
    li.textContent = "item " + n;
    li.className = "c" + (n % 3);
    if (list.children.length > 4 && n % 2) list.firstElementChild.remove();
    list.insertBefore(li, n % 4 ? null : list.firstChild);
  }
});
</script>`;

/** The fuzz page: everything a page can change that rrweb records. */
export const FUZZ_HTML = `<!doctype html><meta charset="utf-8"><title>fuzz</title>
<style id="fuzz-style">.a{color:red} @media (min-width: 1px) { .m{color:blue} } .z{margin:0}</style>
<style id="fuzz-text">.t{color:green}</style>
<div id="fuzz"><p>start <b>bold</b></p><div id="scroller" style="height:60px;overflow:auto"><div style="height:400px">tall</div></div>
<div id="editable" contenteditable="true"><p>edit me</p></div>
<details id="details"><summary>more</summary><p>hidden text</p></details>
<input id="text-input" value="x"><input id="check" type="checkbox"><select id="select"><option value="a">A</option><option value="b">B</option></select><textarea id="area">t</textarea>
<form><input value="default"><input type="checkbox" checked><input type="radio" name="r" checked><input type="radio" name="r"><select><optgroup label="g"><option>1</option><option selected>2</option></optgroup></select><textarea>default</textarea></form>
</div>
<div id="host"></div>
<iframe id="same" src="/conversation-frame.html?site=same"></iframe>
<iframe id="cross"></iframe>
<script>
const host = document.getElementById("host").attachShadow({ mode: "open" });
host.innerHTML = "<p>shadow <i>root</i></p><div class='inner'></div>";
const docSheet = new CSSStyleSheet();
docSheet.replaceSync(".adopted{color:purple}");
document.adoptedStyleSheets = [docSheet];
const shadowSheet = new CSSStyleSheet();
shadowSheet.replaceSync("p{font-weight:bold}");
host.adoptedStyleSheets = [shadowSheet];
const cross = new URLSearchParams(location.search).get("cross");
if (cross) document.getElementById("cross").src = cross + "/conversation-frame.html?site=cross";
const TAGS = ["div", "span", "p", "b", "i", "ul", "li", "section", "details", "textarea", "input", "select", "pre", "em"];
const WORDS = ["alpha", "beta", "gamma", "delta", "", " ", "x y", "<&>", "tab\\tz"];
const PROPS = ["color", "margin-top", "padding-left", "display", "--v", "border-top-width", "opacity"];
const VALUES = { color: ["red", "rgb(1, 2, 3)"], "margin-top": ["1px", "2em"], "padding-left": ["0px", "3px"], display: ["block", "none", "inline"], "--v": ["1", "a b"], "border-top-width": ["2px"], opacity: ["0.5", "1"] };
const away = [];
// A sheet works only in the document it is made for.
const sheets = new Map();
const sheetFor = (doc) => sheets.get(doc) ?? sheets.set(doc, new doc.defaultView.CSSStyleSheet()).get(doc);
// The next operations choose among what is in the frames too: once these are loaded, a seed makes the
// same page every time.
window.__settled = async (all) => {
  for (const frame of all) while (frame.srcdoc && !(frame.contentDocument?.URL === "about:srcdoc" && frame.contentDocument.readyState === "complete")) await new Promise((done) => setTimeout(done, 5));
  await new Promise((done) => { const { port1, port2 } = new MessageChannel(); port1.onmessage = done; document.getElementById("same").contentWindow.postMessage({ op: "settled" }, "*", [port2]); });
};
window.__fuzz = (seed, count) => {
  let s = seed >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const roots = () => {
    const list = [document.getElementById("fuzz"), host];
    const frame = document.getElementById("same").contentDocument;
    if (frame && frame.body) list.push(frame.body);
    for (const f of document.querySelectorAll("#fuzz iframe")) if (f.contentDocument && f.contentDocument.body) list.push(f.contentDocument.body);
    return list;
  };
  const within = (root) => [...root.querySelectorAll("*")].flatMap((e) => (e.shadowRoot && e.shadowRoot !== host ? [e, ...within(e.shadowRoot)] : [e]));
  const elements = () => roots().flatMap((root) => [...(root instanceof ShadowRoot ? [] : [root]), ...within(root)]).filter((e) => e.tagName !== "SCRIPT");
  const holds = (e) => !["INPUT", "TEXTAREA", "SELECT", "IFRAME", "CANVAS", "STYLE", "SCRIPT", "OPTION", "BR"].includes(e.tagName);
  const containers = () => elements().filter(holds);
  const removable = () => elements().filter((e) => !roots().includes(e) && e.id !== "editable" && e.id !== "scroller");
  const make = (doc) => {
    const tag = pick(TAGS);
    const el = doc.createElement(tag);
    if (tag === "select") for (const v of ["a", "b", "c"]) { const o = doc.createElement("option"); o.value = v; o.textContent = v.toUpperCase(); el.append(o); }
    else if (tag === "input") { if (rnd() < 0.3) el.type = "checkbox"; else el.value = pick(WORDS); }
    else if (tag === "textarea") el.value = pick(WORDS);
    else if (rnd() < 0.6) el.textContent = pick(WORDS);
    if (rnd() < 0.3) el.className = pick(["a", "m", "t", "adopted", "z"]);
    if (rnd() < 0.2) el.setAttribute("style", pick(["margin: 1px 2px; color: red", "padding: 0", "color: blue", "inset: 0; position: relative"]));
    return el;
  };
  const sheet = () => document.getElementById("fuzz-style").sheet;
  const fields = (tag) => elements().filter((e) => e.tagName === tag);
  const put = (node) => {
    const target = pick(containers().filter((e) => e.ownerDocument === node.ownerDocument && !node.contains(e)));
    const parent = target.shadowRoot && rnd() < 0.5 ? target.shadowRoot : target;
    if (node.contains(parent.getRootNode().host ?? null)) return;
    parent.insertBefore(node, parent.childNodes.length && rnd() < 0.5 ? pick([...parent.childNodes].filter((n) => n !== node)) ?? null : null);
  };
  const more = [
    // Out of the page now, and back at some later time, maybe changed meanwhile.
    () => { const node = pick(removable()); node.remove(); away.push(node); },
    () => { if (away.length) put(away.splice(Math.floor(rnd() * away.length), 1)[0]); },
    () => { const node = pick(away.filter(holds)); if (node) node.append(make(document)); },
    // From one shadow root, or the page, to another.
    () => put(pick(removable())),
    // A part of the page wrapped in something new, inside something that moves as well.
    () => { const moved = pick(removable().filter(holds)); const wrap = make(moved.ownerDocument); if (!holds(wrap)) return; moved.append(wrap); wrap.append(pick(removable().filter((e) => e.ownerDocument === moved.ownerDocument && !e.contains(wrap)))); put(moved); },
    () => { const e = pick(containers()); const root = e.shadowRoot ?? e.attachShadow({ mode: "open" }); if (rnd() < 0.7) root.append(make(e.ownerDocument)); },
    // A component that is filled a moment later.
    () => { const e = pick(containers().filter((c) => !c.shadowRoot)); const root = e.attachShadow({ mode: "open" }); queueMicrotask(() => root.append(e.ownerDocument.createElement("slot"))); },
    () => { const { shadowRoot: root, ownerDocument: doc } = pick(elements().filter((e) => e.shadowRoot)); root.adoptedStyleSheets = rnd() < 0.8 ? [sheetFor(doc)] : []; },
    () => { const doc = pick(elements()).ownerDocument; if (doc !== document) doc.adoptedStyleSheets = rnd() < 0.8 ? [sheetFor(doc)] : []; },
    () => pick([...sheets.values()]).insertRule(".w" + step + "{color:red}", 0),
    () => document.body.moveBefore(pick(fields("IFRAME")), null),
    () => { const parent = pick(containers()); parent.append(parent.ownerDocument.createComment(pick(WORDS))); },
    // Form state, and the defaults behind it.
    () => pick(fields("INPUT")).setAttribute("value", pick(WORDS)),
    () => pick(fields("INPUT")).toggleAttribute("checked"),
    () => { pick(fields("INPUT")).value = ""; },
    () => { const e = pick(fields("INPUT")); e.checked = !e.checked; },
    () => { pick(fields("OPTION")).selected = true; },
    () => { pick(fields("SELECT")).selectedIndex = -1; },
    () => { pick(fields("SELECT")).append(new Option(step, "new")); },
    () => { pick(fields("TEXTAREA")).textContent = pick(WORDS); },
    () => { pick(fields("TEXTAREA")).value = ""; },
    () => document.querySelector("form")?.reset(),
    // A sheet's text and its rules, one after the other.
    () => { document.getElementById("fuzz-text").textContent = ".t{color:" + pick(["green", "red"]) + "}"; document.getElementById("fuzz-text").sheet.insertRule(".u" + step + "{color:red}", 0); },
    () => { const e = document.createElement("style"); e.textContent = ".s" + step + "{color:red}"; pick(containers().filter((c) => c.ownerDocument === document)).append(e); if (rnd() < 0.5) e.sheet?.insertRule(".v{color:blue}", 0); },
    () => pick(fields("STYLE").filter((e) => !e.id)).remove(),
    () => { document.adoptedStyleSheets = rnd() < 0.5 ? [docSheet] : [shadowSheet, docSheet]; },
    () => { pick(elements()).scrollTop = Math.floor(rnd() * 200); },
  ];
  let done = 0;
  for (let step = 0; step < count; step++) {
    const r = rnd();
    try {
      if (rnd() < 0.15) more[Math.floor(r * more.length)]();
      else if (r < 0.2) {
        const parent = pick(containers());
        const child = make(parent.ownerDocument);
        const ref = parent.childNodes.length && rnd() < 0.6 ? pick([...parent.childNodes]) : null;
        parent.insertBefore(child, ref);
      } else if (r < 0.27) {
        const parent = pick(containers());
        const ref = parent.childNodes.length && rnd() < 0.5 ? pick([...parent.childNodes]) : null;
        parent.insertBefore(parent.ownerDocument.createTextNode(pick(WORDS)), ref);
      } else if (r < 0.36) {
        const list = removable();
        if (list.length > 20) pick(list).remove();
      } else if (r < 0.43) {
        const node = pick(removable());
        const target = pick(containers());
        if (node && target && !node.contains(target) && node.ownerDocument === target.ownerDocument && node.getRootNode() === target.getRootNode()) {
          const ref = target.childNodes.length && rnd() < 0.5 ? pick([...target.childNodes]) : null;
          if (ref !== node) target.insertBefore(node, ref);
        }
      } else if (r < 0.5) {
        const texts = elements().flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === 3 && e.tagName !== "STYLE" && e.tagName !== "TEXTAREA"));
        if (texts.length) pick(texts).data = pick(WORDS);
      } else if (r < 0.58) {
        const el = pick(removable().filter((e) => e.tagName !== "IFRAME"));
        if (el) { if (rnd() < 0.7) el.setAttribute(pick(["class", "title", "data-k", "hidden", "aria-label"]), pick(["a", "m", "", "x y"])); else el.removeAttribute(pick(["class", "title", "data-k", "hidden"])); }
      } else if (r < 0.66) {
        const el = pick(removable());
        if (el && el.style) { const p = pick(PROPS); if (rnd() < 0.7) el.style.setProperty(p, pick(VALUES[p]), rnd() < 0.1 ? "important" : ""); else el.style.removeProperty(p); }
      } else if (r < 0.7) {
        const inputs = elements().filter((e) => e.tagName === "INPUT" || e.tagName === "TEXTAREA" || e.tagName === "SELECT");
        const el = pick(inputs);
        if (el) {
          if (el.type === "checkbox") el.checked = !el.checked;
          else if (el.tagName === "SELECT") el.value = pick(["a", "b", "c"]);
          else el.value = pick(WORDS);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } else if (r < 0.74) {
        const sh = sheet();
        const q = rnd();
        if (q < 0.4) sh.insertRule(".r" + step + "{color:rgb(" + (step % 255) + ",0,0)}", Math.floor(rnd() * (sh.cssRules.length + 1)));
        else if (q < 0.6 && sh.cssRules.length > 2) sh.deleteRule(Math.floor(rnd() * sh.cssRules.length));
        else if (q < 0.8) { const group = [...sh.cssRules].find((rule) => rule instanceof CSSMediaRule); if (group) { if (rnd() < 0.6) group.insertRule(".n" + step + "{color:teal}", 0); else if (group.cssRules.length > 1) group.deleteRule(0); } }
        else { const styled = [...sh.cssRules].find((rule) => rule.style); if (styled) styled.style.setProperty("color", pick(["red", "green"])); }
      } else if (r < 0.76) {
        document.getElementById("fuzz-text").textContent = ".t{color:" + pick(["green", "red", "blue"]) + "}";
      } else if (r < 0.79) {
        const q = rnd();
        if (q < 0.4) docSheet.replaceSync(".adopted{color:" + pick(["purple", "red"]) + "}");
        else if (q < 0.7) docSheet.insertRule(".ad" + step + "{color:red}", 0);
        else shadowSheet.replaceSync("p{font-weight:" + pick(["bold", "normal"]) + "}");
      } else if (r < 0.82) {
        const scroller = document.getElementById("scroller");
        scroller.scrollTop = Math.floor(rnd() * 300);
      } else if (r < 0.84) {
        const details = elements().filter((e) => e.tagName === "DETAILS");
        if (details.length) { const d = pick(details); d.open = !d.open; }
      } else if (r < 0.88) {
        const editable = document.getElementById("editable");
        const blocks = editable.querySelectorAll("p");
        if (rnd() < 0.6 || blocks.length < 2) { const p = document.createElement("p"); p.textContent = pick(WORDS); editable.append(p); }
        else blocks[0].remove();
      } else if (r < 0.9) {
        const frames = document.querySelectorAll("#fuzz iframe");
        if (frames.length < 2 && rnd() < 0.6) { const f = document.createElement("iframe"); f.srcdoc = "<p>frame " + step + "</p>"; pick(containers().filter((e) => e.ownerDocument === document && !(e.getRootNode() instanceof ShadowRoot))).append(f); }
        else if (frames.length) { const f = pick([...frames]); if (rnd() < 0.5) f.remove(); else f.srcdoc = "<p>again " + step + "</p>"; }
      } else if (r < 0.93) {
        const frame = document.getElementById("cross").contentWindow;
        if (frame) frame.postMessage({ op: "mutate", n: 1 + Math.floor(rnd() * 3) }, "*");
        const same = document.getElementById("same").contentWindow;
        if (same) same.postMessage({ op: "mutate", n: 1 }, "*");
      } else if (r < 0.96) {
        const el = pick(containers().filter((e) => !roots().includes(e)));
        if (el) el.textContent = pick(WORDS);
      } else {
        const inner = host.querySelector(".inner");
        if (inner && rnd() < 0.5) inner.append(make(document));
        else if (host.childNodes.length > 2) host.lastChild.remove();
      }
      done += 1;
    } catch (error) {
      // An operation the page refused (a move into its own child): try the next.
    }
  }
  return __settled(fields("IFRAME")).then(() => done);
};
document.body.dataset.ready = "yes";
</script>`;

/** Where the smallest page changes that once went wrong are made (../live-tree.accept.ts). */
const CASES_HTML = `<!doctype html><meta charset="utf-8"><title>cases</title><main></main><div id="host"></div>
<iframe id="frame" srcdoc="<p>in the frame</p>"></iframe><iframe id="cross"></iframe>
<script>
// What reaches the page's own error reporting.
window.errors = [];
addEventListener("error", (event) => errors.push(event.message));
// A setter kept, and used, before the page is loaded, as React does.
document.createElement("input").value = "set";
window.setChecked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set;
// A sheet of its own for a component of any document.
window.adopt = (doc, css) => { const sheet = new doc.defaultView.CSSStyleSheet(); sheet.replaceSync(css); return [sheet]; };
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p>in the root</p>";
document.getElementById("cross").src = new URLSearchParams(location.search).get("cross") + "/conversation-frame.html?site=cross";
document.body.dataset.ready = "yes";
</script>`;

export interface FixtureServer {
  origin: string;
  /** The same server under another site, for cross-site frames. */
  crossOrigin: string;
  close(): Promise<void>;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const longConversation = await readFile(repo("scripts/fixtures/long-conversation.html"), "utf8");
  const composer = await readFile(repo("scripts/fixtures/prosemirror-composer.js"), "utf8");
  const server: Server = createServer((request, response) => {
    const { pathname: path, searchParams } = new URL(request.url ?? "/", "http://fixture");
    response.setHeader("Cache-Control", "no-store");
    const send = (type: string, body: string) => {
      response.setHeader("Content-Type", type);
      response.end(body);
    };
    if (path === "/long") send("text/html", longConversation);
    else if (path === "/fuzz") send("text/html", FUZZ_HTML);
    else if (path === "/cases") send("text/html", CASES_HTML);
    else if (path === "/conversation-frame.html") send("text/html", FRAME_HTML);
    else if (path === "/sheet.css")
      setTimeout(() => {
        response.setHeader("Access-Control-Allow-Origin", "*");
        send("text/css", `p { color: ${searchParams.get("color")} }`);
      }, 60);
    // A frame's own document, some time after the empty one it begins with.
    else if (path === "/late.html")
      setTimeout(() => send("text/html", `<p>late</p>${searchParams.get("then")}`), 60);
    else if (path === "/lost.css") request.destroy();
    // A picture that is on its way for as long as the page is open.
    else if (path === "/slow.png") return;
    else if (path === "/prosemirror-composer.js") send("text/javascript", composer);
    else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    crossOrigin: `http://localhost:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function waitFor(
  description: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One tab of a real browser with the agent, and every rrweb event of its current document. */
export interface RecordedTab {
  browser: BrowserHandle;
  link: AgentLink;
  target: TargetRef;
  /** Agent messages of the current top document, in order. */
  messages: AgentMsg[];
  docId: number;
  navigate(url: string): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
  /** What the page shows, as `ReplayHarness.replay` writes it. */
  written(): Promise<unknown>;
  /** Asks the page for a FullSnapshot and waits for it (and then for `settleMs`). */
  pageSnapshot(settleMs?: number): Promise<number>;
  close(): Promise<void>;
}

export async function openRecordedTab(chromePath: string): Promise<RecordedTab> {
  const profile = await ScratchDirectory.make("mirror-live-tree");
  const browser = await launchBrowser({
    executablePath: chromePath,
    headful: false,
    userDataDir: profile.path,
  });
  const link = createAgentLink(browser);
  const targets = new Map<string, TargetRef>();
  browser.onAttached((target) => targets.set(target.targetId, target));
  await waitFor("page target", () => [...targets.values()].some((t) => t.type === "page"));
  const target = [...targets.values()].find((t) => t.type === "page")!;
  let stopping = false;
  const tab: RecordedTab = {
    browser,
    link,
    target,
    messages: [],
    docId: 0,
    async navigate(url) {
      const before = tab.docId;
      await browser.send(target.sessionId, "Page.navigate", { url });
      await waitFor(
        "new document and its snapshot",
        () =>
          tab.docId !== before &&
          tab.messages.some((m) => m.kind === "rrweb" && m.e.type === EventType.FullSnapshot),
      );
      await waitFor("fixture ready", () =>
        tab.evaluate<boolean>("document.body?.dataset.ready === 'yes'"),
      );
    },
    async evaluate<T>(expression: string): Promise<T> {
      const response = (await browser.send(target.sessionId, "Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })) as { result?: { value?: T }; exceptionDetails?: unknown };
      if (response.exceptionDetails !== undefined)
        throw new Error(
          `evaluation failed: ${expression.slice(0, 200)} ${JSON.stringify(response.exceptionDetails).slice(0, 500)}`,
        );
      return response.result?.value as T;
    },
    written: () => tab.evaluate(`(${WRITE_DOM})(document)`),
    async pageSnapshot(settleMs = 600) {
      const count = () =>
        tab.messages.filter((m) => m.kind === "rrweb" && m.e.type === EventType.FullSnapshot)
          .length;
      const before = count();
      await link.sendCmd(target.targetId, { cmd: "snapshot" });
      await waitFor("page snapshot", () => count() > before);
      await sleep(settleMs);
      return tab.messages.length;
    },
    async close() {
      stopping = true;
      await browser.close();
      await profile.remove();
    },
  };
  void (async () => {
    try {
      for await (const msg of link.msgs(target.targetId)) {
        if (msg.kind === "hello") {
          if (!msg.isTop || msg.docId === tab.docId) continue;
          tab.docId = msg.docId;
          tab.messages = [msg];
          void link.sendCmd(target.targetId, { cmd: "snapshot" }).catch(() => undefined);
          continue;
        }
        if ((msg.kind === "rrweb" || msg.kind === "fence") && msg.docId === tab.docId)
          tab.messages.push(msg);
      }
    } catch (error) {
      if (!stopping) throw error;
    }
  })();
  return tab;
}

/** The rrweb events of a recorded document. */
export function eventsOf(messages: readonly AgentMsg[]): eventWithTime[] {
  return messages.flatMap((m) => (m.kind === "rrweb" ? [m.e] : []));
}

/** What the page cannot say, as what is in a frame of another site. */
const UNSEEN = "unseen";

/** A browser page with the viewer's (patched) Replayer, to replay streams and compare them. */
export interface ReplayHarness {
  /** The DOM a Replayer builds from `events`, written out comparably. */
  replay(events: readonly eventWithTime[], sheets?: Map<string, string>): Promise<unknown>;
  /** How many changes of the replayed page its observers are told of for the last of `events`. */
  changes(events: readonly eventWithTime[]): Promise<number>;
  close(): Promise<void>;
}

export async function openReplayHarness(chromePath: string): Promise<ReplayHarness> {
  const esbuild = await import("esbuild");
  const replayEntry = repo("packages/viewer/node_modules/@rrweb/replay/dist/replay.js");
  const bundle = await esbuild.build({
    stdin: {
      contents: `export { Replayer } from ${JSON.stringify(replayEntry)};`,
      resolveDir: repo("."),
    },
    bundle: true,
    format: "iife",
    globalName: "rrwebReplay",
    write: false,
    logLevel: "silent",
  });
  const script = bundle.outputFiles[0]!.text;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: chromePath });
  const page = await browser.newPage();
  await page.setContent("<!doctype html><body></body>");
  await page.addScriptTag({ content: script });
  await page.addScriptTag({ content: REPLAY });
  return {
    async replay(events, sheets) {
      const resolved = sheets
        ? resolveSheetRefs([...events], (hash) => sheets.get(hash))
        : [...events];
      assert(resolved !== null, "unknown stylesheet hash");
      return page.evaluate(
        (json) =>
          (window as unknown as { __replayAndWrite(json: string): unknown }).__replayAndWrite(json),
        JSON.stringify(resolved),
      );
    },
    changes: (events) =>
      page.evaluate(
        (json) =>
          (window as unknown as { __replayChanges(json: string): number }).__replayChanges(json),
        JSON.stringify(events),
      ),
    close: () => browser.close(),
  };
}

/**
 * Writes out what a document shows, in the page itself or as a Replayer built it: shadow roots,
 * frames, every sheet's rules, form state, scroll positions. Left out is what only one of the two
 * has: what is in a script, what the Replayer put in (its `idOf` knows no such node; the page has
 * no `idOf`), and what the recorder or the gateway changes.
 */
const WRITE_DOM = `(top, idOf) => {
  // What a sheet imports is among its rules in a copy.
  const rules = (sheet) => { try { return sheet ? [...sheet.cssRules].flatMap((r) => (r.styleSheet ? rules(r.styleSheet) : r.cssText)) : []; } catch { return "unreadable"; } };
  const adopted = (scope) => (scope.adoptedStyleSheets || []).map(rules);
  const children = (parent) => [...parent.childNodes].filter((node) => idOf?.(node) !== -1).map(write);
  const write = (node) => {
    switch (node.nodeType) {
      case 1: {
        const tag = node.tagName.toLowerCase();
        const own = node.sheet && [...node.getRootNode().styleSheets].includes(node.sheet) ? rules(node.sheet) : [];
        // Nobody can read the sheet of a link whose connection broke. It shows nothing either.
        const sheet = own === "unreadable" ? [] : own;
        // A link is a style in a copy, with the rules of its sheet.
        const out = { t: tag === "link" && sheet.length ? "style" : tag, "#": idOf?.(node), a: {} };
        if (tag === "script" || tag === "noscript") return { t: "script", shown: node.ownerDocument.defaultView.getComputedStyle(node).display !== "none" };
        for (const { name, value } of node.attributes)
          if (!["style", "value", "checked", "selected", "spellcheck", "src", "srcdoc"].includes(name) && !name.startsWith("rr_") && !(node.sheet !== undefined && ["rel", "href", "_csstext"].includes(name))) out.a[name] = value;
        // Declarations in a stable order: set again, a property moves to the end, which changes nothing.
        if (node.style?.length) out.a.style = node.style.cssText.split(/;\\s*/).filter(Boolean).sort().join("; ");
        if (["input", "textarea", "select"].includes(tag)) out.v = node.value;
        if (node.type === "checkbox" || node.type === "radio") out.k = node.checked;
        if (tag === "option" && node.closest("select")) out.k = node.selected;
        if (sheet.length) out.r = sheet;
        if (tag === "details") out.o = node.open;
        // How far is for the Replayers to agree on: Chromium lays out a page that changed bit by bit,
        // now and then, some pixels otherwise than the same page made at once.
        if (node.scrollTop || node.scrollLeft) out.at = idOf ? [node.scrollLeft, node.scrollTop] : "${UNSEEN}";
        const root = node.shadowRoot ?? window.__closedRoots?.get(node);
        if (root) out.s = { c: children(root), as: adopted(root) };
        if (tag === "iframe") out.d = node.contentDocument ? write(node.contentDocument) : "${UNSEEN}";
        // What these show is above: the rules, the value, the document.
        out.c = ["style", "textarea", "iframe"].includes(tag) ? [] : children(node);
        return out;
      }
      case 9: return { doc: children(node), as: adopted(node) };
      case 10: return { dt: node.name };
      default: return { [node.nodeName]: node.data };
    }
  };
  return write(top);
}`;

/** Runs in the harness page. */
const REPLAY = `
window.__replay = (events) => {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const replayer = new rrwebReplay.Replayer(events, {
    root, UNSAFE_replayCanvas: false, mouseTail: false, useVirtualDom: false,
    pauseAnimation: false, showWarning: false, triggerFocus: false, liveMode: false,
  });
  const first = events[0].timestamp, last = events[events.length - 1].timestamp;
  replayer.play(Math.max(0, last - first) + 1);
  replayer.pause();
  return replayer;
};
window.__replayChanges = (json) => {
  const events = JSON.parse(json);
  const last = events.pop();
  const replayer = window.__replay(events);
  replayer.startLive();
  const doc = replayer.iframe.contentDocument;
  const observer = new doc.defaultView.MutationObserver(() => {});
  observer.observe(doc, { childList: true, subtree: true });
  replayer.addEvent(last);
  const changes = observer.takeRecords().length;
  replayer.destroy();
  return changes;
};
window.__replayAndWrite = (json) => {
  const replayer = window.__replay(JSON.parse(json));
  const mirror = replayer.getMirror();
  // The mark of a Replayer that is not playing.
  const html = replayer.iframe.contentDocument.documentElement;
  html.classList.remove("rrweb-paused");
  if (html.className === "") html.removeAttribute("class");
  const written = (${WRITE_DOM})(replayer.iframe.contentDocument, (node) => mirror.getId(node));
  replayer.destroy();
  return written;
};`;

/** Every place two written DOMs differ, as a path and what is there: a leaf or a list. */
export function* differences(a: unknown, b: unknown, path = "$"): Generator<string> {
  if (a === b || (a !== undefined && b === UNSEEN) || path.endsWith(".#")) return;
  const lists = Array.isArray(a) && Array.isArray(b);
  const shown = (value: unknown) => JSON.stringify(value)?.slice(0, 300);
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b) ||
    (lists && a.length !== b.length)
  ) {
    yield `${path}: ${shown(a)} != ${shown(b)}`;
    return;
  }
  const at = "#" in a ? `${path}#${String(a["#"])}` : path;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
    yield* differences(
      (a as Record<string, unknown>)[key],
      (b as Record<string, unknown>)[key],
      `${at}.${key}`,
    );
}
