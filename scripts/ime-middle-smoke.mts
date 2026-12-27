// Chinese composed in the middle of a long text already typed, while the connection drops or the
// page rewrites its editor: a real gateway, the recorder in its real Chromium, and the real viewer in
// a second one, over a slow link. No character may be lost, on the page or on the screen, and each
// goes where the person sees it.
//   pnpm test:ime-middle                               (300 ms round trip, 3 rounds of most)
//   SMOKE_RTT_MS=60 IME_MIDDLE_ROUNDS=9 IME_MIDDLE_ONLY=drop,enter pnpm test:ime-middle
//   IME_MIDDLE_SHARD=1/2 pnpm test:ime-middle          (every second scene, from the first)
//   IME_MIDDLE_PICTURE=1 pnpm test:ime-middle          (in picture mode, through holes in the picture)
//
// Rounds alternate a phone, a phone whose keyboard shrinks the page, and a desktop. At the third
// letter of the first word:
//   none     nothing
//   drop     the network goes for a moment, or for longer than an acknowledgement is waited for
//   resync   the viewer's socket closes
//   rebuild  the network goes while the page changes more than the gateway keeps, so that the viewer
//            needs a snapshot; once, the word stays open for 12 s as its candidates are looked through
//   redraw   the page writes its editor again, which moves its caret
//   same     so does its editor by itself
//   replace  the page puts another editor with the same text in its place
// In two lines of text:
//   lines    the second is taken back as the network goes and the viewer needs a snapshot, which has
//            both
//   breaks   Enter only breaks the line, and typing goes on at once, or a moment later: the lines before
//            show again with the page's first word on that, also while a word is composed, and from then
//            on they stay; and the field is looked at in every frame (lib/typing-watch.mts)
//   undo     the last word is undone and another composed while the network is gone, and once the
//            viewer needs a snapshot after it
// Around a message, or two fields:
//   press    the network goes as the person presses another field, types there, goes back and presses
//            the send button
//   busy     the page is busy as the person presses another field, and drops the press
//   remount  the page puts a new composer in place of the one Enter sent from, as the next message is
//            composed already
//   submit   Enter loads another page, and the network goes before the answer: all of it arrived
//   enter    20 messages typed one after the other, the network going right around each Enter; the page
//            must get each once, in order
// What has no place in the page any more by the time it could go out stays out of it, the screen shows
// the page's text, and the top bar says so until the page has what is typed next:
//   moved    the page is loaded again while the network is gone, or it is gone for too long
//   left     the tab goes to another page once the connection is back, before the size is agreed
//   tabs     it does so with another tab in view; and what is typed on a tab's page goes into no other
//   closed   the gateway closes the session meanwhile, or is restarted
// In picture mode alone:
//   seen     which of the page's fields are seen through the picture: one that grows, one the page lays
//            something over, a password, one in a frame; and a wheel over them goes to the page
//   unseen   and a field that is not, as a drawing shows through it, takes what is typed after one that
//            is; so do the boxes of a code, of which each takes a digit
//   button   the page leaves its focus on its send button, and typing goes on in its composer all the
//            same, also where the press comes in the middle of a word
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { devices, type CDPSession } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { describeLink, slowLinkConfig } from "./lib/slow-link.mts";
import { watchTyping } from "./lib/typing-watch.mts";
import { openViewer, type ViewerPage } from "./lib/viewer-page.mts";
import { delay, watchdog } from "./lib/wait.mts";
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");

const MIDDLE = ["none", "drop", "resync", "rebuild", "redraw", "same", "replace"] as const;
const SCENARIOS = [
  ...MIDDLE,
  ...([
    "lines",
    "breaks",
    "press",
    "busy",
    "remount",
    "submit",
    "enter",
    "moved",
    "left",
    "tabs",
    "closed",
    "seen",
    "unseen",
    "button",
    "undo",
  ] as const),
] as const;
type Scenario = (typeof SCENARIOS)[number];
const only = (process.env.IME_MIDDLE_ONLY ?? "").split(",").filter(Boolean);
for (const name of only)
  assert(SCENARIOS.includes(name as Scenario), `IME_MIDDLE_ONLY: no scenario is called ${name}`);
const [shard, shards] = (process.env.IME_MIDDLE_SHARD || "1/1").split("/").map(Number) as [
  number,
  number,
];
assert(shard >= 1 && shard <= shards, "IME_MIDDLE_SHARD must be k/n, with 1 <= k <= n");
const rounds = Number(process.env.IME_MIDDLE_ROUNDS ?? 3);
const picture = process.env.IME_MIDDLE_PICTURE === "1";
/** Chromium's own screencast: no display is needed for it. */
const cast: Record<string, string> = picture ? { MIRROR_SCREEN_GRAB: "0" } : {};
const link = slowLinkConfig({ SMOKE_RTT_MS: "300", ...process.env });
const timer = watchdog(1_200_000);
/** Changes the gateway keeps for a viewer that comes back: more of them, and it needs a snapshot. */
const RING_EVENTS = 300;

