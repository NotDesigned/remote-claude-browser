/**
 * Differential acceptance for the live tree, with Chromium and the real agent.
 *
 * Whatever a page does, every copy of it has to end up showing what the page shows. The agent
 * records each change a case or the seeded fuzz makes, the tree follows the stream, and at each
 * checkpoint these are written out and compared with the page itself (elements, attributes, form
 * state, scroll positions, shadow roots, frames and every sheet's rules):
 *  - a Replayer given the stream: the viewer that was there all along;
 *  - a Replayer given the tree's synthesized snapshot: the viewer that joins;
 *  - a Replayer given the page's own snapshot, which the tree has to equal node for node (the ids
 *    are what input is sent to).
 * The stream has to be one that both follow to the letter: no change of a node they were not given,
 * no node added twice, no document of a frame sent twice. Nothing is excused. Nor may the page notice:
 * it hears of no error, and nothing of what is gone is kept.
 *
 * Run from the repository root:
 *   pnpm -F @mirror/gateway exec tsx src/hub/live-tree.accept.ts
 * After the cases, LIVE_TREE_SEEDS (default 20) seeds of LIVE_TREE_OPS (default 2000) operations,
 * plus one random seed that is printed. LIVE_TREE_SEED=<n> runs that seed alone: the page it makes
 * is the same every time. LIVE_TREE_DUMP=<file> keeps the stream of a failure.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import {
  differences,
  eventsOf,
  openRecordedTab,
  openReplayHarness,
  sleep,
  startFixtureServer,
  waitFor,
  type RecordedTab,
  type ReplayHarness,
} from "./live-tree/chromium-harness";
import { createRewriteStage } from "../assets/rewrite";
import { compareTrees, significantMismatches } from "./live-tree/compare";
import { LiveTree, type TNode } from "./live-tree/live-tree";
import { synthesizeFresh } from "./live-tree/synthesize";

const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const SEEDS = Number(process.env.LIVE_TREE_SEEDS ?? 20);
const OPS = Number(process.env.LIVE_TREE_OPS ?? 2000);
const CHECKPOINT_EVERY = Number(process.env.LIVE_TREE_CHECKPOINT ?? 500);

const isAttach = (event: eventWithTime) =>
  event.type === EventType.IncrementalSnapshot &&
  event.data.source === IncrementalSource.Mutation &&
  event.data.isAttachIframe === true;

/** Follows one recorded document as the gateway does, checkpoint after checkpoint. */
class Follower {
  tree: LiveTree | null = null;
  checkpoints = 0;
  /** The page's events as the gateway keeps them: with its rewriting, which also takes srcdoc out. */
  private readonly events: eventWithTime[] = [];
  private readonly rewrite = createRewriteStage(Buffer.alloc(32));
  private applied = 0;
  /** What is wrong with the stream itself. */
  private readonly breaches: string[] = [];
  /** The root element each frame's document was last sent with. */
  private readonly sent = new Map<number, number | undefined>();

  constructor(
    private readonly tab: RecordedTab,
    private readonly harness: ReplayHarness,
    private readonly label: string,
  ) {}

  private receive(): void {
    for (const event of eventsOf(this.tab.messages).slice(this.events.length))
      this.events.push(this.rewrite(event, { sessionId: "s", tabId: "t" }));
  }

  /** Applies the events up to `upTo`; a page snapshot seeds the tree again, as in TabHub. */
  private follow(upTo: number): void {
    for (; this.applied < upTo; this.applied++) {
      const event = this.events[this.applied]!;
      if (event.type === EventType.FullSnapshot) {
        this.takeAnomalies();
        // Its Meta is right before it.
        const meta = this.events[this.applied - 1]!;
        this.tree = LiveTree.seed(meta, event, { checkInvariants: true });
      } else if (event.type !== EventType.Meta) {
        if (isAttach(event)) this.noteDocument(event);
        this.tree?.apply(event);
      }
    }
  }

