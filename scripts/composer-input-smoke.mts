// A real ProseMirror composer in one temporary Chrome, mirrored to a desktop and a phone viewer
// through the real recorder, replay and gateway input relay. Several messages go out in a row,
// typing on straight after each send: each must reach the page once, as the page's input rules
// made it, the field sync must never fail, and both the page's composer and the one here must end
// up empty. Then one message at a time, sent every way a person sends one (Enter typed at once, a
// soft keyboard's Return with no key event, the send button, Ctrl+Enter, a page that clears after a
// round trip, a Backspace or an autocorrect just after sending): nothing may stay in either one.
//
// Input acks run as the gateway runs them, and the viewer's inputlab is checked: every input
// acknowledged once and in order, none refused, the page's field hash matching the replay's at the
// end of each burst, and the ack's round trip. A slow link
// (scripts/lib/slow-link.mts: SMOKE_RTT_MS, SMOKE_JITTER_MS, SMOKE_STALL_RATE) can sit between
// the gateway and the viewers. "slow-page" has the page apply IME text 400 ms late; "textarea"
// checks that a burst's last value is in the stream before its ack; "paste" pastes 60 lines into
// the composer, whose box scrolls (as claude.ai's does), and checks that both boxes stay at the
// caret, at the end, while more is typed, and stay where they are scrolled by hand; "press-inside"
// presses a line of a draft scrolled up that way, which must not move it. "keyboard"
// (phone) opens an emulated soft keyboard over the composer at the bottom of the page, one that
// shrinks the visual viewport and one that shrinks the window (SMOKE_KEYBOARD=visual or window
// picks one), and checks that the caret and the composer stay above it while typing, with no new
// viewport sent and the mirror never inert. "voice" presses the page's mic button after typing,
// and the page types what it hears into the composer by itself: nothing but the person's presses
// may reach the page meanwhile, and its dictation must not be ended. "midedit" (run it over a slow
// link, SMOKE_RTT_MS=300) deletes, types, replaces and puts lines in the middle of the text in the
// composer, a textarea, an input and a plain editing host, and checks from screenshots that the
// viewer shows the result where the page then does before the page has it, and that nothing moves
// when the page's answer lands.
//
// "field-kinds" types into every kind of field a page has. In every run the page gets trusted keys
// and text only, and whole values only for the controls "field-kinds" sets.
// "lines" types line after line into a textarea: each must show at once, with the caret in sight.
// "after-enter" types on straight after Enter while the page clears its composer late: the text
// typed after Enter must end up in both composers, and the sent text never again. "undo" undoes and
// redoes, in an editor with a history of its own and without, and in a textarea. "remount" has the
// page mount a new composer in place of the one Enter sent from, as scripts/compose-e2e.mjs does:
// typing on after each send, the keys keep going to the composer, each message reaches the page as
// typed, and the mirror is not rebuilt. "breaks" (when named) types line after line into an editor
// whose Enter only breaks the line, as claude.ai's on a phone, by a key, by a keyboard that names none
// and between words of an IME; then into one whose Enter does now this and now that. "draft" (phone)
// has a draft of many lines over the soft keyboard. No run that only types and sends may rebuild the mirror (performance
// "mirror-rebuild"), and in each the field here is looked at in every frame (scripts/lib/typing-watch.mts):
// no typed text goes for a moment, no line shows that nobody typed.
// SMOKE_DEVICE=desktop|iphone|pixel picks the viewer device (Playwright's descriptors, on
// Chromium).
// Unless MIRROR_LIVE_TREE=0, the hub keeps the page's live tree, as the gateway does: hello says
// tree1, an editor's catch-up names its node and is answered with that node's subtree (or, once
// the page removed the node, the deltas the viewer lacks and caught-up), any other resync-req with
// the tab's state for this viewer alone; as on the gateway, each goes through the viewer's
// connection (viewerconn.ts), which holds one within a second of the last back. Each subtree must
// be at most 5 % of the whole snapshot's bytes; the runs report how many subtrees, catch-ups and
// rebuilds there were.
// MIRROR_LIVE_TREE_VERIFY=1 also checks the tree against the page after every run.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import {
  chromium,
  devices,
  type BrowserContextOptions,
  type CDPSession,
  type FrameLocator,
  type Page,
} from "playwright";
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
import { ViewerConn } from "../packages/gateway/src/ws/viewerconn";
import { serveViewer } from "./lib/viewer-server.mjs";
import { chromePath } from "./lib/chrome.mjs";
import { waitFor, watchdog } from "./lib/wait.mts";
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
import { watchTyping, type Allowance, type TypingWatch } from "./lib/typing-watch.mts";
import {
  coverageProblems,
  createAckHarness,
  percentile,
  readLabScript,
  type AckHarness,
} from "./lib/ack-harness.mts";
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Use limited-run.sh");
const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const editorBundle = (await fixture("prosemirror-composer.js")).replaceAll(
  "</script",
  "<\\/script",
);
const remoteHtml = (await fixture("composer.html")).replace(
  "<!-- prosemirror-composer.js -->",
  () => `<script>${editorBundle}</script>`,
);
const remoteUrl = "https://claude.ai/composer-input-fixture";
const { server, origin } = await serveViewer("Composer QA");
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
});
const wss = new WebSocketServer({ server, path: "/ws" });
const link = slowLinkConfig();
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
console.log(
  `composer-input: ${describeLink(link)}${
    device ? `, ${device}` : ""
  }, MIRROR_LIVE_TREE=${liveTree ? 1 : 0}`,
);
/** Per run with the live tree: subtree answers and their size against the whole snapshot. */
const treeRuns: Array<Record<string, unknown>> = [];
const sockets = new Set<{ raw: any; slow: SlowSocket; conn: ViewerConn }>();
const failures: string[] = [];
const timer = watchdog(480_000);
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
  /** And what it answers to input (`input-ack`) stays there. */
  holdAnswers(on: boolean): void;
  /** Every input message the viewer sent, in order. */
  sentInput: Up[];
  /** Has the page take a whole snapshot, as a viewport change does: the replay is rebuilt. */
  resnapshot(): void;
  /** In TYPING_RUNS. */
  watch: TypingWatch | null;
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
    hub: () => hub,
    sendCmd,
    pageText: () =>
      remote.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (active?.id === "plain") return (active as HTMLTextAreaElement).value;
        if (active?.closest("#composer")) {
          const view = (window as any).composerView;
          return view.state.doc.textBetween(0, view.state.doc.content.size, "\n", "\n") as string;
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
  let heldAnswers: Array<() => void> | null = null;
  const holdAnswers = (on: boolean) => {
    const late = heldAnswers ?? [];
    heldAnswers = on ? late : null;
    if (!on) for (const send of late) send();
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
    );
    const entry = { raw, slow: socket, conn };
    sockets.add(entry);
    acks.route("viewer", (down) => {
      if (heldAnswers === null) socket.send(JSON.stringify(down));
      else heldAnswers.push(() => socket.send(JSON.stringify(down)));
    });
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
      caps: liveTree ? [CAP_LIVE_TREE] : [],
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
    if (body === rounds)
      await remote.evaluate((text) => {
        const { composerView: view } = window as any;
        view.dispatch(view.state.tr.insertText(text));
      }, DRAFT);
    await page.goto(origin + "/?sid=client-1&inputlab=1");
    await page.waitForFunction(
      () => document.querySelector("#mirror-host")?.getAttribute("data-input-ready") === "true",
    );
    const mirrored = page.frameLocator("#mirror-host iframe");
    await mirrored.locator("#composer").waitFor();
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
    remote.on("pageerror", (error) => assert.fail(`${label} ${body.name}: ${error.stack}`));
    const selector = body === lines ? "#plain" : "#composer";
    const watch = TYPING_RUNS.has(body)
      ? await watchTyping(page, remote, { link, selector })
      : null;
    let failed: unknown = null;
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
      holdAnswers,
      sentInput,
      resnapshot: () => hub.requestSnapshot("viewport"),
      watch,
    }).catch((error: unknown) => void (failed = error));
    // What a person saw while they typed says more than how it ended.
    const seen = (await watch?.faults()) ?? [];
    for (const fault of seen) console.log(`${label} ${body.name} watched: ${fault}`);
    if (failed !== null && seen.length > 0) console.error(failed);
    assert.deepEqual(seen.slice(0, 8), [], `${label} ${body.name}: seen in the field while typing`);
    if (failed !== null) throw failed;
    await checkAcks(label, body.name, page, acks);
    await checkTrusted(label, body.name, remote, sentInput);
    const rebuilds = await rebuildCount(page);
    // Typing never rebuilds the mirror (focus, caret, composition and keyboard would go with it).
    if (TYPING_RUNS.has(body))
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
        // The verify snapshot is decided by the next event or its settle timer.
        await waitFor(
          `${label} ${body.name}: a verify snapshot`,
          () =>
            pageSyncMetrics.verify.mismatch + pageSyncMetrics.verify.match > before || undefined,
          { timeoutMs: 15_000, pollMs: 50 },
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
      assert.ok(
        LONG_DRAFTS.has(body) || tree.subtreeBytes.every((bytes) => bytes <= tree.fullBytes * 0.05),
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

/** What the composer holds in "rounds" before the viewer opens the page. */
const DRAFT = "a draft from before";

/** Several messages in a row, typing on straight after each send; both sides show each of them. */
async function rounds(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type, compose, hold, holdAnswers } = mirror;
  // null: Shift+Enter; "\b": Backspace.
  const rounds: Array<{ parts: Array<string | [string, string] | null>; expected: string }> = [
    { parts: ["first message goes out once"], expected: "first message goes out once" },
    { parts: ["second -- with a dash"], expected: "second — with a dash" },
    { parts: ["**bold** then more"], expected: "bold then more" },
    { parts: ["pinyin ", ["nihao", "你好"], " done"], expected: "pinyin 你好 done" },
    { parts: ["fifth straight after"], expected: "fifth straight after" },
    { parts: ["line", null, ["nihao", "你好"]], expected: "line\n你好" },
    { parts: ["one", null, "x", "\b", "two"], expected: "one\ntwo" },
  ];
  // First the draft that was there before the copy was made: its nodes here are the page's own, and
  // gone from here by the time the page takes them out and shows the message, which is one change.
  const expected = [DRAFT];
  // Its answer to the first Enter can be behind that change: only the field here tells what that did.
  if (!softKeyboard) holdAnswers(true);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(600);
  // A round trip before the page takes its placeholder away, none stands under what was typed.
  const placeholder = () =>
    mirrored
      .locator("#composer p")
      .first()
      .evaluate((line) => getComputedStyle(line, "::before").content);
  await waitFor("the placeholder", async () => (await placeholder()) !== "none" || undefined, {
    timeoutMs: 5_000,
    pollMs: 50,
  });
  // Emptied here and by the page, the line has one break that keeps it open.
  assert.equal(await mirrored.locator("#composer br").count(), 1, `${label}: an empty line is two`);
  hold(true);
  await type("f");
  assert.equal(await placeholder(), "none", `${label}: the placeholder stands with what was typed`);
  assert.equal(
    await mirrored.locator("#composer").textContent(),
    "f",
    `${label}: the text is back`,
  );
  holdAnswers(false);
  await page.keyboard.press("Backspace");
  assert.notEqual(await placeholder(), "none", `${label}: an empty composer has no placeholder`);
  hold(false);
  for (const [index, round] of rounds.entries()) {
    for (const part of round.parts)
      await (part === null
        ? page.keyboard.press("Shift+Enter")
        : part === "\b"
          ? page.keyboard.press("Backspace")
          : typeof part === "string"
            ? type(part)
            : compose(part[0], part[1]));
    if (index === 0) {
      // The page takes its placeholder class off once there is text; the replay must follow
      // while the field is still focused, or the placeholder shows over the typed text.
      await settled(page, 5_000, { strict: true });
      const classes = await mirrored
        .locator("#composer p")
        .first()
        .evaluate((paragraph) => paragraph.className);
      assert.ok(
        !/\bis-empty\b/.test(classes),
        `${label}: the placeholder class stayed on the typed paragraph here ("${classes}")`,
      );
    }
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
  const shown = await mirrored.locator("p.sent").allTextContents();
  assert.deepEqual(shown, sent, `${label}: not every message sent is shown here`);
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
  const { label, softKeyboard, page, remote, mirrored, type, compose, cdp, watch, hold } = mirror;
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
    allows?: Allowance;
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
      afterSend: () => lateWord(),
    },
    {
      name: "send button with a word still composing, cleared at once",
      text: ["hello "],
      expected: "hello wor",
      how: "button",
      clearDelay: null,
      beforeSend: () => setComposition("wor"),
      afterSend: () => lateWord(),
    },
    // Autocorrect replacing a word just after the send button took the message.
    {
      name: "autocorrect after the send button",
      text: ["see teh"],
      expected: "see teh",
      how: "button",
      clearDelay: 300,
      afterSend: () => replaceWord("teh", "the", 150),
      allows: {
        why: "the correction is the person's, and only the page knows that the text is gone",
        texts: ["see the"],
      },
    },
    // The press is late, as when some of it was lost on its way: the page has the text still at first.
    {
      name: "autocorrect after a send button that comes late",
      text: ["read teh"],
      expected: "read teh",
      how: "button",
      clearDelay: 300,
      // The page has all of the text by then.
      pause: 500,
      beforeSend: async () => hold(true),
      afterSend: async () => {
        await replaceWord("teh", "the", 150);
        await page.waitForTimeout(430);
        hold(false);
      },
      allows: {
        why: "the correction is the person's, and only the page knows that the text is gone",
        texts: ["read the"],
      },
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
  const lateWord = async () => {
    await page.waitForTimeout(150);
    await cdp.send("Input.insertText", { text: "world" });
  };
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
    const typingHere = await mirrored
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
    const goOn = async () => {
      await scenario.afterSend?.();
      await page.waitForTimeout(3_500);
    };
    await (scenario.allows ? watch!.allow(scenario.allows, goOn) : goOn());
    const sent = await remote.evaluate(
      (from) => ((window as any).sentMessages as string[]).slice(from),
      before,
    );
    const pageText = await remote.evaluate(
      () => (window as any).composerView.state.doc.textContent as string,
    );
    const here = (await mirrored.locator("#composer").textContent()) ?? "";
    const changes = await page.evaluate(() => {
      return (window as any).__mirrorInputLab.hybrid.lab.changes.splice(0) as string[];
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
    // Enter once the page has applied what was typed (a person reads before sending), be it that the link
    // stalled as well (up to 600 ms).
    await page.waitForTimeout(1_200 + index * 300);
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
    return (window as any).__mirrorInputLab.hybrid.lab.changes as string[];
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
    // Between two lines, or after the last one, a caret has no box of its own.
    const line = selection.focusNode.childNodes[selection.focusOffset - 1];
    const rect = at.getClientRects()[0] ?? line?.getBoundingClientRect?.();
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
/** The replay's composer box. */
const replayBox = (page: Page) =>
  page.evaluate(
    `(${COMPOSER_BOX})(document.querySelector("#mirror-host iframe").contentDocument)`,
  ) as Promise<ComposerBox>;

/**
 * A long paste into a composer whose box scrolls past a height, as claude.ai's does (and, like
 * it, an editor that leaves keeping the caret in view to the browser): 60 lines with Ctrl/Cmd+V
 * on a desktop, or as a phone keyboard's clipboard puts them in (inserted text). Both the page's
 * box and the one here must show the end of the text, where the caret is, and stay there over
 * several seconds and while more is typed after pauses, never back at the start. Scrolled to the
 * start by hand, the box stays there on both until the next key, which brings the caret back.
 */
async function paste(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, type, sentInput } = mirror;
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
      // Over a link that stalls, Chrome's caret after a multi-line insert on a phone can stay some
      // lines short on the page (the record's known gaps); what is typed next is checked.
      if ((link.lossRate > 0 || link.stallRate > 0) && there.fromEnd !== 0)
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
  // On the way there it went nowhere else: some lines up, where Chrome leaves it here at first.
  const walked = sentInput.filter((message) => message.t === "key" && message.key === "ArrowLeft");
  assert.equal(walked.length, 0, `${label} paste: the page's caret was taken back into the text`);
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

/**
 * In a draft longer than its box, scrolled up by hand, a line in sight is pressed, far from the caret,
 * and typed on. The arrows that take the page's caret there pass lines out of sight, and its box shows
 * them: it must go back to where the person has it, the one here must not move at all, and what is
 * typed goes into that line.
 */
async function pressInside({ label, softKeyboard, page, remote, type }: Mirror): Promise<void> {
  for (let line = 0; line < 24; line++) {
    if (line > 0) await page.keyboard.press("Shift+Enter");
    await type(`r${line}`, 10);
  }
  await settled(page, 15_000, { strict: true, after: 1_500 });
  const box = await page.evaluate(() => {
    const frame = document.querySelector("#mirror-host iframe") as HTMLIFrameElement;
    const box = frame.contentDocument!.querySelector("#scroller")!;
    // By a finger or a wheel: a scroll of the replay's own box.
    box.scrollTop = 120;
    const tops: number[] = ((window as any).__boxTops = []);
    box.addEventListener("scroll", () => tops.push(Math.round(box.scrollTop)));
    const [outer, inner] = [frame.getBoundingClientRect(), box.getBoundingClientRect()];
    return {
      x: outer.left + inner.left + inner.width / 2,
      y: outer.top + inner.top + inner.height / 2,
    };
  });
  await page.waitForTimeout(1_000 + link.rttMs * 2);
  assert.equal((await pageBox(remote)).top, 120, `${label}: the page's box did not follow`);
  if (softKeyboard) await page.touchscreen.tap(box.x, box.y);
  else await page.mouse.click(box.x, box.y);
  await settled(page, 15_000, { strict: true, after: 1_000 });
  await type("?");
  await settled(page, 15_000, { strict: true, after: 1_000 });
  const [there, here] = await Promise.all([pageBox(remote), replayBox(page)]);
  const tops = (await page.evaluate(() => (window as any).__boxTops)) as number[];
  const line = (await pageText(remote, "#composer")).split("\n").findIndex((l) => l.endsWith("?"));
  const result = JSON.stringify({ page: there, replay: here, tops, line });
  console.log(`press-inside ${label} ${result}`);
  assert.deepEqual(
    tops.filter((top) => top !== 120),
    [],
    `${label}: the box here jumped as a line in it was pressed (${result})`,
  );
  assert.ok(
    there.top === 120 && there.caretSeen && here.caretSeen,
    `${label}: the page's box is not where the person has it (${result})`,
  );
  assert.ok(line >= 6 && line <= 12, `${label}: typed into another line than pressed (${result})`);
}

/**
 * Typing on straight after Enter while the page clears its composer late, after some or all of
 * what was typed after Enter has reached it: the page's clear wins over the sent text, but what
 * was typed after Enter is kept and ends up in both composers, and the sent text never comes back.
 * What the page clears by itself, after a press on a control that sends nothing, does not either.
 */
async function afterEnter({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  const cases = [
    { name: "cleared at once", clearDelay: 0, first: "first at once", next: "then more" },
    { name: "cleared after 800 ms", clearDelay: 800, first: "first late", next: "typed on" },
    { name: "cleared after 1.5 s", clearDelay: 1_500, first: "first later", next: "kept text" },
  ];
  const problems: string[] = [];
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
    const lab = await page.evaluate(() => ({ ...(window as any).__mirrorInputLab.hybrid.lab }));
    const result = { label, case: scenario.name, sent, pageText, here, lab };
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
  // A control that sends nothing, and the page's own clear a while after: that empties both.
  await type("Hello");
  await page.waitForTimeout(1_000 + link.rttMs * 4);
  await mirrored.locator("#mute").click();
  await mirrored.locator("#composer").click();
  await page.waitForTimeout(400);
  await type(" there");
  await page.waitForTimeout(1_000 + link.rttMs * 4);
  const typed = await remote.evaluate(() => {
    const view = (window as any).composerView;
    const text = view.state.doc.textContent as string;
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
    return text;
  });
  await page.waitForTimeout(2_500 + link.rttMs * 4);
  await type("next");
  await page.waitForTimeout(2_500 + link.rttMs * 4);
  const left = [
    typed,
    await remote.evaluate(() => (window as any).composerView.state.doc.textContent as string),
    await mirrored.locator("#composer").textContent(),
  ];
  if (JSON.stringify(left) !== JSON.stringify(["Hello there", "next", "next"]))
    problems.push(`${label}, cleared by the page: ${JSON.stringify(left)}`);
  textCheck.deepEqual(problems, [], `${label}: text typed after Enter was not kept`);
}

/**
 * An editor whose Enter only breaks the line, as claude.ai's on a phone: in a line of its own ("split")
 * or by a <br>. What Enter does only the page knows, and the first one tells: whatever is pressed, and
 * however fast one types on, no text goes and no line shows that nobody typed (typing-watch.mts).
 */
type EnterBy = "key" | "soft" | "ime";
const breaks = (by: EnterBy, kind: "split" | "br") =>
  Object.defineProperty(
    async (mirror: Mirror) => {
      const { label, softKeyboard, page, remote, mirrored, type, compose, cdp, watch } = mirror;
      await remote.evaluate((kind) => {
        const { composerView: view } = window as any;
        view.setProps({
          handleKeyDown(_view: unknown, event: KeyboardEvent) {
            if (event.key !== "Enter" || event.shiftKey) return false;
            if ((window as any).enterSends) {
              // At once, or a moment later.
              if (kind === "br") document.getElementById("send")!.click();
              else {
                (window as any).sentMessages.push(view.state.doc.textContent);
                view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
              }
              return true;
            }
            const { tr, schema, selection } = view.state;
            if (kind === "split") tr.deleteSelection().split(selection.from);
            else tr.replaceSelectionWith(schema.nodes.hard_break.create());
            view.dispatch(tr.scrollIntoView());
            return true;
          },
        });
      }, kind);
      // Before the caret, and after it.
      let [text, below] = ["", ""];
      let said = 0;
      const words: Array<[string, string]> = [
        ["nihao", "你好"],
        ["jintian", "今天"],
        ["xianzai", "现在"],
      ];
      const say = async (letters: string) => {
        const [pinyin, word] = words[said++ % words.length]!;
        await (by === "ime" ? compose(pinyin, word) : type(letters));
        text += by === "ime" ? word : letters;
      };
      const enter = async () => {
        if (by === "soft") {
          // The Return of a keyboard that names none of its keys.
          const unnamed = { key: "Unidentified", windowsVirtualKeyCode: 229 };
          const commands = ["insertNewline"];
          await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...unnamed, commands });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...unnamed });
        } else await page.keyboard.press("Enter");
      };
      const breakLine = async () => {
        await enter();
        text += "\n";
      };
      const backspace = async () => {
        await page.keyboard.press("Backspace");
        text = text.slice(0, -1);
      };
      const read = () => page.waitForTimeout(600 + link.rttMs * 2);
      // One Enter, and nothing for a while after it.
      await say("hello");
      await read();
      await breakLine();
      await read();
      // Typed on at once, before the page has it.
      await say("second");
      await breakLine();
      await say("third");
      await breakLine();
      await breakLine();
      await say("after two");
      // A line taken back, and the draft grows past what its box shows.
      await breakLine();
      await backspace();
      await say(" on");
      for (const line of ["five", "six", "seven", "eighth"]) {
        await breakLine();
        await say(line);
      }
      // Up to the end of the line above, which is shorter, and a line put in there.
      await page.keyboard.press("ArrowUp");
      [text, below] = [text.slice(0, text.lastIndexOf("\n")), text.slice(text.lastIndexOf("\n"))];
      await page.waitForTimeout(100);
      await breakLine();
      await say("between");
      await read();
      await page.keyboard.press("Control+End");
      [text, below] = [text + below, ""];
      await breakLine();
      await read();
      const sent = [text];
      await (softKeyboard ? mirrored.locator("#send").tap() : mirrored.locator("#send").click());
      text = "";
      await read();
      // A tap takes the focus here.
      if (softKeyboard) await mirrored.locator("#composer").tap();
      // In an empty field, where ProseMirror keeps an image before a <br>.
      for (let count = 0; count < 2; count++) {
        await breakLine();
        await read();
        await backspace();
      }
      // A line put above another keeps such an image. Beside what is typed there, no arrow stops at it.
      await say("below");
      await read();
      await page.keyboard.press("Home");
      await breakLine();
      await page.keyboard.press("ArrowUp");
      await read();
      await type("c", 60);
      await page.keyboard.press("Home");
      await type("ab", 60);
      await page.keyboard.press("ArrowRight");
      await type("d", 60);
      await read();
      const stepped = await pageText(remote, "#composer");
      textCheck.equal(
        stepped,
        `abcd\n${text.trim()}`,
        `${label}: an arrow beside the image (${by}, ${kind})`,
      );
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Backspace");
      text = "";
      await read();
      await say("a message");
      await read();
      // The page's Enter sends from now on, and one types on without a pause.
      await remote.evaluate(() => ((window as any).enterSends = true));
      const why = "what Enter does has changed, which only the page knows";
      await watch!.allow({ why, isGuess: true }, async () => {
        await enter();
        sent.push(text);
        text = "";
        for (const word of ["typed", " on", " at", " once"]) await say(word);
        await read();
      });
      await remote.evaluate(() => ((window as any).enterSends = false));
      await watch!.allow({ why, isGuess: true }, async () => {
        await breakLine();
        for (const word of ["and", " the", " next"]) await say(word);
        await read();
      });
      await settled(page, 15_000, { strict: true, after: 1_500 });
      const result = {
        sent: await remote.evaluate(() => (window as any).sentMessages as string[]),
        page: await pageText(remote, "#composer"),
        here: await page.evaluate(
          () => (window as any).__mirrorInputLab.hybrid.local()?.text as string,
        ),
      };
      console.log(`breaks ${JSON.stringify({ label, by, kind, ...result })}`);
      const what = `${label}: what was typed into an editor whose Enter breaks the line (${by}, ${kind})`;
      textCheck.deepEqual(result, { sent, page: text, here: text }, what);
    },
    "name",
    { value: `breaks-${by}-${kind}` },
  );

/**
 * A page that mounts a new composer in place of the one Enter sent from and focuses it, while a
 * reply streams in (scripts/compose-e2e.mjs has the same page through the deployed stack). Typing
 * on straight after each send, every message must reach the page as typed, the keys must keep
 * going to the composer (in the replay's frame too), and the mirror must never be rebuilt.
 */
async function remount(mirror: Mirror): Promise<void> {
  const { label, page, remote, mirrored, type, watch } = mirror;
  await remote.evaluate(() => ((window as any).remountOnSend = true));
  await mirrored.locator("#composer").click();
  await page.waitForTimeout(500);
  const before = await remote.evaluate(() => (window as any).sentMessages.length as number);
  const rebuildsBefore = await rebuildCount(page);
  // Each animation frame: where the keys would go, and whether the replay's frame was replaced.
  await page.evaluate(FOCUS_TRAIL);
  const expected: string[] = [];
  const talk = async () => {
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
  };
  try {
    const why = "a composer that the page has mounted anew shows what is typed as the page has it";
    await watch!.allow({ why, isBehind: true }, talk);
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
  console.log(`remount ${JSON.stringify({ label, sent, lost, frames, rebuilds })}`);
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
    if (document.activeElement !== frame || inner?.id !== "composer")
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
 * Every character reaches the page's fields as trusted input, never by execCommand or an untrusted
 * event, and no text field gets a whole `value`.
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
    values,
    ...page,
    untrusted: page.untrusted.length,
  };
  console.log(`trusted ${JSON.stringify(result)}`);
  // field-kinds edits controls as well, and counts these itself.
  if (name !== "fieldKinds")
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
async function slashMenu({ label, page, remote, mirrored, type, watch }: Mirror): Promise<void> {
  const settle = () => settled(page, 10_000, { before: 400, after: 300 + link.rttMs * 2 });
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
  const here = async () => (await mirrored.locator("#composer").textContent()) ?? "";
  // Only the page's copy has what the menu put there, where its nodes are none that the replay knows. It
  // is sent once a second at most, and later where a packet is lost, but it comes by itself.
  const why = "what a menu put into the page's editor shows with the page's copy of that";
  await watch!.allow({ why, texts: ["/", "/x"] }, async () => {
    await type("x");
    await settle();
    for (const end = Date.now() + 5_000; Date.now() < end && (await here()) !== "beta x";)
      await page.waitForTimeout(50);
  });
  const result = {
    label,
    active,
    keys: await remote.evaluate(() => (window as any).slashMenu.keys as string[]),
    picked,
    pageText: await remote.evaluate(
      () => (window as any).composerView.state.doc.textContent as string,
    ),
    here: await here(),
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

/** Bursts into a plain textarea: the stream carries each burst's last value before its ack. */
async function textarea({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  await mirrored.locator("#plain").click();
  await page.waitForTimeout(300);
  const typed: string[] = [];
  const bursts = ["first burst", " and a second", " then a third, with a comma", "\n", "a line"];
  for (const burst of bursts) {
    if (burst === "\n") await page.keyboard.press("Enter");
    else await type(burst, 15);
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

/**
 * Line after line into a plain textarea without a pause: each shows as it is typed, a round trip before
 * the page has it, and that the caret is in, the last one, is in sight; also once the page has put a dash
 * for two hyphens, and the text was written anew.
 */
async function lines({ label, page, remote, mirrored, type }: Mirror): Promise<void> {
  const plain = mirrored.locator("#plain");
  await plain.click();
  await page.waitForTimeout(300);
  await remote.evaluate(() => {
    const area = document.getElementById("plain") as HTMLTextAreaElement;
    area.addEventListener("input", () => {
      if (!area.value.includes("--")) return;
      area.value = area.value.replace("--", "—");
      area.setSelectionRange(area.value.length, area.value.length);
    });
  });
  let typed = "";
  const check = async (what: string) => {
    const { text, below } = await plain.evaluate((area: HTMLTextAreaElement) => ({
      text: area.value,
      below: Math.round(area.scrollHeight - area.clientHeight - area.scrollTop),
    }));
    textCheck.equal(text, typed, `${label}: the textarea here ${what}`);
    // Its padding may be out of it.
    assert.ok(below < 10, `${label}: the caret is ${below} px under the textarea ${what}`);
  };
  for (let line = 0; line < 6; line++) {
    if (line > 0) await page.keyboard.press("Enter");
    await type(`line ${line}`, 70);
    typed += `${line > 0 ? "\n" : ""}line ${line}`;
    await check(`while line ${line} is typed`);
  }
  await type(" --", 70);
  typed += " —";
  await page.waitForTimeout(1_000 + link.rttMs * 4);
  await check("after the page wrote it anew");
  const value = await remote.evaluate(
    () => (document.getElementById("plain") as HTMLTextAreaElement).value,
  );
  assert.equal(value, typed, `${label}: the textarea did not get what was typed`);
  console.log(`${label}: a plain textarea shows its lines as they are typed, and stays at them.`);
}

/** The ack checks for one run. */
async function checkAcks(label: string, name: string, page: Page, acks: AckHarness) {
  // The last answer may be on its way still, behind a stall; one that never comes is told below.
  await settled(page, 5_000, { before: 500, after: 0 });
  await acks.settle();
  const report = await page.evaluate(readLabScript, "composer");
  const finals = report.settled.filter((settled) => settled.final);
  const compared = finals.filter((settled) => settled.localHash !== undefined && settled.edit);
  const matched = compared.filter((settled) => settled.localHash === settled.edit!.hash).length;
  // From the last key into a field to its echo window closing, as the viewer's echo filter saw it.
  const windowMs = report.windows.map((closed) => closed.ms);
  const fences = acks.scheduler()?.fenceCount() ?? 0;
  const result = {
    label,
    run: name,
    link: describeLink(link),
    stamped: report.stamped,
    acks: acks.sent.length,
    fences,
    finals: finals.length,
    fencesPerBurst: finals.length === 0 ? null : Number((fences / finals.length).toFixed(2)),
    maxAckBytes: Math.max(0, ...acks.sent.map((entry) => entry.bytes)),
    maxAckDeflated: Math.max(0, ...acks.sent.map((entry) => entry.deflated)),
    pageHash: `${acks.pageHash.match}/${acks.pageHash.match + acks.pageHash.mismatch}`,
    replayHash: `${matched}/${compared.length}`,
    textareaOrder: acks.ordering,
    richOrder: acks.richOrdering,
    windows: windowMs.length,
    windowsByLiveness: report.windows.filter((closed) => closed.how !== "ack").length,
    windowCloseP50: percentile(windowMs, 0.5),
    windowCloseP95: percentile(windowMs, 0.95),
    slowWindows: report.windows
      .filter((closed) => closed.ms > link.rttMs + link.jitterMs + 150)
      .map((closed) => `${closed.how} ${Math.round(closed.ms)}`),
    slowAcks: report.settled
      .filter((settled) => (settled.rtt ?? 0) > 500)
      .map((settled) => [settled.iseq, settled.final, Math.round(settled.rtt!)]),
    fenceP95: percentile(acks.fenceTimes, 0.95),
    finalLags: acks.finalLags.map(Math.round),
    dispatchOnly: report.stats.dispatchOnlyAcks,
    ackRtt: [report.stats.ackRttP50, report.stats.ackRttP95],
    latency: report.latency,
  };
  measured.push(result);
  console.log(`acks ${JSON.stringify(result)}`);
  assert.deepEqual(
    coverageProblems(report).slice(0, 5),
    [],
    `${label} ${name}: inputs not acknowledged once`,
  );
  assert.deepEqual(acks.refused.slice(0, 5), [], `${label} ${name}: inputs refused`);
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
  if (name === "textarea" || name === "lines" || name === "fieldKinds")
    assert.ok(acks.ordering.inOrder >= 3, `${label} ${name}: no burst's value was ordered`);
  else assert.ok(acks.richOrdering.inOrder > 0, `${label} ${name}: no burst's text was ordered`);
  assert.ok(
    result.maxAckDeflated <= 160,
    `${label} ${name}: an ack took ${result.maxAckDeflated} bytes deflated`,
  );
  // The select-all runs type 150 characters in one go: a burst that long is fenced every 64. And the
  // page is asked about each Enter, of which "breaks" has several in one.
  if (result.fencesPerBurst !== null && !/^(selectAll|breaks)/.test(name))
    assert.ok(
      result.fencesPerBurst <= 2,
      `${label} ${name}: ${result.fencesPerBurst} fences per burst (${fences} for ${finals.length})`,
    );
  // The replay's own field, at each burst's final ack, hashes as the page's in the textarea, where
  // the page changes nothing itself. In the composer the page clears what Enter sent and rewrites
  // input rules: the replay still holds those back when the ack settles, and the mismatch is what
  // asks for the page's editor (logged only). A stall can split a burst: its first final ack then
  // covers less than this field already shows, so it is checked on links without stalls.
  // The field is the person's, ahead of the page's: over a lossy link a burst splits as over a
  // stalled one.
  if (name === "textarea" && link.stallRate === 0 && link.lossRate === 0 && compared.length > 0)
    assert.ok(
      matched === compared.length,
      `${label} ${name}: the replay's field matched the page's hash ${result.replayHash}`,
    );
  // A phone types with insertText alone in "caret": no composition ends there to close a window.
  // A textarea's value is held back by hybrid input itself, without echo windows. In "remount" it
  // sends what is typed into a composer the page mounted anew without writing it here, until
  // everything is acknowledged: nothing is held back there, and the window of the first composer
  // ends with its removal when a late ack had not closed it yet.
  if (!(name === "caret" && label === "Phone") && !/^(textarea|lines|remount)$/.test(name))
    assert.ok(windowMs.length > 0, `${label} ${name}: no echo window closed`);
  // At the end of each burst the page reports its own field's text: all of it for the textarea,
  // at least 99 % for ProseMirror (which may still be rendering). Over a lossy link input
  // arrives in bursts after each stall, and the text is read after the ack went out: the next
  // burst can already be in it, so 85 % there.
  const hashed = acks.pageHash.match + acks.pageHash.mismatch;
  // The slow page applies text 400 ms after it came, after the fence read its field.
  const late = link.lossRate > 0 || link.stallRate > 0 || name === "slowPage";
  const least = name === "textarea" ? 1 : late ? 0.85 : 0.99;
  // The share leaves room for a field read while it still renders; under 100 bursts 99 % leaves
  // none, and one late read of 50 (49/50, seen in CI's select-all runs) failed the run. So at
  // least one miss is allowed where any is; the textarea still matches every time.
  const allowedMisses = least === 1 ? 0 : Math.max(1, Math.floor(hashed * (1 - least)));
  if (hashed > 0)
    assert.ok(
      acks.pageHash.match / hashed >= least || acks.pageHash.mismatch <= allowedMisses,
      `${label} ${name}: the page's final hashes matched its text ${result.pageHash}`,
    );
  // A stalled link holds frames for up to 600 ms: the budget is checked on links without stalls
  // or losses. It is checked for typing bursts: when a
  // message is sent, the replay may play the ack's marker late after the page's own changes
  // (logged as slowWindows and slowAcks). A run has three or four of them, so the slowest is one
  // burst alone: the middle one is what a change of the code moves.
  const budget = link.rttMs + link.jitterMs + 100;
  if (
    link.stallRate === 0 &&
    link.lossRate === 0 &&
    name === "rounds" &&
    result.windowCloseP50 !== null
  ) {
    assert.equal(result.windowsByLiveness, 0, `${label} ${name}: an echo window without its ack`);
    assert.ok(
      result.windowCloseP50 <= budget,
      `${label} ${name}: the echo window closed after ${result.windowCloseP50} ms (median)`,
    );
  }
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
 * composer are on screen: its caret, the text selected, and the ends of its highlight. A string, so
 * that the bundler's helpers stay out of it.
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
  const ends = (rects) => {
    const list = [...rects].filter((rect) => rect.width > 0 && rect.height > 0);
    if (list.length === 0) return null;
    const first = list[0];
    const last = list[list.length - 1];
    return {
      start: map(first.left, first.top + first.height / 2),
      end: map(last.right, last.top + last.height / 2),
    };
  };
  let caret = null;
  let selected = "";
  let highlight = null;
  const selection = doc.getSelection();
  const focused = doc.activeElement === field || field.contains(doc.activeElement);
  if (focused && selection !== null && selection.rangeCount > 0) {
    selected = selection.toString();
    if (selection.isCollapsed) {
      const range = doc.createRange();
      range.setStart(selection.focusNode, selection.focusOffset);
      range.collapse(true);
      const rect = range.getClientRects()[0];
      caret = rect ? map(rect.left, rect.top + rect.height / 2) : points[0];
    } else highlight = ends(selection.getRangeAt(0).getClientRects());
  }
  return { points, caret, selected, highlight };
}`;
type Point = { x: number; y: number };
type ViewerCaret = {
  points: Point[];
  caret: Point | null;
  selected: string;
  highlight: { start: Point; end: Point } | null;
};
const viewerCaret = (page: Page, offsets: number[]): Promise<ViewerCaret> =>
  page.evaluate(`(${VIEWER_CARET})(${JSON.stringify(offsets)})`);

/** The point of offset `at` in the replay's composer, in viewer coordinates (for a press). */
const pointAt = async (page: Page, at: number) => (await viewerCaret(page, [at])).points[0]!;

const near = (a: Point, b: Point) => Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 6;

/** In the viewer: every input acknowledged. */
const LAB_SETTLED = () => (window as any).__mirrorInputLab.outstanding("composer") === 0;

/**
 * Waits `before` ms, then until LAB_SETTLED holds (a slow link takes longer), then `after` ms for
 * the replay to show it. Whether it held within `timeoutMs`; `strict` throws instead.
 */
async function settled(
  page: Page,
  timeoutMs: number,
  { before = 300, after = 300, strict = false } = {},
): Promise<boolean> {
  await page.waitForTimeout(before);
  let held = true;
  try {
    await page.waitForFunction(LAB_SETTLED, undefined, { timeout: timeoutMs });
  } catch (error) {
    if (strict) throw error;
    held = false;
  }
  await page.waitForTimeout(after);
  return held;
}

/**
 * Caret and selection while typing: the caret is shown where the page's is, arrows and Home/End
 * and Shift+arrows move and extend it at once, a press places it, a double-click selects a word,
 * Ctrl+A selects all, and typing after moving the caret lands in the middle of the text.
 */
async function caret(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, type } = mirror;
  /** Until every input was acknowledged and the replay shows it. */
  const settle = () => settled(page, 15_000, { before: 400, strict: true });
  /**
   * The viewer shows a caret at `at`, or with `selected`, that text highlighted from offset `at`
   * to `to`. Right away when `soon`, else once the page has answered.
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
  }

  // A soft keyboard's own cursor control (iOS's space-bar trackpad) moves the field's caret with no
  // key event: the page's caret follows, and the next character lands there.
  await press("End");
  await settle();
  await mirror.mirrored.locator("#composer").evaluate((editor) => {
    const line = editor.querySelector("p")!.firstChild!;
    editor.ownerDocument.getSelection()!.setPosition(line, 5);
  });
  await settle();
  await expectPage("keyboard cursor", "hello very big", [5, 5]);
  await type("!");
  await settle();
  const text = "hello! very big";
  await expectPage("typed after the keyboard cursor", text, [6, 6]);
  await expectShown("typed after the keyboard cursor", 6);

  // Ctrl/Cmd+A selects everything; Backspace empties it.
  await press(`${shortcut}+a`);
  await settle();
  await expectPage("select all", text, [0, text.length]);
  await expectShown("select all", 0, text, false, text.length);
  await press("Backspace");
  await settle();
  await expectPage("emptied", "", [0, 0]);
  await expectShown("emptied", 0);

  // Up and down go by the lines on screen: the browser moves the caret itself (its own column
  // memory), and wherever it goes, the page's caret follows.
  await type("one");
  await press("Shift+Enter");
  await type("two!");
  await settle();
  await expectPage("two lines", "one\ntwo!", [8, 8]);
  await expectShown("two lines", 8);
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
  console.log(`${label}: the caret and selection follow arrows, presses and typing.`);
}

/** Fields styled as real pages style theirs (ids f-*). */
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

/** The field's text on the page (the composer's, a textarea's or an input's). */
const pageText = (remote: Page, selector: string) =>
  remote.evaluate((selector) => {
    if (selector === "#composer") {
      const view = (window as any).composerView;
      return view.state.doc.textBetween(0, view.state.doc.content.size, "\n", "\n") as string;
    }
    const field = document.querySelector(selector) as HTMLInputElement;
    // A plain editing host: its lines as shown.
    if (field.isContentEditable) return field.innerText.replace(/\n$/, "");
    return field.value;
  }, selector);

/**
 * Select all, then Backspace, Delete or typing over it, in the composer, a textarea and an input:
 * the page's field must end up empty (or holding just what was typed). On a desktop by Ctrl+A, on a
 * phone also by the menu's own Select All, which sends no key.
 */
async function selectAll(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type } = mirror;
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-search").waitFor();
  const platform = await remote.evaluate(() => navigator.platform);
  console.log(`${label} select all: the page's platform is ${platform}`);
  /**
   * Until the viewer has its acks. A page that only changed its
   * selection may leave the last ack waiting for the stream's next event: that is counted, not
   * waited out, since what is checked here is the page's own text.
   */
  let unsettled = 0;
  const settle = async () => {
    if (!(await settled(page, 5_000))) unsettled += 1;
  };
  const long =
    "A message much longer than what a caret walk would cover in a few presses, " +
    "typed in one go so that select all has to reach well past either end of it.";
  const ways = softKeyboard ? (["Control", "menu"] as const) : (["Control"] as const);
  const misses: string[] = [];
  for (const selector of ["#composer", "#plain", "#f-search"])
    for (const way of ways)
      for (const then of ["Backspace", "Delete", "replace"] as const) {
        const step = `${selector} ${way} select all then ${then}`;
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
        if (way === "menu")
          await mirrored.locator(selector).evaluate((field) => {
            if ("select" in field) (field as HTMLInputElement).select();
            else field.ownerDocument.getSelection()!.selectAllChildren(field);
          });
        else await page.keyboard.press("Control+a");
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
 * Undo and redo by every shortcut: what they do is the page's, and both fields show it. In the
 * composer, whose editor has a history of its own, right after typing and before more of it, with
 * nothing to redo, from a menu, in an open composition, and just after a message went; in an editor
 * that leaves undo to the browser; and in a textarea, whose are made here and show at once. Text goes
 * in as one insertion, so that no stall can split an undo step.
 */
async function undo(mirror: Mirror): Promise<void> {
  const { label, page, remote, mirrored, compose, cdp, counters, watch } = mirror;
  const problems: string[] = [];
  const shown = (selector: string) =>
    selector === "#composer"
      ? page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local()?.text as string)
      : mirrored.locator(selector).evaluate((field) => (field as HTMLTextAreaElement).value);
  /** Both hold it, once the page has everything and the copy its answer; `text` null: both the same. */
  const holds = async (step: string, text: string | null, selector = "#composer") => {
    await settled(page, 15_000, { strict: true });
    let there = "";
    let here = "";
    for (const until = Date.now() + 5_000; Date.now() < until; await page.waitForTimeout(50)) {
      [there, here] = await Promise.all([pageText(remote, selector), shown(selector)]);
      if (there === here && there === (text ?? there)) return;
    }
    problems.push(
      `${selector}, ${step}: the page has ${JSON.stringify(there)}, the copy ${JSON.stringify(here)}${text === null ? "" : `, not ${JSON.stringify(text)}`}`,
    );
  };
  const insert = async (text: string) => {
    await page.keyboard.insertText(text);
    await settled(page, 15_000, { strict: true });
    // An editor's history takes what follows within half a second for more of the same.
    await page.waitForTimeout(600);
  };
  const step = async (key: string, text: string | null, selector?: string) => {
    await page.keyboard.press(key);
    await holds(key, text, selector);
  };
  const all = "one two three";

  for (const word of ["one", " two", " three"]) await insert(word);
  // What the page changes by itself in an editor just caught up on shows without another catch-up.
  await page.waitForTimeout(1_500 + link.rttMs * 4);
  const asked = counters.editableResyncs;
  await remote.evaluate("composerView.dispatch(composerView.state.tr.insertText('!', 14))");
  await page.waitForFunction(
    () => (window as any).__mirrorInputLab.hybrid.local()?.text === "one two three!",
    undefined,
    { timeout: 5_000, polling: "raf" },
  );
  if (counters.editableResyncs !== asked)
    problems.push("the page's own change showed only with the page's copy of the editor");
  await remote.evaluate("composerView.dispatch(composerView.state.tr.delete(14, 15))");
  await holds("the page's own changes", all);
  await step("Control+y", all);
  await step("Control+Shift+z", all);

  await step("Control+z", null);
  await step("Control+Shift+z", all);
  await step("Control+a", all);
  await step("Backspace", "");
  await step("Control+z", all);
  await page.keyboard.press("ArrowLeft");
  for (let count = 0; count < 3; count++) await page.keyboard.press("ArrowRight");
  await insert("+");
  await holds("typed in the middle", "one+ two three");
  await step("Control+z", all);
  await step("Control+y", "one+ two three");
  await step("Meta+z", all);
  await step("Meta+Shift+z", "one+ two three");
  await step("Control+z", all);
  // Nothing waits for an answer.
  const why = "keys right after an undo go by the text before it, until the page's copy comes";
  await watch!.allow({ why, texts: ["one+X two three"] }, async () => {
    await page.keyboard.insertText("+");
    await page.keyboard.press("Control+z");
    await page.keyboard.insertText("X");
    await holds("typed, undone and typed at once", "oneX two three");
  });
  // As a menu does, which has no key for the page.
  await page.waitForTimeout(600);
  await insert("Y");
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Unidentified",
    commands: ["undo"],
  });
  await holds("undo from a menu", "oneX two three");
  // An IME has the key first; where one lets it through, the composition goes on.
  await compose("tianqi", "天气");
  await holds("composed", "oneX天气 two three");
  await page.waitForTimeout(600);
  await cdp.send("Input.imeSetComposition", { text: "ce", selectionStart: 2, selectionEnd: 2 });
  await page.keyboard.press("Control+z");
  await cdp.send("Input.insertText", { text: "测" });
  await holds("undone in a composition", "oneX天气测 two three");
  // An editor's history takes what follows within half a second for more of the same.
  await page.waitForTimeout(600);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+z");
  await holds("undone just after Enter", "oneX天气测 two three");

  // The browser's own undo does nothing here at the page itself either.
  await remote.evaluate(`(() => {
    composerView.destroy();
    composerView = PMComposer.mount(document.getElementById("scroller"), { onSend() {}, history: false });
    composerView.focus();
  })()`);
  await page.waitForTimeout(1_500 + link.rttMs * 4);
  await mirrored.locator("#composer").click();
  await insert("one");
  await insert(" two");
  for (const key of ["Control+z", "Control+z", "Control+Shift+z"])
    await step(key, null, "#composer");

  await mirrored.locator("#plain").click();
  for (const word of ["one", " two", " three"]) await insert(word);
  await holds("typed", all, "#plain");
  for (let count = 0; count < 3; count++) await page.keyboard.press("Control+z");
  await holds("undone", "", "#plain");
  for (let count = 0; count < 3; count++) await page.keyboard.press("Control+Shift+z");
  await holds("redone", all, "#plain");
  await step("Control+a", all, "#plain");
  await step("Delete", "", "#plain");
  for (const key of ["Control+z", "Home", "X"]) await page.keyboard.press(key);
  await holds("undone, and typed at its start at once", `X${all}`, "#plain");

  textCheck.deepEqual(problems, [], `${label}: undo is not what it is at the page`);
  console.log(`${label}: undo and redo do what they do at the page, and both fields show them.`);
}
async function undoMac(mirror: Mirror): Promise<void> {
  await undo(mirror);
}

/**
 * One field of every kind a page has, for the field-kinds scenario. `data-text` marks the text
 * fields: the page logs their events (inputLog), which must all be trusted.
 */
const FIELD_KINDS = String.raw`() => {
  document.getElementById("thread").style.display = "none";
  const box = document.createElement("div");
  box.id = "kinds";
  box.style.cssText = "padding:8px;background:#fff";
  const text = (id, type, more = "") => '<input data-text id="' + id + '" type="' + type + '" ' + more + '><br>';
  box.innerHTML =
    text("k-text", "text") + text("k-search", "search") + text("k-email", "email") +
    text("k-url", "url") + text("k-tel", "tel") + text("k-password", "password") +
    text("k-locks", "text") + text("k-last", "text") +
    '<div data-text id="k-ce" contenteditable="true" style="min-height:20px;border:1px solid #888"></div>' +
    '<iframe id="k-frame" style="width:300px;height:70px;border:1px solid #888"></iframe><br>' +
    '<input id="k-number" type="number"> <input id="k-date" type="date"><br>' +
    '<input id="k-range" type="range" min="0" max="10" value="2" style="width:200px">';
  document.body.prepend(box);
  // A page that locks its field once it was submitted.
  const locks = document.getElementById("k-locks");
  locks.addEventListener("keydown", (event) => {
    if (event.key === "Enter") locks.readOnly = true;
  });
  const inner = document.getElementById("k-frame").contentDocument;
  inner.body.innerHTML = '<input id="k-inner"><textarea id="k-inner-lines" rows="1"></textarea>';
}`;

/**
 * Every kind of field: a text field of any type, a password, an editing host and fields inside a
 * frame get trusted keys and text alone, whether the edit is at the end, in the middle, or an IME's
 * text still composing as the person presses another field; a field the page locks (read-only) gets
 * nothing more, its text least of all. Only a control the browser edits itself (a number, a date, a
 * slider) is sent its value.
 */
async function fieldKinds(mirror: Mirror): Promise<void> {
  const { label, softKeyboard, page, remote, mirrored, type, cdp, sentInput } = mirror;
  await remote.evaluate(`(${FIELD_KINDS})()`);
  await mirrored.locator("#k-range").waitFor();
  const settle = () =>
    settled(page, 15_000, { before: 300, after: 300 + link.rttMs, strict: true });
  await settle();
  const frame = mirrored.frameLocator("#k-frame");
  const values = () => sentInput.filter((message) => message.t === "value").length;
  const there = (selector: string) =>
    remote.evaluate((selector) => {
      const doc = selector.startsWith("#k-inner")
        ? (document.getElementById("k-frame") as HTMLIFrameElement).contentDocument!
        : document;
      const field = doc.querySelector(selector) as HTMLInputElement;
      return field.isContentEditable ? field.innerText : field.value;
    }, selector);
  const misses: string[] = [];
  const check = async (step: string, selector: string, expected: string) => {
    await settle();
    const text = await there(selector);
    const field = (selector.startsWith("#k-inner") ? frame : mirrored).locator(selector);
    const here = await field.evaluate((node) =>
      (node as HTMLElement).isContentEditable
        ? (node as HTMLElement).innerText
        : (node as HTMLInputElement).value,
    );
    console.log(`field-kinds ${JSON.stringify({ label, step, text, here })}`);
    if (text !== expected) misses.push(`${step}: the page holds ${JSON.stringify(text)}`);
    // The recorder masks a password; what is typed here stays as typed.
    if (here !== expected) misses.push(`${step}: the field here shows ${JSON.stringify(here)}`);
  };
  const press = async (selector: string) => {
    const field = (selector.startsWith("#k-inner") ? frame : mirrored).locator(selector);
    if (softKeyboard) await field.tap();
    else await field.click();
    await settle();
  };
  for (const selector of [
    "#k-text",
    "#k-search",
    "#k-email",
    "#k-url",
    "#k-tel",
    "#k-password",
    "#k-ce",
    "#k-inner",
    "#k-inner-lines",
  ]) {
    await press(selector);
    await type("ab1cd", 30);
    await check(`${selector} typed`, selector, "ab1cd");
    for (let index = 0; index < 2; index++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await type("X", 30);
    await check(`${selector} edited in the middle`, selector, "abXcd");
  }
  // An IME still composing as the person presses the next field: its text belongs to the first.
  await press("#k-text");
  await page.keyboard.press("End");
  for (const text of ["n", "ni"])
    await cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await press("#k-last");
  await type("next", 30);
  await check("#k-text left while composing", "#k-text", "abXcdni");
  await check("#k-last after it", "#k-last", "next");
  // The page locks its field on Enter, and only then does the person leave it. Some Android keyboards
  // (Sogou, Baidu) name Enter only as it comes up, after a placeholder key went down.
  await press("#k-locks");
  await type("find me", 30);
  if (softKeyboard) {
    const placeholder = { key: "Unidentified", windowsVirtualKeyCode: 229 };
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...placeholder });
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  } else await page.keyboard.press("Enter");
  await mirrored.locator("#k-locks[readonly]").waitFor();
  await press("#k-last");
  await check("#k-locks locked by the page", "#k-locks", "find me");
  if (values() > 0) misses.push(`${values()} whole values were sent for text fields`);

  await press("#k-number");
  // Slowly: the page's echo of one digit comes while the next is typed.
  await type("425", 200);
  await page.keyboard.press("Backspace");
  await press("#k-last");
  await check("#k-number", "#k-number", "42");
  const range = (await mirrored.locator("#k-range").boundingBox())!;
  const middle = range.y + range.height / 2;
  if (!softKeyboard) {
    await page.mouse.move(range.x + range.width * 0.22, middle);
    await page.mouse.down();
    await page.mouse.move(range.x + range.width * 0.8, middle, { steps: 6 });
    await page.mouse.up();
    await check("#k-range", "#k-range", "8");
    // On its month, the first part.
    await mirrored.locator("#k-date").click({ position: { x: 10, y: 10 } });
    await settle();
    await type("12242026", 60);
    await press("#k-last");
    await check("#k-date", "#k-date", "2026-12-24");
  }
  if (values() === 0) misses.push("no control was sent its value");
  assert.deepEqual(misses, [], `${label} field-kinds`);
  assert.deepEqual(failures, [], `${label} field-kinds: a control's value was refused`);
  console.log(
    `${label}: every kind of text field gets trusted keys and text, a control its value.`,
  );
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
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-ce").waitFor();
  let selector = "";
  /** What the replay's own field shows, and its native caret (an editing host's). */
  const lab = () =>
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
        text: (lab.hybrid.local()?.text ?? null) as string | null,
        caret,
      };
    }, selector);
  const settle = () => settled(page, 15_000, { before: 200, strict: true });
  const misses: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  for (selector of ["#composer", "#f-pad", "#f-search", "#f-ce"]) {
    const field = mirrored.locator(selector);
    await field.click();
    await settle();
    // The native caret blinks: it is measured, not compared as pixels.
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
        if ((await lab()).outstanding === 0) break;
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
      if (held.text !== expected)
        misses.push(`${where}: the viewer showed ${JSON.stringify(held.text)}`);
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
      } else if (held.caret === null && (selector === "#composer" || selector === "#f-ce"))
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
const MAC_REMOTE = new Set<(mirror: Mirror) => Promise<void>>([selectAllMac, undoMac]);
type Run = [string, boolean, (mirror: Mirror) => Promise<void>, string];
/** A desktop has no keyboard that does not name its Enter. */
const BREAKS = (["split", "br"] as const).flatMap((kind) =>
  (["key", "soft", "ime"] as const).flatMap((by): Run[] => [
    ...(by === "soft" ? [] : [["Desktop", false, breaks(by, kind), "breaks"] satisfies Run]),
    ["Phone", true, breaks(by, kind), "breaks"],
  ]),
);
/** Runs that only type, send and wait: the mirror is never rebuilt in them. */
const TYPING_RUNS = new Set<(mirror: Mirror) => Promise<void>>([
  rounds,
  sends,
  afterEnter,
  remount,
  slashMenu,
  undo,
  undoMac,
  draft,
  lines,
  ...BREAKS.map(([, , body]) => body),
]);

/** Runs whose composer holds many lines, a good part of this small page by itself. */
const LONG_DRAFTS = new Set<(mirror: Mirror) => Promise<void>>([
  paste,
  pressInside,
  keyboard,
  draft,
  ...BREAKS.map(([, , body]) => body),
]);

/**
 * Where the viewer shows the composer, against the part of the window the person sees (the
 * visual viewport), and the state of the mirror. A string, so that the bundler's helpers stay out.
 */
const KEYBOARD_VIEW = String.raw`() => {
  const visual = window.visualViewport;
  const frame = document.querySelector("#mirror-host iframe");
  const rect = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
  const box = frame.contentDocument.querySelector("#scroller").getBoundingClientRect();
  const send = frame.contentDocument.querySelector("#send").getBoundingClientRect();
  const host = document.querySelector("#mirror-host");
  return {
    top: visual.offsetTop,
    bottom: visual.offsetTop + visual.height,
    field: { top: rect.top + box.top * scale, bottom: rect.top + box.bottom * scale },
    send: rect.top + send.bottom * scale,
    shift: host.dataset.keyboardShift ?? null,
    inert: host.inert,
    ready: host.getAttribute("data-input-ready"),
  };
}`;
type KeyboardView = {
  top: number;
  bottom: number;
  field: { top: number; bottom: number };
  /** The bottom of the page's send button, which is under the composer. */
  send: number;
  shift: string | null;
  inert: boolean;
  ready: string | null;
};

/** iOS and Android Chrome: the keyboard covers the bottom of the window. */
const openKeyboard = (page: Page) =>
  page.evaluate(String.raw`((height) => {
    const visual = window.visualViewport;
    Object.defineProperty(visual, "height", { configurable: true, get: () => height });
    Object.defineProperty(visual, "offsetTop", { configurable: true, get: () => 0 });
    visual.dispatchEvent(new Event("resize"));
  })(${Math.round(page.viewportSize()!.height * 0.55)})`);

/**
 * A draft over a phone's keyboard that grows line by line past what its box shows, and shrinks again: it
 * stays where it is on the screen but for the height of a line, as does the send button under it.
 */
async function draft({ label, page, remote, type, watch }: Mirror): Promise<void> {
  await remote.addStyleTag({ content: "#scroller { max-height: 220px }" });
  await openKeyboard(page);
  await page.waitForTimeout(800 + link.rttMs * 2);
  await watch!.restart();
  let text = "";
  for (let line = 0; line < 16; line++) {
    await type(`line ${line}`);
    await page.keyboard.press("Shift+Enter");
    text += `line ${line}\n`;
    await page.waitForTimeout(80);
  }
  await page.waitForTimeout(500 + link.rttMs * 2);
  for (; text.length > "line 0\nline 1".length; text = text.slice(0, -1)) {
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(25);
  }
  await settled(page, 15_000, { strict: true, after: 1_000 });
  textCheck.equal(await pageText(remote, "#composer"), text, `${label}: the page's draft`);
}

/**
 * A soft keyboard over the composer at the bottom of the page, as claude.ai's is: typing goes on,
 * and the caret, the composer and the send button under it must be above the keyboard (of a draft
 * taller than what is left, the caret's line), the focus must stay where it is, the mirror must
 * never go inert and no new viewport may be sent while typing. Two keyboards: one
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
    const isTall = shown.send - shown.field.top > shown.bottom - shown.top - 100;
    if (!isTall)
      assert.ok(
        shown.send <= shown.bottom + 1 && shown.field.top >= shown.top,
        `${label} keyboard ${step}: the composer and its button are not above the keyboard (${where})`,
      );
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
    await openKeyboard(page);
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
    // A draft that is taller than what the keyboard leaves: its last line, and then its first.
    await remote.addStyleTag({ content: "#scroller { max-height: 600px }" });
    await page.waitForTimeout(400);
    for (let line = 0; line < 30; line++) {
      await page.keyboard.press("Shift+Enter");
      text += "\n";
    }
    await type("last");
    text += "last";
    await settle();
    const tall = await expectAbove("the last line of a tall draft", text);
    assert.ok(tall.field.top < tall.top, `${label} keyboard: the draft is not tall`);
    assert.ok(tall.send <= tall.bottom + 1, `${label} keyboard: no send button under a tall draft`);
    await page.keyboard.press("Control+Home");
    await settle();
    await expectAbove("the first line of a tall draft", "");
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    text = "";
    await settle();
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
 * rebuilt. The viewer may follow the page's focus, but only here.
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
    // caret there but not this one, which follows the typing in at the end.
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

/**
 * Selecting text with a finger on a phone: the replay's own field selects natively (a long press
 * here, the device's own handles and menu on a real phone), in the composer, a textarea and an
 * input; the page's selection must follow before anything else, and typing replaces it on both.
 */
async function phoneSelect(mirror: Mirror): Promise<void> {
  const { label, page, remote, mirrored, cdp } = mirror;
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
  await remote.evaluate(`(${STYLED_FIELDS})()`);
  await mirrored.locator("#f-search").waitFor();
  await page.waitForTimeout(400);

  const settle = () => settled(page, 5_000);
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
    const local = (await page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local())) as {
      text: string;
      anchor: number;
      head: number;
    } | null;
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
  assert.deepEqual(misses, [], `${label} phone-select`);
  console.log(`${label}: a long press selects natively, and the page's selection follows.`);
}

// COMPOSER_SMOKE_ONLY=Desktop,rounds (any of Desktop, Phone and the names in allRuns) runs part of
// it. The runs in NAMED_ONLY are long: they run only when named. A filter that names no run, names
// a run this configuration leaves out (see leftOut), or selects nothing fails before anything runs.
// COMPOSER_SMOKE_SHARD=k/n then runs every n-th of what is selected (see `shard` below).
const NAMED_ONLY = new Set([
  "select-all",
  "select-all-mac",
  "undo-mac",
  "midedit",
  "phone-select",
  "slash-menu",
  "breaks",
]);

const only = (process.env.COMPOSER_SMOKE_ONLY ?? "").split(",").filter(Boolean);
/** Runs that exist only in some configurations, and why this one leaves them out. */
const leftOut: Record<string, string | false> = {
  // The page's own typing into a focused composer is answered with whole snapshots without the
  // live tree, which the ack checks count against a run: dictation runs with it, as deployed.
  voice: !liveTree && "voice runs only with the live tree, and MIRROR_LIVE_TREE=0 here",
  // Without it, a composer the page mounts anew is caught up on with a whole snapshot, too.
  remount: !liveTree && "remount runs only with the live tree, and MIRROR_LIVE_TREE=0 here",
  undo: !liveTree && "undo runs only with the live tree, and MIRROR_LIVE_TREE=0 here",
  "undo-mac": !liveTree && "undo-mac runs only with the live tree, and MIRROR_LIVE_TREE=0 here",
};
const allRuns: Run[] = [
  ["Desktop", false, rounds, "rounds"],
  ["Phone", true, rounds, "rounds"],
  ["Desktop", false, continuous, "continuous"],
  ["Phone", true, continuous, "continuous"],
  ["Desktop", false, sends, "sends"],
  ["Phone", true, sends, "sends"],
  ["Desktop", false, slowPage, "slow-page"],
  ["Desktop", false, textarea, "textarea"],
  ["Desktop", false, lines, "lines"],
  ["Desktop", false, paste, "paste"],
  ["Phone", true, paste, "paste"],
  ["Desktop", false, pressInside, "press-inside"],
  ["Phone", true, pressInside, "press-inside"],
  ["Phone", true, keyboard, "keyboard"],
  ["Phone", true, draft, "draft"],
  ["Desktop", false, voice, "voice"],
  ["Phone", true, voice, "voice"],
  ["Desktop", false, caret, "caret"],
  ["Phone", true, caret, "caret"],
  ["Desktop", false, afterEnter, "after-enter"],
  ["Desktop", false, remount, "remount"],
  ["Phone", true, remount, "remount"],
  ["Desktop", false, undo, "undo"],
  ["Desktop", false, undoMac, "undo-mac"],
  ["Desktop", false, slashMenu, "slash-menu"],
  ["Phone", true, slashMenu, "slash-menu"],
  ["Phone", true, afterEnter, "after-enter"],
  ...BREAKS,
  ["Desktop", false, selectAll, "select-all"],
  ["Phone", true, selectAll, "select-all"],
  ["Desktop", false, selectAllMac, "select-all-mac"],
  ["Phone", true, selectAllMac, "select-all-mac"],
  ["Desktop", false, midEdit, "midedit"],
  ["Phone", true, midEdit, "midedit"],
  ["Phone", true, phoneSelect, "phone-select"],
  ["Desktop", false, fieldKinds, "field-kinds"],
  ["Phone", true, fieldKinds, "field-kinds"],
];
const known = new Set(allRuns.flatMap(([label, , , name]) => [label, name]));
const selected = allRuns.filter(
  ([label, , , name]) =>
    !leftOut[name] &&
    only.every((part) => part === label || part === name) &&
    (!NAMED_ONLY.has(name) || only.includes(name)),
);
/**
 * COMPOSER_SMOKE_SHARD=k/n runs every n-th of the selected runs, starting at the k-th, so one
 * configuration's runs split across n CI jobs. A shard left with none (one named run, n of 2) has
 * nothing to do.
 */
const shardMatch = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.COMPOSER_SMOKE_SHARD ?? "");
if ((process.env.COMPOSER_SMOKE_SHARD ?? "") !== "" && shardMatch === null)
  throw new Error("COMPOSER_SMOKE_SHARD must be k/n, with 1 <= k <= n");
const shard = shardMatch === null ? null : { k: Number(shardMatch[1]), n: Number(shardMatch[2]) };
if (shard !== null && shard.k > shard.n)
  throw new Error("COMPOSER_SMOKE_SHARD must be k/n, with 1 <= k <= n");
const runs =
  shard === null ? selected : selected.filter((_, index) => index % shard.n === shard.k - 1);
try {
  // Checked before anything runs; the browser still closes below.
  for (const part of only) {
    assert.ok(known.has(part), `COMPOSER_SMOKE_ONLY: no run is called ${JSON.stringify(part)}`);
    assert.ok(!leftOut[part], `COMPOSER_SMOKE_ONLY=${only.join(",")}: ${leftOut[part]}`);
  }
  assert.ok(
    selected.length > 0,
    `COMPOSER_SMOKE_ONLY=${only.join(",")} selects no run in this configuration`,
  );
  if (shard !== null)
    console.log(
      `composer-input shard ${shard.k}/${shard.n}: ${runs.map(([label, , , name]) => `${label} ${name}`).join(", ") || "nothing in this shard"}`,
    );
  for (const [label, soft, body] of runs) await run(label, soft, body);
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
  clearTimeout(timer);
  await browser.close();
  await new Promise<void>((done) => wss.close(() => done()));
  await new Promise<void>((done) => server.close(() => done()));
}