const file = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const [html, editor] = await Promise.all([file("composer.html"), file("prosemirror-composer.js")]);
const fixture = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://fixture.test");
  if (pathname === "/editor.js")
    return void response.writeHead(200, { "content-type": "text/javascript" }).end(editor);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    html
      .replace(
        "<!doctype html>",
        `<!doctype html><html data-page="${encodeURIComponent(searchParams.get("page") ?? "")}">`,
      )
      .replace("<!-- prosemirror-composer.js -->", '<script src="/editor.js"></script>'),
  );
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const pages = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("ime-middle"),
  password: "ime-middle-only",
  env: {
    MIRROR_START_URL: `${pages}/?page=start`,
    MIRROR_LIVE_TREE_RING_EVENTS: String(RING_EVENTS),
    ...cast,
  },
  logLimit: 200_000,
});
await gateway.ready(60_000);

const { defaultBrowserType: _browser, ...phoneContext } = devices["Pixel 7"]!;
// Nothing here is about how sharp the picture is, and a page would be zoomed for that.
if (picture) phoneContext.deviceScaleFactor = 1;
interface Person {
  viewer: ViewerPage;
  tab: string;
  cdp: CDPSession;
  phone: boolean;
}
const person = async (phone: boolean, on = gateway, start = "start"): Promise<Person> => {
  const viewer = await openViewer({
    gateway: on,
    link,
    owner: phone ? "ime-phone" : "ime-desktop",
    context: phone ? phoneContext : { viewport: { width: 1100, height: 800 } },
    picture,
  });
  await viewer.shows(start);
  const cdp = await viewer.page.context().newCDPSession(viewer.page);
  return { viewer, tab: (await viewer.tabs())[0]!, cdp, phone };
};
const people = { phone: await person(true), desktop: await person(false) };

const LONG = "今天 天气 很好 我们 去 公园 散步 吧 因为 下午 会 下雨".split(" ");
const PINYIN: Record<string, string> = Object.fromEntries(
  "今天 jintian 天气 tianqi 很好 henhao 我们 women 去 qu 公园 gongyuan 散步 sanbu 吧 ba 因为 yinwei 下午 xiawu 会 hui 下雨 xiayu 中间 zhongjian 插入 charu 文字 wenzi"
    .split(" ")
    .reduce<[string, string][]>(
      (all, word, at, words) => (at % 2 === 0 ? [...all, [word, words[at + 1]!]] : all),
      [],
    ),
);
/** Composes a word letter by letter, as an IME does, and commits it. */
async function compose(
  { cdp }: Person,
  word: string,
  { pace = 5, each }: { pace?: number; each?: (letters: string) => Promise<void> } = {},
): Promise<void> {
  const pinyin = PINYIN[word] ?? "xiaoxi";
  for (let count = 1; count <= pinyin.length; count++) {
    const text = pinyin.slice(0, count);
    await cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: count,
      selectionEnd: count,
    });
    await delay(pace);
    await each?.(text);
  }
  await cdp.send("Input.insertText", { text: word });
}
const press = ({ viewer: { page }, phone }: Person, x: number, y: number) =>
  phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
/** Presses a control or a field of the page, near its end. */
async function pressOn(who: Person, selector: string): Promise<void> {
  // Its fields are seen through a picture once the page has said where they are.
  await who.viewer.page.waitForFunction(
    () => document.querySelector<HTMLElement>("#mirror-host .px-canvas")?.style.clipPath !== "",
    null,
    { timeout: 20_000, polling: 50 },
  );
  const box = (await who.viewer.mirror.locator(selector).boundingBox({ timeout: 20_000 }))!;
  await press(who, box.x + box.width * 0.9, box.y + box.height / 2);
}
/**
 * Into a field, and until it has focus: a press does nothing while a new page's size is being agreed,
 * and a person presses again.
 */
async function pressField(who: Person, selector: string): Promise<void> {
  const field = who.viewer.mirror.locator(selector);
  for (let tries = 0; tries < 10; tries++) {
    await pressOn(who, selector);
    for (let wait = 0; wait < 20; wait++) {
      if (await field.evaluate((element) => element.ownerDocument.activeElement === element))
        return;
      await delay(25);
    }
  }
  throw new Error(`${selector} does not take focus`);
}
/** The composer as the person sees it, without the placeholder. */
const shown = ({ viewer }: Person) =>
  viewer.mirror.locator("#composer").evaluate((composer) => composer.textContent ?? "");
const caret = ({ viewer: { page } }: Person): Promise<number> =>
  page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local()?.head ?? -1);