  private noteDocument(event: eventWithTime): void {
    const { adds } = event.data as unknown as { adds: { node: TNode }[] };
    const { id, childNodes } = adds[0]!.node;
    // One that a script writes anew (document.open) is sent again, with another root element.
    const root = childNodes?.find(({ tagName }) => tagName === "html")?.id;
    if (root === undefined)
      this.breaches.push(`the document ${id} of a frame was sent before it was there`);
    if (this.tree?.nodes.has(id) && this.sent.get(id) === root)
      this.breaches.push(`the document ${id} of a frame was sent again to viewers that have it`);
    this.sent.set(id, root);
  }

  private takeAnomalies(): void {
    for (const [kind, count] of Object.entries(this.tree?.anomalies ?? {}))
      if (count > 0) this.breaches.push(`${count} changes the tree could not place: ${kind}`);
  }

  /** Compares every copy with the page, and starts again from a snapshot of it. */
  async checkpoint(what = `checkpoint ${this.checkpoints}`): Promise<void> {
    await sleep(400);
    this.receive();
    const last = this.events.length;
    await this.tab.pageSnapshot(800);
    this.receive();
    const { events } = this;
    const snapshotAt = events.findIndex(
      (event, index) => index >= last && event.type === EventType.Meta,
    );
    const problems: string[] = [];
    try {
      this.follow(snapshotAt);
      problems.push(...(await this.compare(events.slice(0, snapshotAt), events.slice(snapshotAt))));
      this.follow(events.length);
      problems.push(...this.breaches.splice(0));
      assert.deepEqual(problems, [], `${this.label}: ${what}`);
    } catch (error) {
      const file = process.env.LIVE_TREE_DUMP;
      if (file) writeFileSync(file, JSON.stringify({ at: this.applied, events }));
      throw error;
    }
    this.checkpoints += 1;
  }

  /** What each copy shows otherwise than the page: made of `stream`, or of the snapshot after it. */
  private async compare(stream: eventWithTime[], snapshot: eventWithTime[]): Promise<string[]> {
    const tree = this.tree!;
    // Has what the page shows, and with it what a frame of another site does, which no script of
    // the page can write out.
    const given = await this.harness.replay(snapshot);
    const { events, sheets } = synthesizeFresh(tree);
    const first = stream.findIndex((event) => event.type === EventType.Meta);
    const problems: string[] = [];
    for (const [viewer, shown, page] of [
      ["a viewer given the page's snapshot", given, await this.tab.written()],
      ["a viewer that followed", await this.harness.replay(stream.slice(first)), given],
      ["a viewer that joins", await this.harness.replay(events, sheets), given],
    ] as const)
      for (const difference of differences(shown, page))
        problems.push(`${viewer} differs from the page at ${difference}`);
    const pageTree = LiveTree.seed(snapshot[0]!, snapshot[1]!);
    for (const event of snapshot) if (isAttach(event)) pageTree.apply(event);
    for (const { id, kind } of significantMismatches(compareTrees(tree, pageTree)))
      // A frame of another site sends its document under new ids each time.
      if (kind !== "frame-id") problems.push(`the tree differs from the page at ${id}: ${kind}`);
    return problems.slice(0, 20);
  }
}

async function scripted(tab: RecordedTab, harness: ReplayHarness, url: string): Promise<string> {
  await tab.navigate(url);
  const follower = new Follower(tab, harness, "long-conversation");
  await follower.checkpoint();
  // Streaming, a CSS-in-JS storm, typing into the composer and scrolling.
  await tab.evaluate("window.__fixture.stream(200, 2)");
  await tab.evaluate("window.__fixture.cssStorm(300)");
  await tab.evaluate(`(() => {
    const view = window.composerView;
    for (const word of ["hello ", "world ", "-- ", "**bold** "]) view.dispatch(view.state.tr.insertText(word));
    window.scrollTo(0, 4000);
  })()`);
  await follower.checkpoint();
  // List reorder, frame navigation and removal, details, adopted sheets changed.
  await tab.evaluate(`(() => {
    const thread = document.getElementById("thread");
    const turns = [...thread.children];
    for (let i = 0; i < 20; i++) thread.insertBefore(turns[turns.length - 1 - i], turns[i * 3]);
    document.getElementById("same-site").src = "/conversation-frame.html?site=again";
    const details = document.createElement("details");
    details.innerHTML = "<summary>s</summary><p>inside</p>";
    thread.append(details);
    details.open = true;
    document.adoptedStyleSheets[0].replaceSync(".turn { opacity: 0.99 }");
  })()`);
  await sleep(500);
  await tab.evaluate(`(() => {
    document.getElementById("cross-site").contentWindow.postMessage({ op: "mutate", n: 5 }, "*");
    const view = window.composerView;
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
  })()`);
  await follower.checkpoint();
  await tab.evaluate(`document.getElementById("same-site").remove()`);
  await follower.checkpoint();
  const stats = follower.tree!.stats();
  return `long-conversation: ${follower.checkpoints} checkpoints, ${stats.nodes} nodes`;
}

/** Asks for a page snapshot between two changes. */
const SNAPSHOT = "snapshot";

const sheet = (color: string) => `<link rel="stylesheet" href="/sheet.css?color=${color}">`;

/**
 * Puts in a frame whose own document comes later than the recorder looks for it. Its empty one is
 * sent then: at another address than about:blank, no other is expected.
 */
const late = (then: string) =>
  `main.innerHTML = '<iframe src="/late.html?then=${encodeURIComponent(then)}"></iframe>';
   $("iframe").contentWindow.location.hash = "empty";
   await until(() => $("iframe").contentDocument.querySelector("p"));`;

/**
 * Every way a copy of the page once went apart from it, each at its smallest: what is in <main>
 * ($ finds an element), and what the page then does, a task for each.
 */
const CASES: { name: string; html?: string; changes: string[] }[] = [
  {
    name: "a node moved into something new inside something that moves",
    html: "<div></div><b>moved</b>",
    changes: [
      `const wrap = document.createElement("section");
       $("div").append(wrap); wrap.append($("b")); main.append($("div"));`,
    ],
  },
  {
    name: "a node moved twice at once",
    html: "<b>1</b><i>2</i>",
    changes: [`main.append($("b")); main.prepend($("b"));`],
  },
  {
    name: "a node moved out of a shadow root, and changed there",
    changes: [`main.append(host.shadowRoot.firstChild)`, `$("p").append("changed")`],
  },
  {
    name: "a component taken out, and then what was in it",
    html: "<div></div>",
    changes: [
      `$("div").attachShadow({ mode: "open" }).innerHTML = "<i>one</i>"`,
      `const div = $("div"); div.remove(); div.shadowRoot.firstChild.remove();`,
    ],
  },
  {
    name: "a node changed and put back in a shadow root out of the page",
    html: "<div></div>",
    changes: [
      `$("div").attachShadow({ mode: "open" }).innerHTML = "<i>one</i>"`,
      `globalThis.away = $("div"); away.remove();`,
      `away.shadowRoot.firstChild.textContent = "two"; main.append(away);`,
    ],
  },
  {
    name: "a shadow root with nothing in it over what its host showed",
    html: "<div>light</div>",
    changes: [`$("div").attachShadow({ mode: "open" })`],
  },
  {
    name: "a shadow root filled a moment later, over something scrolled",
    html: '<div><p style="height:60px;overflow:auto"><b style="display:block;height:400px"></b></p></div>',
    changes: [
      `$("p").scrollTop = 250`,
      `const root = $("div").attachShadow({ mode: "open" });
       Promise.resolve().then(() => root.append(document.createElement("slot")));`,
    ],
  },
  {
    name: "a component with a sheet put before another",
    html: "<div></div><div></div>",
    changes: [
      `for (const div of main.children) {
         div.attachShadow({ mode: "open" }).innerHTML = "<p>styled</p>";
         div.shadowRoot.adoptedStyleSheets = adopt(document, "p{color:red}");
       }`,
      `for (const div of main.children) div.shadowRoot.adoptedStyleSheets[0].insertRule("b{color:red}")`,
      `$("div").before($("div + div"))`,
    ],
  },
  {
    name: "a component with a sheet put in and taken out again",
    changes: [
      `const div = document.createElement("div");
       div.attachShadow({ mode: "open" }).innerHTML = "<p>styled</p>";
       div.shadowRoot.adoptedStyleSheets = adopt(document, "p{color:red}");
       main.append(div); Promise.resolve().then(() => div.remove());`,
    ],
  },
  {
    name: "a sheet adopted and given up",
    changes: [
      `document.adoptedStyleSheets = adopt(document, "p{color:red}")`,
      `document.adoptedStyleSheets = []`,
    ],
  },
  {
    name: "a frame with a sheet moved, and in a page with one, in what gets a shadow root",
    html: "<div></div>",
    changes: [
      `document.adoptedStyleSheets = adopt(document, "p{color:red}")`,
      `$("div").append(frame)`,
      `frame.contentDocument.adoptedStyleSheets = adopt(frame.contentDocument, "p{color:blue}")`,
      `frame.contentDocument.adoptedStyleSheets[0].insertRule("b{color:red}")`,
      `$("div").attachShadow({ mode: "open" })`,
      `$("div").shadowRoot.append(document.createElement("slot"))`,
      `document.body.moveBefore(frame, null); document.adoptedStyleSheets = [];`,
    ],
  },
  {
    name: "a sheet that two components of a frame of another site share, without the first",
    changes: [
      `document.adoptedStyleSheets = adopt(document, "p{color:red}")`,
      `cross.contentWindow.postMessage({ op: "run", script: \`
         const sheet = new CSSStyleSheet();
         sheet.replaceSync("p{color:blue}");
         for (const id of ["a", "b"]) {
           const div = document.body.appendChild(document.createElement("div"));
           div.id = id;
           div.attachShadow({ mode: "open" }).innerHTML = "<p>shared</p>";
           div.shadowRoot.adoptedStyleSheets = [sheet];
         }\` }, "*")`,
      `cross.contentWindow.postMessage({ op: "run", script: "a.remove()" }, "*")`,
      `document.adoptedStyleSheets = []`,
    ],
  },
  {
    name: "a frame's document with a sheet exchanged for one without",
    changes: [
      `frame.contentDocument.adoptedStyleSheets = adopt(frame.contentDocument, "p{color:red}")`,
      `frame.srcdoc = "<p>plain</p>"`,
    ],
  },
  {
    name: "sheets of a frame changed while its document waits to be sent after a snapshot",
    changes: [
      `frame.contentDocument.open(); frame.contentDocument.write("<style>p{color:red}</style><p>written");`,
      SNAPSHOT,
      `const { contentDocument: doc } = frame;
       doc.querySelector("style").sheet.insertRule("b{color:red}");
       doc.adoptedStyleSheets = adopt(doc, "p{color:blue}");`,
      `frame.contentDocument.close()`,
    ],
  },
  {
    name: "a component in a frame put in",
    changes: [
      `main.innerHTML = '<iframe srcdoc="<div></div><script>document.body.firstChild.attachShadow({ mode: &quot;open&quot; }).innerHTML = &quot;<p>one</p>&quot;</script>"></iframe>'`,
      `$("iframe").contentDocument.querySelector("div").shadowRoot.firstChild.textContent = "two"`,
    ],
  },
  {
    name: "a frame put in with a picture that is slow",
    changes: [
      `main.innerHTML = '<iframe srcdoc="<p>new</p><img src=/slow.png>"></iframe>'`,
      `$("iframe").contentDocument.querySelector("p").textContent = "changed"`,
    ],
  },
  {
    name: "a frame whose empty document was sent before its own, and the rules of a sheet in that",
    changes: [
      late("<style>i{color:green}</style>"),
      `const { contentDocument: doc } = $("iframe");
       doc.adoptedStyleSheets = adopt(doc, "p{color:blue} i{color:green}");`,
      `const { contentDocument: doc } = $("iframe");
       doc.adoptedStyleSheets[0].deleteRule(0);
       doc.querySelector("style").sheet.insertRule("b{color:red}");`,
    ],
  },
  {
    name: "a frame whose empty document was sent before its own, which waits for a picture",
    changes: [
      late("<img src=/slow.png>"),
      `$("iframe").contentDocument.querySelector("p").textContent = "changed"`,
    ],
  },
  {
    name: "a change made while a snapshot reads the page",
    html: "<b>taken out</b><p></p><input>",
    changes: [
      `Object.defineProperty($("input"), "value", { configurable: true, get() {
         delete this.value;
         $("b").remove(); $("p").append("put in");
         return this.value;
       } })`,
      SNAPSHOT,
    ],
  },
  {
    name: "a picture of a sprite exchanged for another",
    html: '<svg><use xlink:href="#one"/></svg><svg><use/></svg>',
    changes: [
      `for (const use of main.querySelectorAll("use"))
         use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#two");`,
    ],
  },
  {
    name: "a script in a shadow root",
    changes: [`host.shadowRoot.append(document.createElement("script"))`],
  },
  {
    name: "a frame changed after a snapshot of the page",
    changes: [SNAPSHOT, `frame.contentDocument.body.append("added")`],
  },
  {
    name: "a frame's document written anew by a script",
    changes: [
      `const { contentDocument: doc } = frame;
       doc.open(); doc.write("<p>written</p><input><input>"); doc.close();`,
      `const input = frame.contentDocument.querySelector("input"); input.value = "set";
       // As a person types: no script sets the value.
       input.nextSibling.setRangeText("typed"); input.nextSibling.dispatchEvent(new Event("input", { bubbles: true }));`,
    ],
  },
  {
    name: "a frame put in with its document",
    changes: [`main.innerHTML = '<iframe srcdoc="<p>new</p>"></iframe>'`],
  },
  {
    name: "another document in a frame after snapshots of the page",
    changes: [SNAPSHOT, SNAPSHOT, `frame.srcdoc = "<p>another</p>"`],
  },
  {
    name: "a frame of another site changed right after snapshots of the page",
    changes: [SNAPSHOT, SNAPSHOT, `cross.contentWindow.postMessage({ op: "mutate", n: 5 }, "*")`],
  },
  {
    name: "a frame moved, with and without loading its document again",
    changes: [
      `host.before(frame)`,
      `document.body.moveBefore(frame, null); document.body.moveBefore(cross, null);`,
    ],
  },
  {
    name: "a frame's own functions, over a snapshot of the page and in another document",
    changes: [
      `globalThis.setterOf = () => Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLInputElement.prototype, "value").set;
       globalThis.setter = setterOf();`,
      SNAPSHOT,
      `if (setterOf() !== setter) throw new Error("exchanged"); frame.srcdoc = "<p>another</p>";`,
      `const { CSSStyleSheet, Function: Own } = frame.contentWindow;
       if (!(CSSStyleSheet.prototype.insertRule instanceof Own)) throw new Error("of the document before");`,
    ],
  },
  {
    name: "frames put where nothing shows them, and back",
    html: "<textarea></textarea><iframe></iframe>",
    changes: [
      `$("textarea").append($("iframe")); $("textarea").moveBefore(cross, null);`,
      SNAPSHOT,
      `$("iframe").srcdoc = "<p>shown</p>"; cross.contentWindow.postMessage({ op: "mutate", n: 5 }, "*");`,
      `main.append($("iframe")); document.body.moveBefore(cross, null);`,
    ],
  },
  {
    name: "something put in a frame's element, beside its document",
    changes: [`frame.append(document.createElement("p"))`],
  },
  {
    name: "something put in a textarea, and taken out",
    html: "<b>text</b>",
    changes: [
      `const area = document.createElement("textarea"); area.append($("b")); main.append(area);`,
      `main.append($("textarea b"))`,
    ],
  },
  {
    name: "a place scrolled to under what a rule made taller",
    html:
      '<style>p{color:red}</style><div style="height:60px;overflow:auto"><p>1</p>' +
      '<b style="display:block;height:400px"></b></div>',
    changes: [`$("style").sheet.insertRule("p{height:200px}", 0)`, `$("div").scrollTop = 250`],
  },
  {
    name: "three things scrolled at once",
    html: '<div style="height:9px;overflow:auto"><p>1</p></div>'.repeat(3),
    changes: [`for (const div of main.children) div.scrollTop = 5;`],
  },
  {
    name: "fields emptied and unticked that have a default",
    html:
      '<input value="default"><input type="checkbox" checked><textarea>default</textarea>' +
      "<select><option>one</option></select>",
    changes: [
      `$("input").value = $("textarea").value = ""; $("[checked]").checked = false; $("select").selectedIndex = -1;`,
    ],
  },
  {
    name: "a default changed under what was typed",
    html: '<input><input type="checkbox"><textarea></textarea>',
    changes: [
      `$("input").value = $("textarea").value = "typed"; $("[type]").checked = true; $("[type]").checked = false;`,
      `$("input").setAttribute("value", "default"); $("textarea").textContent = "default"; $("[type]").setAttribute("checked", "");`,
    ],
  },
  {
    name: "a field set again to what it was before it was away, and before it was of another type",
    html: "<input><input>",
    changes: [
      `for (const input of main.children) input.value = "typed"`,
      `globalThis.away = $("input"); away.remove(); $("input").type = "number";`,
      `away.value = "other"; $("input").type = "text";`,
      `main.prepend(away)`,
      `for (const input of main.children) input.value = "typed"`,
    ],
  },
  {
    name: "a form reset",
    html: "<form><input></form>",
    changes: [`$("input").value = "typed"`, `$("form").reset()`],
  },
  {
    name: "a form reset in a shadow root",
    changes: [
      `host.shadowRoot.innerHTML = '<form><input value="default"></form>'`,
      `host.shadowRoot.querySelector("input").value = "typed"`,
      `host.shadowRoot.querySelector("form").reset()`,
    ],
  },
  {
    name: "a reset of something that is no form",
    changes: [`for (const on of [window, document, main]) on.dispatchEvent(new Event("reset"))`],
  },
  {
    name: "a box ticked by a setter from before the page was loaded",
    html: '<input type="checkbox">',
    changes: [`setChecked.call($("input"), true)`],
  },
  {
    name: "a field set again to what it was before a reset and a snapshot",
    html: "<form><input></form>",
    changes: [
      `$("input").value = "typed"`,
      `$("form").reset()`,
      SNAPSHOT,
      `$("input").value = "typed"`,
    ],
  },
  {
    name: "an option chosen by a script",
    html: '<select><option>one</option><optgroup label="g"><option>two</option></optgroup></select>',
    changes: [`$("optgroup option").selected = true`],
  },
  {
    name: "two options chosen, and one of two with the same value",
    html:
      "<select multiple><option>one</option><option>two</option><option>three</option></select>" +
      '<select><option value="">one</option><option value="">two</option></select>',
    changes: [
      `$("option").selected = $("option + option").selected = true;`,
      `$("select + select").selectedIndex = 1`,
    ],
  },
  {
    name: "an option chosen and then taken out, also of a group",
    html:
      "<select><option>one</option><option>two</option><option>three</option></select>" +
      '<select><optgroup label="g"><option>one</option><option>two</option><option>three</option></optgroup></select>',
    changes: [
      `for (const select of main.children) select.value = "three"`,
      `for (const two of main.querySelectorAll("option + option:not(:last-child)")) { two.selected = true; two.remove(); }`,
    ],
  },
  {
    name: "an option that is no longer the default",
    html: "<select><option>one</option><option selected>two</option></select>",
    changes: [
      `$("select").append(new Option("three"))`,
      `$("[selected]").removeAttribute("selected")`,
    ],
  },
  {
    name: "a select in a select",
    html: "<select><option>one</option></select>",
    changes: [
      `const inner = document.createElement("select"); inner.append(new Option("two")); $("select").append(inner);`,
      `$("select").selectedIndex = -1`,
    ],
  },
  {
    name: "a select showing none again, after losing an option",
    html: "<select><option>one</option><option>two</option></select>",
    changes: [
      `$("select").selectedIndex = -1`,
      `$("option").remove(); $("select").selectedIndex = -1`,
    ],
  },
  {
    name: "a choice in one of two forms with the same names",
    html: '<form><input type="radio" name="a"></form><form><input type="radio" name="a"></form>',
    changes: [`$("form input").checked = true`, `$("form + form input").checked = true`],
  },
  {
    name: "one choice and then another in a shadow root",
    changes: [
      `host.shadowRoot.innerHTML = '<input type="radio" name="a"><input type="radio" name="a">'`,
      `host.shadowRoot.lastChild.checked = true`,
      `host.shadowRoot.firstChild.checked = true`,
    ],
  },
  {
    name: "a stylesheet that comes later than its link",
    changes: [`main.innerHTML = ${JSON.stringify(sheet("red"))}`],
  },
  {
    name: "a link pointed to another stylesheet",
    html: sheet("red"),
    changes: [`$("link").href = "/sheet.css?color=blue"`],
  },
  {
    name: "a link pointed to a stylesheet that is not there",
    html: sheet("red"),
    changes: [`$("link").href = "/none.css"`],
  },
  {
    name: "a link pointed to a stylesheet whose connection breaks",
    html: sheet("red"),
    changes: [`$("link").href = "/lost.css"`],
  },
  {
    name: "a stylesheet switched off",
    html: sheet("red"),
    changes: [`$("link").disabled = true`],
  },
  {
    name: "a stylesheet switched off, on, and with another off before a snapshot and on after it",
    html: sheet("red") + sheet("blue"),
    changes: [
      `$("link").disabled = true`,
      `$("link").disabled = false; $("link + link").disabled = true;`,
      SNAPSHOT,
      `$("link + link").disabled = false`,
    ],
  },
  {
    name: "a link that becomes one to a stylesheet, and another that no longer is",
    html: '<link rel="preload" as="style" href="/sheet.css?color=red">' + sheet("blue"),
    changes: [`$("link").rel = "stylesheet"; $("link + link").rel = "alternate";`],
  },
  {
    name: "a stylesheet that imports another",
    changes: [
      `const style = document.createElement("style");
       style.textContent = '@import url("/sheet.css?color=red");b{color:red}'; main.append(style);`,
      SNAPSHOT,
      `$("style").append('i{color:red}')`,
    ],
  },
  {
    name: "a stylesheet that imports another in a shadow root, and in a frame",
    changes: [
      `host.shadowRoot.innerHTML = '<style>@import url("/sheet.css?color=red");</style><p>in the root</p>';
       frame.srcdoc = '<style>@import url("/sheet.css?color=red");</style><p>in the frame</p>';`,
    ],
  },
];