const there = ({ viewer, tab }: Person, expression: string) => viewer.remote(tab, expression);
const COMPOSER =
  'composerView.state.doc.textBetween(0, composerView.state.doc.content.size, "\\n", "\\n")';
/** Everything typed has reached the page, and what the page made of it is shown. */
const settled = async ({ viewer: { page } }: Person) => {
  await page.waitForFunction(
    () =>
      document.querySelector('#mirror-host[data-input-ready="true"]') !== null &&
      (window as any).__mirrorInputLab.hybrid.idle(),
    null,
    { timeout: 30_000, polling: 50 },
  );
  // An editor's catch-up (one a second) has had its turn.
  await delay(link.rttMs + 1_200);
};
/** Until the top bar says so. */
const says = ({ viewer: { page } }: Person, status: "已连接" | "同步中" | "输入未同步") =>
  page.getByRole("button", { name: status }).waitFor({ timeout: 20_000 });
/** Nothing typed for a page that is gone is in the one there is, and the top bar says so for now. */
async function gaveUp(who: Person, held: string, wrong: string[]): Promise<{ text: string }> {
  await settled(who);
  const page = (await there(who, COMPOSER)) as string;
  if (page !== held) wrong.push(`the page held ${page}`);
  if ((await shown(who)) !== page) wrong.push(`the screen showed ${await shown(who)}`);
  await says(who, "输入未同步");
  await pressField(who, "#composer");
  await compose(who, "很好");
  await says(who, "已连接");
  await settled(who);
  return { text: `${held}很好` };
}
const rebuilds = ({ viewer: { page } }: Person) =>
  page.evaluate(() => performance.getEntriesByName("mirror-rebuild").length);

/** What happens at the third letter. The network's return is not waited for. */
const disturb: Record<(typeof MIDDLE)[number], (who: Person, round: number) => Promise<unknown>> = {
  none: async () => {},
  drop: async ({ viewer }, round) => void viewer.drop([0, 800, 7_000][round % 3]!),
  resync: ({ viewer: { page } }) => page.evaluate(() => (window as any).socket.close()),
  async rebuild(who) {
    void who.viewer.drop(600);
    await there(
      who,
      `(async () => { for (let n = 0; n <= ${RING_EVENTS}; n++) { thread.append("."); await null } })()`,
    );
  },
  redraw: (who) =>
    there(
      who,
      'void (composerView.updateState(composerView.state), ((p) => p.replaceWith(p.cloneNode(true)))(document.querySelector("#composer p")))',
    ),
  same: (who) =>
    there(
      who,
      "void ((state) => composerView.dispatch(state.tr.insertText(state.doc.textContent, 1, state.doc.content.size - 1)))(composerView.state)",
    ),
  replace: (who) =>
    there(
      who,
      `void ((text, place) => { composerView.destroy(); composerView = PMComposer.mount(place, { onSend: (sent) => sentMessages.push(sent) }); composerView.dispatch(composerView.state.tr.insertText(text, 1)); composerView.focus(); })(${COMPOSER}, composerView.dom.parentNode)`,
    ),
};

async function middle(name: (typeof MIDDLE)[number], who: Person, round: number, wrong: string[]) {
  const { page, mirror } = who.viewer;
  let text = "";
  for (let count = 0; count < 24 + (round % 2) * 24; count++) {
    const word = LONG[count % LONG.length]!;
    await compose(who, word);
    text += word;
  }
  // In the other half of the rounds the last words are still on their way.
  if (round % 2 === 1) await delay(link.rttMs + 300);
  const at = await mirror.locator("#composer").evaluate((composer, share) => {
    const line = composer.querySelector("p")!.firstChild as Text;
    const range = composer.ownerDocument.createRange();
    range.setStart(line, Math.floor(line.length * share));
    const { left, top, height } = range.getBoundingClientRect();
    return { x: left + 1, y: top + height / 2 };
  }, 0.7);
  const frame = (await page
    .locator("#mirror-host .mirror-stage:not([data-parked]) iframe")
    .boundingBox())!;
  await press(who, frame.x + at.x, frame.y + at.y);
  // There, the page's caret is not where the person's is yet as the first letter comes.
  await delay(round % 2 === 1 ? 120 : link.rttMs + 300);
  let position = await caret(who);
  if ((await shown(who)) !== text) wrong.push(`before: ${await shown(who)}`);
  if (position <= 0 || position >= text.length) wrong.push(`the caret is at ${position}`);
  const before = await rebuilds(who);
  for (const word of ["中间", "插入"]) {
    await compose(who, word, {
      pace: 90,
      async each(letters) {
        if (word === "中间" && letters.length === 3) {
          await disturb[name](who, round);
          if (name === "rebuild" && round % 3 === 1) await delay(12_000);
        }
        const now = await shown(who);
        const wanted = text.slice(0, position) + letters + text.slice(position);
        if (now !== wanted) wrong.push(`composing ${letters}: ${now}`);
      },
    });
    text = text.slice(0, position) + word + text.slice(position);
    position += word.length;
    await delay(60);
    if ((await shown(who)) !== text) wrong.push(`committed ${word}: ${await shown(who)}`);
  }
  await settled(who);
  if (name === "rebuild" && (await rebuilds(who)) === before) wrong.push("nothing was rebuilt");
  return { text };
}

async function lines(who: Person, round: number, wrong: string[]) {
  const { page } = who.viewer;
  await compose(who, "今天");
  await page.keyboard.press("Shift+Enter");
  await compose(who, "公园");
  await settled(who);
  const before = await rebuilds(who);
  await disturb.rebuild(who, round);
  for (let count = 0; count < 3; count++) await page.keyboard.press("Backspace");
  await compose(who, "中间");
  while ((await rebuilds(who)) === before) await delay(20);
  const here = await page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local()?.text);
  if (here !== "今天中间") wrong.push(`rebuilt with ${JSON.stringify(here)}`);
  await settled(who);
  return { text: "今天中间" };
}

/** Enter as in a note: each line goes after the one before, and all of them show. */
async function breaks(who: Person, round: number, wrong: string[]) {
  const { page } = who.viewer;
  // By a <br>, or in a line of its own.
  const broken = ["replaceSelectionWith(schema.nodes.hard_break.create())", "split(from)"];
  await there(
    who,
    `void composerView.dom.addEventListener("keydown", (event) => { if (event.key !== "Enter") return; event.preventDefault(); event.stopImmediatePropagation(); const { tr, schema, selection: { from } } = composerView.state; composerView.dispatch(tr.${broken[round % 2]}); }, true)`,
  );
  const remote = { evaluate: (expression: string) => there(who, expression) };
  const watch = await watchTyping(page, remote, { link });
  let text = "今天";
  await compose(who, text);
  for (const word of ["中间", "很好"]) {
    if (round % 2 === 0) await settled(who);
    if (round % 3 === 2) {
      // The Return of a keyboard that names none of its keys.
      const unnamed = { key: "Unidentified", windowsVirtualKeyCode: 229 };
      const down = { type: "rawKeyDown" as const, ...unnamed, commands: ["insertNewline"] };
      await who.cdp.send("Input.dispatchKeyEvent", down);
      await who.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...unnamed });
    } else await page.keyboard.press("Enter");
    const entered = performance.now();
    await delay([0, link.rttMs + 60, 60][round % 3]!);
    await compose(who, word, {
      pace: 120,
      async each(letters) {
        // The first is taken to have sent the text, until the page says that it did not.
        if (word === "中间" && performance.now() - entered < link.rttMs + 400) return;
        const now = await page.evaluate(() => (window as any).__mirrorInputLab.hybrid.local().text);
        if (now !== `${text}\n${letters}`)
          wrong.push(`composing ${letters}: ${JSON.stringify(now)}`);
      },
    });
    text += `\n${word}`;
  }
  await settled(who);
  wrong.push(...(await watch.faults()));
  return { text };
}

/** With keys, which the button would take: a space presses it again. */
async function button(who: Person, round: number) {
  await there(
    who,
    `void ((send) => {
      send.ariaLabel = "Send message";
      document.addEventListener("mousedown", (event) => { if (event.target === send) event.stopImmediatePropagation(); }, true);
    })(document.getElementById("send"))`,
  );
  await who.viewer.mirror.locator("#send[aria-label]").waitFor();
  const { keyboard } = who.viewer.page;
  await keyboard.type("one", { delay: 40 });
  await settled(who);
  await pressOn(who, "#send");
  await keyboard.type("two and three", { delay: 40 });
  await settled(who);
  // In the middle of a word, as an IME goes on composing after it.
  const letters = { text: "ni", selectionStart: 2, selectionEnd: 2 };
  await who.cdp.send("Input.imeSetComposition", letters);
  await pressOn(who, "#send");
  if (round % 2 === 1) await delay(link.rttMs + 300);
  await compose(who, "天气", { pace: 40 });
  await settled(who);
  return { text: "天气", sent: ["one", "two and threeni"] };
}

/** Undone is the word before, however late it, the undo and the next word reach the page. */
async function undo(who: Person, round: number) {
  await compose(who, "今天");
  await settled(who);
  await disturb[round % 3 === 1 ? "rebuild" : "drop"](who, round);
  await compose(who, "天气");
  await who.viewer.page.keyboard.press("Control+z");
  await compose(who, "很好");
  await settled(who);
  return { text: "今天很好" };
}