async function cases(tab: RecordedTab, harness: ReplayHarness, url: string): Promise<string> {
  await tab.navigate(url);
  const follower = new Follower(tab, harness, "case");
  const run = (script: string) =>
    tab.evaluate(`(async () => {
      const $ = (selector) => document.querySelector("main " + selector);
      const main = document.querySelector("main");
      const [host, frame, cross] = ["host", "frame", "cross"].map((id) => document.getElementById(id));
      const until = async (there) => { while (!there()) await new Promise((done) => setTimeout(done, 5)); };
      // What the change before put in a frame.
      await until(() => [...document.querySelectorAll("iframe[srcdoc]")].every(({ contentDocument: doc }) =>
        doc.URL === "about:srcdoc" ? doc.readyState !== "loading" : doc.URL !== "about:blank"));
      ${script}
    })()`);
  await follower.checkpoint("content of a shadow root from before the first snapshot");
  for (const { name, html = "", changes } of CASES) {
    await run(
      `main.innerHTML = ${JSON.stringify(html)}; host.shadowRoot.innerHTML = "<p>in the root</p>";`,
    );
    for (const change of changes) {
      await sleep(50);
      if (change === SNAPSHOT) await tab.pageSnapshot(0);
      else await run(change);
    }
    const thrown = await tab.evaluate<string[]>("errors.splice(0)");
    assert.deepEqual(thrown, [], `${name}: errors the page hears of`);
    await follower.checkpoint(name);
  }
  return `${CASES.length} cases`;
}