/** To the page's other text field and back, and a message sent with its button. */
async function pressOther(who: Person, round: number) {
  // As claude.ai's says what it does.
  await there(who, 'void (document.getElementById("send").ariaLabel = "Send message")');
  await who.viewer.mirror.locator("#send[aria-label]").waitFor();
  await compose(who, "今天");
  await compose(who, "天气");
  if (round % 2 === 1) await delay(link.rttMs + 300);
  void who.viewer.drop([300, 1_500, 5_000][round % 3]!);
  await pressField(who, "#plain");
  await compose(who, "公园", { pace: 40 });
  await pressField(who, "#composer");
  await compose(who, "很好", { pace: 40 });
  await delay(100);
  await pressOn(who, "#send");
  await delay(200);
  await pressField(who, "#composer");
  await compose(who, "下雨", { pace: 40 });
  await settled(who);
  return { text: "下雨", plain: "公园", sent: ["今天天气很好"] };
}

/** The press on the other field does nothing: what is typed goes on into the composer. */
async function busy(who: Person, wrong: string[]) {
  const { page } = who.viewer;
  await there(
    who,
    "void setTimeout(() => { for (const from = Date.now(); Date.now() < from + 1700;); })",
  );
  await pressField(who, "#plain");
  for (const word of ["w0.", "w1.", "\n", "w2.", "w3.", "w4."]) {
    if (word === "\n") await page.keyboard.press("Enter");
    else await page.keyboard.type(word, { delay: 10 });
    await delay(40);
  }
  await settled(who);
  const got = (await there(who, `[...sentMessages, ${COMPOSER}, plain.value]`)) as string[];
  if (got.join("").replaceAll("\n", "") !== "w0.w1.w2.w3.w4.") wrong.push(`got ${got.join(" | ")}`);
  return { text: got.at(-2)!, plain: got.at(-1)!, sent: got.slice(0, -2) };
}

/** The next message, begun before the page has put its new composer there. */
async function remount(who: Person, round: number) {
  await there(who, "void (window.remountOnSend = true)");
  await compose(who, "今天");
  await delay(link.rttMs + 300);
  await who.viewer.page.keyboard.press("Enter");
  await delay([0, 150, 250][round % 3]!);
  await compose(who, "天气", { pace: 60 });
  await delay(60);
  await compose(who, "很好", { pace: 60 });
  await settled(who);
  return { text: "天气很好", sent: ["今天"] };
}

async function submit(who: Person, round: number, wrong: string[]) {
  const { viewer } = who;
  await there(
    who,
    `void addEventListener("keydown", (event) => { if (event.key !== "Enter") return; event.preventDefault(); event.stopImmediatePropagation(); location.href = "${pages}/?page=submitted"; }, true)`,
  );
  await compose(who, "今天");
  await settled(who);
  await viewer.page.keyboard.press("Enter");
  await delay(link.rttMs / 2 + 20 + round * 60);
  void viewer.drop(700);
  await viewer.shows("submitted");
  await settled(who);
  if ((await viewer.page.getByRole("button", { name: "输入未同步" }).count()) > 0)
    wrong.push("the top bar says that something is missing");
  return { text: "" };
}

async function moved(who: Person, round: number, wrong: string[]) {
  const { viewer } = who;
  await compose(who, "今天");
  await settled(who);
  void viewer.drop(1_500);
  await compose(who, "天气");
  const reloaded = round % 2 === 0;
  if (reloaded) await there(who, "void location.reload()");
  // Half an hour on, as after a phone's nap.
  else
    await viewer.page.evaluate(
      () => void ((now) => (Date.now = () => now() + 31 * 60_000))(Date.now),
    );
  return gaveUp(who, reloaded ? "" : "今天", wrong);
}

/**
 * Types without a connection, for longer than a loss goes unsaid (BRIEF_LOSS_MS), with another size
 * to agree on once there is one again.
 */
async function typeAway(who: Person, word: string): Promise<void> {
  const { page } = who.viewer;
  void who.viewer.drop(2_300);
  await compose(who, word);
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: width - 20, height });
  await says(who, "同步中");
}

async function left(who: Person, round: number, wrong: string[]) {
  await compose(who, "今天");
  await settled(who);
  await typeAway(who, "天气");
  await delay(round * 60);
  await there(who, `void (location.href = "${pages}/?page=next")`);
  await who.viewer.shows("next");
  return gaveUp(who, "", wrong);
}