/** A whole conversation goes into the viewer's page in one piece, not node by node. */
async function wholeAdd(tab: RecordedTab, harness: ReplayHarness, url: string): Promise<string> {
  await tab.navigate(url);
  await tab.evaluate(`(() => {
    const thread = document.createElement("main");
    for (let turn = 0; turn < 50; turn++) {
      const row = document.createElement("div");
      row.innerHTML = "<p>turn <b>bold</b> text</p><ul><li>one</li><li>two</li></ul>";
      thread.append(row);
    }
    document.body.append(thread);
  })()`);
  const isWhole = (event: eventWithTime) =>
    event.type === EventType.IncrementalSnapshot &&
    event.data.source === IncrementalSource.Mutation &&
    event.data.adds.length > 500;
  await waitFor("the thread to be recorded", () => eventsOf(tab.messages).some(isWhole));
  const events = eventsOf(tab.messages);
  const at = events.findIndex(isWhole);
  const first = events.findIndex((event) => event.type === EventType.Meta);
  assert.equal(await harness.changes(events.slice(first, at + 1)), 1, "added piece by piece");
  return "a thread of 500 nodes: one change of the replayed page";
}

/** Neither frames and components that come and go nor snapshots leave anything in the page. */
async function comeAndGo(tab: RecordedTab, url: string): Promise<string> {
  await tab.navigate(url);
  const { sessionId } = tab.target;
  const count = async () => {
    await sleep(500);
    await tab.browser.send(sessionId, "HeapProfiler.collectGarbage", {});
    const counters = await tab.browser.send(sessionId, "Memory.getDOMCounters", {});
    return counters as Record<string, number>;
  };
  const counts = [await count()];
  await tab.evaluate(`(async () => {
    const main = document.querySelector("main");
    for (let i = 0; i < 20; i++) {
      main.innerHTML = '<iframe srcdoc="<p>frame</p>"></iframe><div></div>';
      main.lastChild.attachShadow({ mode: "open" }).innerHTML = "<p>root</p>".repeat(10);
      await new Promise((done) => setTimeout(done, 50));
      main.firstChild.srcdoc = "<p>another</p>";
      await new Promise((done) => setTimeout(done, 50));
    }
    main.replaceChildren();
  })()`);
  counts.push(await count());
  for (let i = 0; i < 20; i++) await tab.pageSnapshot(20);
  counts.push(await count());
  // The last of each may still be held.
  for (const [what, some] of Object.entries({ documents: 5, nodes: 100, jsEventListeners: 10 })) {
    const kept = counts.map((all) => all[what]!);
    assert(Math.max(...kept) < kept[0]! + some, `${what} are kept: ${kept.join(", ")}`);
  }
  return "frames, components and snapshots that come and go: nothing kept";
}