async function tabs(who: Person, wrong: string[]) {
  const { viewer, tab } = who;
  const strip = viewer.page.locator(".tab-activate");
  await viewer.send({ t: "nav", tab, action: "newtab", url: `${pages}/?page=other` });
  await viewer.shows("other");
  const other = (await viewer.tabs()).find((id) => id !== tab)!;
  try {
    // The first tab's page is the newer one.
    await strip.first().click();
    await there(who, `void (location.href = "${pages}/?page=first")`);
    await viewer.shows("first");
    await pressField(who, "#composer");
    const composer = (await viewer.mirror.locator("#composer").boundingBox())!;
    void viewer.drop(3_000);
    await compose(who, "今天");
    await strip.last().click();
    // The page kept of it is shown at once.
    await delay(1_300);
    await press(who, composer.x + 60, composer.y + 10);
    await delay(100);
    await compose(who, "公园");
    // Each tab has what was typed in it: the one chosen meanwhile, and the other once it is back.
    await viewer.shows("other");
    await settled(who);
    const chosen = await viewer.remote(other, COMPOSER);
    if (chosen !== "公园") wrong.push(`the tab chosen meanwhile held ${chosen}`);
    await strip.first().click();
    await viewer.shows("first");
    await settled(who);
    const first = await there(who, COMPOSER);
    if (first !== "今天") wrong.push(`the tab typed in first held ${first}`);

    await pressField(who, "#composer");
    await typeAway(who, "天气");
    await strip.last().click();
    await viewer.shows("other");
    await there(who, `void (location.href = "${pages}/?page=next")`);
    await delay(link.rttMs + 700);
    const second = await viewer.remote(other, COMPOSER);
    if (second !== "公园") wrong.push(`the tab not typed in held ${second}`);
    await strip.first().click();
    await viewer.shows("next");
    return await gaveUp(who, "", wrong);
  } finally {
    await viewer.send({ t: "nav", tab: other, action: "close" });
  }
}

/** On a gateway of its own. */
async function closed(round: number, wrong: string[]) {
  const restarted = round % 2 === 1;
  const settings = {
    scratch: await ScratchDirectory.make("ime-middle"),
    password: "ime-middle-only",
    env: {
      MIRROR_START_URL: `${pages}/?page=closed`,
      ...cast,
      ...(restarted ? {} : { MIRROR_IDLE_GRACE_MS: "2000" }),
    },
  };
  const first = await startE2EGateway(settings);
  let second: typeof first | undefined;
  let who: Person | undefined;
  try {
    await first.ready(60_000);
    who = await person(true, first, "closed");
    await pressField(who, "#composer");
    await compose(who, "今天");
    await settled(who);
    if (restarted) await first.end();
    else void who.viewer.drop(7_000);
    await compose(who, "天气");
    if (restarted) {
      const port = Number(new URL(first.origin).port);
      second = await startE2EGateway({ ...settings, port });
      await second.ready(60_000);
    }
    await says(who, "输入未同步");
    await who.viewer.shows("closed");
    who.tab = (await who.viewer.tabs())[0]!;
    const { text } = await gaveUp(who, "", wrong);
    const page = await there(who, COMPOSER);
    if (page !== text) wrong.push(`the page holds ${page}, wanted ${text}`);
  } finally {
    await who?.viewer.close();
    await second?.stop();
    await first.stop();
  }
}

/** The network goes just before a message's last word, or up to a round trip after its Enter. */
async function enter(who: Person) {
  const { page } = who.viewer;
  const sent: string[] = [];
  for (let count = 0; count < 20; count++) {
    // Reconnected, so that each drop hits a working connection.
    await page.waitForFunction(() => (window as any).socket.readyState === 1, null, {
      timeout: 20_000,
      polling: 20,
    });
    await delay(link.rttMs);
    const when = [-40, 0, 5, link.rttMs / 2, link.rttMs * 1.2][count % 5]!;
    const drop = () => void who.viewer.drop((count % 4) * 200);
    await compose(who, "消息");
    if (when < 0) drop();
    await who.cdp.send("Input.insertText", { text: String(count) });
    await page.keyboard.press("Enter");
    sent.push(`消息${count}`);
    if (when >= 0) {
      await delay(when);
      drop();
    }
    await delay(150);
  }
  await settled(who);
  return { text: "", sent };
}

/** Fields through holes in the picture (viewer/src/px-fields.ts). */
async function seen(who: Person, wrong: string[]) {
  const { page, mirror } = who.viewer;
  /** Whether a press on it goes to the field here, and not to the picture. */
  const through = async (selector: string) => {
    const box = (await mirror.locator(selector).first().boundingBox())!;
    return page.evaluate(
      ([x, y]) => document.elementFromPoint(x!, y!)?.tagName === "IFRAME",
      [box.x + box.width / 2, box.y + box.height / 2],
    );
  };
  const until = async (what: string, holds: () => Promise<boolean>) => {
    for (const end = Date.now() + 8_000; Date.now() < end; await delay(50))
      if (await holds()) return;
    wrong.push(`never: ${what}`);
  };
  for (const field of ["#composer", "#plain", "#secret"])
    await until(`${field} is seen`, () => through(field));
  if (who.phone) {
    // A keyboard that takes a part of the page's box: the picture goes up with the fields in it.
    const { width, height } = page.viewportSize()!;
    await page.setViewportSize({ width, height: height - 260 });
    await until("the picture goes up with its fields", () =>
      page.evaluate(() => {
        const [picture, copy] = [".px-canvas", ".mirror-stage:not([data-parked]) iframe"].map(
          (part) => document.querySelector(`#mirror-host ${part}`)!.getBoundingClientRect(),
        );
        return picture!.top < 0 && Math.abs(picture!.top - copy!.top) < 1;
      }),
    );
    await page.setViewportSize({ width, height });
    await until("and comes back", () => through("#composer"));
  }
  await pressField(who, "#secret");
  await page.keyboard.type("Pa5s!", { delay: 30 });
  await pressField(who, "#composer");
  await compose(who, "今天");
  await page.keyboard.press("Shift+Enter");
  // Long before the page's picture shows the line.
  await until("the new line is seen at once", () =>
    through("#composer p:last-child, #composer br"),
  );
  await compose(who, "公园");
  // For longer than the page takes to say how large the field is.
  for (let line = 0; line < 2; line++) {
    await page.keyboard.press("Shift+Enter");
    await compose(who, "散步", { pace: 300 });
    if (!(await through("#composer")))
      wrong.push(`the field is not seen as it grows, line ${line}`);
  }
  await settled(who);
  await there(
    who,
    'void document.body.append(Object.assign(document.createElement("b"), { id: "menu", style: "position:fixed;left:0;right:0;bottom:0;height:120px;background:#cde" }))',
  );
  await until("what the page lays over the field is", async () => !(await through("#composer")));
  // The page still has it focused.
  await compose(who, "很好");
  await there(who, 'void document.getElementById("menu").remove()');
  await until("the field is again", () => through("#composer"));

  await there(who, 'void (window.wheels = 0, addEventListener("wheel", () => window.wheels++))');
  const field = (await mirror.locator("#composer").boundingBox())!;
  await page.mouse.move(field.x + field.width / 2, field.y + 10);
  await page.mouse.wheel(0, 60);
  await until("the page gets a wheel over it", async () => (await there(who, "wheels")) !== 0);

  await there(
    who,
    'void document.body.append(Object.assign(document.createElement("iframe"), { id: "inner", srcdoc: "<!doctype html><textarea style=\'width:180px;height:100px\'></textarea>", style: "position:fixed;left:100px;top:40px;width:220px;height:140px;background:#fff" }))',
  );
  const inner = mirror.frameLocator("#inner").locator("textarea");
  await inner.waitFor();
  const at = (await inner.boundingBox())!;
  const point = [at.x + 90, at.y + 50] as const;
  await until("a field in a frame is", () =>
    page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.tagName === "IFRAME", point),
  );
  await press(who, ...point);
  await delay(200);
  await compose(who, "插入");
  await settled(who);
  const [secret, framed] = (await there(
    who,
    '[secret.value, document.getElementById("inner").contentDocument.querySelector("textarea").value]',
  )) as string[];
  if (secret !== "Pa5s!") wrong.push(`the password field holds ${secret}`);
  if (framed !== "插入") wrong.push(`the field in the frame holds ${framed}`);
  return { text: `今天\n公园${"\n散步".repeat(2)}很好` };
}