async function fuzz(
  tab: RecordedTab,
  harness: ReplayHarness,
  url: string,
  seed: number,
): Promise<string> {
  await tab.navigate(url);
  const follower = new Follower(tab, harness, `fuzz seed ${seed}`);
  let done = 0;
  for (let step = 0; step < OPS; step += 100) {
    done += await tab.evaluate<number>(`window.__fuzz(${seed * 1000 + step}, 100)`);
    // What the page changes right after a snapshot, while its frames are sent again.
    if (step % 300 === 200) await tab.pageSnapshot(0);
    if ((step + 100) % CHECKPOINT_EVERY === 0) await follower.checkpoint();
  }
  if (OPS % CHECKPOINT_EVERY !== 0) await follower.checkpoint();
  return `seed ${seed}: ${done} ops, ${follower.checkpoints} checkpoints`;
}

async function main(): Promise<void> {
  const server = await startFixtureServer();
  const tab = await openRecordedTab(chrome);
  const harness = await openReplayHarness(chrome);
  try {
    const only = process.env.LIVE_TREE_SEED;
    if (only === undefined) {
      console.log(await cases(tab, harness, `${server.origin}/cases?cross=${server.crossOrigin}`));
      console.log(
        await scripted(tab, harness, `${server.origin}/long?cross=${server.crossOrigin}`),
      );
      console.log(await wholeAdd(tab, harness, `${server.origin}/fuzz`));
      console.log(await comeAndGo(tab, `${server.origin}/cases?cross=${server.crossOrigin}`));
    }
    const seeds =
      only !== undefined
        ? [Number(only)]
        : [
            ...Array.from({ length: SEEDS }, (_, index) => index + 1),
            Math.floor(Math.random() * 1e6),
          ];
    for (const seed of seeds) {
      console.log(
        await fuzz(tab, harness, `${server.origin}/fuzz?cross=${server.crossOrigin}`, seed),
      );
    }
    console.log(`live tree accept: ${seeds.length} fuzz seeds x ${OPS} ops: no differences`);
  } finally {
    await harness.close();
    await tab.close();
    await server.close();
  }
}

await main();