/** Fields without a hole, which are typed into as the picture's own hidden one has it. */
async function unseen(who: Person, wrong: string[]) {
  const { page, mirror } = who.viewer;
  const field = (id: string, top: number, more: string) =>
    `<input id="${id}" style="position:absolute;left:20px;top:${top}px;width:200px;height:36px;${more}">`;
  const sheet = `<div style="position:fixed;inset:0 0 auto;height:240px;background:#fff;z-index:9"><canvas style="position:absolute;inset:0"></canvas>${field("region", 20, 'background:#fff" maxlength="2')}${field("glass", 80, "background:#fff4")}<div id="code" style="position:absolute;left:20px;top:140px">${'<input maxlength="1" style="width:36px;height:40px">'.repeat(6)}</div></div>`;
  await there(
    who,
    `void (document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(sheet)}), document.querySelectorAll("#code input").forEach((box) => (box.oninput = () => box.value && box.nextElementSibling?.focus())))`,
  );
  await mirror.locator("#code input").last().waitFor();
  const centre = async (selector: string) => {
    const box = (await mirror.locator(selector).first().boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const isSeen = async (selector: string) =>
    page.evaluate(
      ([x, y]) => document.elementFromPoint(x!, y!)?.tagName === "IFRAME",
      await centre(selector),
    );
  for (const end = Date.now() + 8_000; Date.now() < end && !(await isSeen("#region"));)
    await delay(50);
  await pressField(who, "#region");
  await page.keyboard.type("BY", { delay: 60 });
  for (const selector of ["#glass", "#code input"])
    if (await isSeen(selector)) wrong.push(`${selector} is seen through the picture`);
  await press(who, ...(await centre("#glass")));
  await delay(60);
  await page.keyboard.type("Germany", { delay: 60 });
  await press(who, ...(await centre("#code input")));
  await delay(60);
  await page.keyboard.type("123456", { delay: 60 });
  await settled(who);
  const held = (await there(
    who,
    '[region, glass, ...document.querySelectorAll("#code input")].map((field) => field.value).join()',
  )) as string;
  if (held !== "BY,Germany,1,2,3,4,5,6") wrong.push(`the fields hold ${held}`);
  const here = await mirror.locator("#region").inputValue();
  if (here !== "BY") wrong.push(`the first field shows ${here}`);
  return { text: "" };
}

interface Wanted {
  text: string;
  plain?: string;
  sent?: string[];
}
type Scene = (who: Person, round: number, wrong: string[]) => Promise<Wanted>;
const scenes: Record<Scenario, Scene> = {
  ...(Object.fromEntries(
    MIDDLE.map((name): [string, Scene] => [name, (...of) => middle(name, ...of)]),
  ) as Record<(typeof MIDDLE)[number], Scene>),
  lines,
  breaks,
  button,
  press: pressOther,
  busy: (who, _round, wrong) => busy(who, wrong),
  remount,
  submit,
  enter,
  moved,
  left,
  tabs: (who, _round, wrong) => tabs(who, wrong),
  undo,
  async closed(_who, round, wrong) {
    await closed(round, wrong);
    return { text: "" };
  },
  seen: (who, _round, wrong) => seen(who, wrong),
  unseen: (who, _round, wrong) => unseen(who, wrong),
};

console.log(`ime-middle: ${describeLink(link)}, ${rounds} rounds`);
const failures: string[] = [];
try {
  for (const name of SCENARIOS) {
    if (only.length > 0 && !only.includes(name)) continue;
    if (SCENARIOS.indexOf(name) % shards !== shard - 1) continue;
    if (/seen|button/.test(name) && !picture) continue;
    // The desktop adds nothing to two gateways and two tabs.
    const count = name === "enter" ? 1 : Math.min(rounds, /tabs|closed/.test(name) ? 2 : rounds);
    let failed = 0;
    for (let round = 0; round < count; round++) {
      const who = round % 3 === 2 ? people.desktop : people.phone;
      const { viewer } = who;
      const wrong: string[] = [];
      const id = `${name}${round}`;
      const { width, height } = viewer.page.viewportSize()!;
      try {
        await there(who, `void (location.href = "${pages}/?page=${id}")`);
        await viewer.shows(id);
        // A page whose size was agreed with the last round's keyboard up has its whole height again.
        await viewer.page.waitForFunction(
          () => {
            const host = document.querySelector("#mirror-host")!;
            const frame = host.querySelector(".mirror-stage:not([data-parked]) iframe");
            return frame?.clientHeight === host.clientHeight;
          },
          null,
          { timeout: 20_000, polling: 50 },
        );
        await viewer.shows(id);
        if (picture) await viewer.page.locator(".px-canvas").waitFor();
        await delay(300);
        await pressField(who, "#composer");
        // Not to another field: a person scrolls there first.
        if (round % 3 === 1 && !["press", "busy", "seen", "unseen"].includes(name))
          await viewer.page.setViewportSize({ width, height: height - 260 });
        await delay(link.rttMs + 200);
        const wanted = await scenes[name](who, round, wrong);
        const page = (await there(
          who,
          `({ text: ${COMPOSER}, plain: plain.value, sent: sentMessages })`,
        )) as {
          text: string;
          plain: string;
          sent: string[];
        };
        const { text, plain = "", sent = [] } = wanted;
        if (page.text !== text) wrong.push(`the page holds ${page.text}, wanted ${text}`);
        const here = (await shown(who)).trim();
        if (here !== text.replaceAll("\n", ""))
          wrong.push(`the screen shows ${here}, wanted ${text}`);
        if (page.plain !== plain) wrong.push(`the other field holds ${page.plain}`);
        if (JSON.stringify(page.sent) !== JSON.stringify(sent))
          wrong.push(`sent ${page.sent.join(" ")}, wanted ${sent.join(" ")}`);
      } catch (error) {
        wrong.push(String(error));
      }
      await viewer.page.setViewportSize({ width, height });
      if (wrong.length === 0) continue;
      failed += 1;
      failures.push(`${id}: ${wrong.join("\n    ")}`);
    }
    console.log(`ime-middle ${name}: ${failed} of ${count} rounds failed`);
  }
  if (failures.length > 0)
    console.error(
      gateway
        .logs()
        .match(/^input: .*$/gm)
        ?.join("\n") ?? "",
    );
  assert.equal(failures.length, 0, `\n${failures.join("\n")}`);
} finally {
  clearTimeout(timer);
  await people.phone.viewer.close();
  await people.desktop.viewer.close();
  await gateway.stop();
  fixture.close();
}
