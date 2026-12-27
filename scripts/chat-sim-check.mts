// Is the site to test on (fixtures/chat-sim) like the real pages? On those, the field, the buttons and the
// card were recorded with version 0.19.4 over a round trip of about 70 ms (fixtures/chat-sim/recorded.json):
// in every frame of the copy of a coding conversation, on a phone and on a computer, while somebody typed a
// line, Enter, a second message with Enter and more, and a line that wraps; and as they stood in a new chat
// and on the coding start page. This does the same on the site and compares what is seen:
//
//   states  the same ones in the same order: the text, and which of the composer's layouts it is in
//   boxes   the field, plus, send and the card of each layout, NEAR_PX apart at most
//   times   how long each state stands that no typing ends, FRAMES_MS more or less at most
//
//   pnpm run sim:check [--product <folder>] [--device phone|computer] [--show]
//   pnpm run sim:check --faults [--product <folder>]
//
// `--product` is the folder of the version to run, built. What was recorded is 0.19.4's (git worktree add
// <folder> v0.19.4): a later version shows other states, and should. `--faults` compares nothing: it says for
// how long, on this version, the three faults show that people found on the real pages and no test had.
// Not in CI: a busy machine is late by more than a frame.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import recorded from "./fixtures/chat-sim/recorded.json" with { type: "json" };
import { openSim, startChatSim, type Device, type Sim, type SimPage } from "./lib/chat-sim.mts";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { delay, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const { values: args } = parseArgs({
  options: {
    product: { type: "string", default: "." },
    device: { type: "string" },
    faults: { type: "boolean", default: false },
    show: { type: "boolean", default: false },
  },
});
const NEAR_PX = 3;
const FRAMES_MS = 34;
/** With what the gateway and the page take, a round trip of 70 ms. */
const LINK = { rttMs: 62, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 };

const PARTS = ["field", "plus", "send", "card"] as const;
type Box = number[] | null;
type Boxes = Record<(typeof PARTS)[number], Box>;
/** What the copy showed from `at` on; each line break in the text is a "/". */
type Look = [at: number, text: string, boxes: Boxes];
type State = [at: number, text: string, layout: string];

/** The composer of the copy, each time that it is something else. */
const WATCH = String.raw`(() => {
  const seen = (window.seen = []);
  let was;
  const look = () => {
    const copy = document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe")?.contentDocument;
    const field = copy?.querySelector("#composer");
    if (field) {
      const box = (element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const { visibility, opacity } = copy.defaultView.getComputedStyle(element);
        const isSeen = width > 0 && visibility !== "hidden" && opacity !== "0";
        return isSeen ? [x, y, width, height].map(Math.round) : null;
      };
      // The break that an editor keeps in its last line, when that is empty, is none.
      const text = field.innerText.replace(/\n+$/, (end) => (end.length > 1 ? "/" : "")).replace(/\n+/g, "/");
      const card = field.closest(".composer");
      const [plus, send] = [".plus", ".send"].map((name) => box(card.querySelector(name)));
      const now = [text, { field: box(field), plus, send, card: box(card) }];
      if (JSON.stringify(now) !== JSON.stringify(was)) seen.push([Math.round(performance.now()), ...now]);
      was = now;
    }
    requestAnimationFrame(look);
  };
  look();
})()`;
/** What the copy shows while `body` runs, and a while after it. */
async function during({ viewer: { page } }: Sim, afterMs: number, body: () => Promise<unknown>) {
  await page.evaluate("void (seen.length = 0, window.begun = Math.round(performance.now()))");
  await body();
  await delay(afterMs);
  const [begun, looks] = (await page.evaluate("[begun, seen.splice(0)]")) as [number, Look[]];
  return looks.map(([at, text, boxes]): Look => [at - begun, text, boxes]);
}
const empty = async ({ keyboard }: Sim) => {
  await keyboard.press("Control+a");
  await keyboard.press("Backspace");
  await delay(1_800);
};

const sim = await startChatSim();
// The gateway and the viewer are the product's; the site, and what it is compared with, are this folder's.
process.chdir(resolve(args.product));
const timer = watchdog(240_000);
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("chat-sim-check"),
  password: "chat-sim-check-only",
  env: { MIRROR_START_URL: sim.address("/chat") },
});
await gateway.ready(60_000);

/** Somebody at a page, with the caret in its field. Each has a draft and a session of their own. */
async function at(page: SimPage, device: Device) {
  const options = { gateway, device, owner: `${device}-${page.replaceAll("/", "")}`, link: LINK };
  const there = await openSim(sim.address(page, { messages: 60 }), options);
  await there.viewer.page.evaluate(WATCH);
  await delay(1_500);
  await there.press("#composer");
  await delay(900);
  return there;
}

/** What was recorded in every frame of a coding conversation. */
async function acts(there: Sim): Promise<Record<string, Look[]>> {
  const { type, breakLine } = there;
  const oneLine = await during(there, 1_200, () => type("hello"));
  const firstEnter = await during(there, 2_200, breakLine);
  await empty(there);
  const second = await during(there, 2_200, async () => {
    await type("again");
    await delay(500);
    await breakLine();
    await delay(60);
    await type("next");
  });
  await empty(there);
  const wrapped = await during(there, 1_500, () =>
    type("a line that goes on until it wraps in the small box"),
  );
  return {
    "one line typed": oneLine,
    "first Enter": firstEnter,
    "second message, Enter and typed on": second,
    "wrapped by typing": wrapped,
  };
}

const isNear = (a: Box, b: Box) =>
  a === b || (a !== null && b !== null && a.every((px, at) => Math.abs(px - b[at]!) <= NEAR_PX));
/** The same text, or one with the next letter typed: which of that and the page's answer shows first is luck. */
const isText = (a: string, b: string) => {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.startsWith(short) && /^[^/]?$/.test(long.slice(short.length));
};
const isLike = (a: Boxes, b: Boxes) => PARTS.every((part) => isNear(a[part], b[part]));
/** Without the frames in which a letter came to the same text in the same layout. */
const states = (all: State[]) =>
  all.filter(([, text, layout], index) => {
    const last = all[index - 1];
    const isTypedOn = last?.[2] === layout && text.startsWith(last[1]);
    return !isTypedOn || index === all.length - 1;
  });
const say = (states: State[]) =>
  states.map(([at, text, layout]) => `${at} ms ${JSON.stringify(text)} ${layout}`).join("\n    ");

/** Types in a coding conversation; what is not as it was recorded. */
async function compareTyping(device: Device): Promise<string[]> {
  const there = await at(`/code/${device}`, device);
  const seen = await acts(there);
  await there.viewer.close();
  const { layouts, acts: was } = recorded[device];
  const nameOf = (boxes: Boxes) =>
    Object.entries(layouts).find(([, each]) => isLike(boxes, each))?.[0] ?? JSON.stringify(boxes);
  const problems: string[] = [];
  for (const [act, looks] of Object.entries(seen)) {
    const here = states(looks.map(([at, text, boxes]) => [at, text, nameOf(boxes)]));
    const real = was[act as keyof typeof was] as State[];
    const isSame =
      here.length === real.length &&
      here.every(([, text, layout], at) => isText(text, real[at]![1]) && layout === real[at]![2]);
    const stood = (list: State[], index: number) => list[index + 1]![0] - list[index]![0];
    const times = here.slice(1).map((_, index) => ({
      text: here[index]![1],
      // What more than a letter ends is as long as it took to type it.
      isTyped: here[index + 1]![1].length > here[index]![1].length + 1,
      here: stood(here, index),
      real: isSame ? stood(real, index) : 0,
    }));
    if (!isSame) problems.push(`${device}, ${act}: other states`);
    else
      for (const it of times)
        if (!it.isTyped && Math.abs(it.here - it.real) > FRAMES_MS)
          problems.push(
            `${device}, ${act}: "${it.text}" stood for ${it.here} ms, recorded ${it.real}`,
          );
    if (args.show || !isSame)
      console.log(`${device}, ${act}\n  recorded\n    ${say(real)}\n  here\n    ${say(here)}`);
    else
      console.log(
        `${device}, ${act}: ${here.length} states as recorded; they stood for ` +
          times.map((it) => `${it.here} (${it.real})`).join(", ") +
          " ms",
      );
  }
  return problems;
}

/** The composer of a new conversation, as it stands with a text in it. */
async function compareStanding(page: "/chat" | "/code"): Promise<string[]> {
  const there = await at(page, "phone");
  const problems: string[] = [];
  let typed: string[] = [];
  for (const [text, boxes] of Object.entries(recorded["phone pages"][page])) {
    const lines = text.split("/");
    for (const [index, line] of lines.entries()) {
      if (index < typed.length) continue;
      if (index > 0) await there.breakLine();
      await there.type(line);
    }
    typed = lines;
    await delay(1_500);
    const [[, shown, here]] = (await there.viewer.page.evaluate("[seen.at(-1)]")) as [Look];
    const isSame = shown === text && isLike(here, boxes);
    if (!isSame) problems.push(`phone, ${page}: ${JSON.stringify([shown, here])}, not ${text}`);
    console.log(`phone, ${page} with "${text}": ${isSame ? "" : "not "}as recorded`);
  }
  await there.viewer.close();
  return problems;
}

/** For how long the looks were such, and the highest field among them. */
function howLong(looks: Look[], isSuch: (look: Look) => boolean) {
  const ms = looks
    .map((look, index) => (isSuch(look) ? (looks[index + 1]?.[0] ?? look[0]) - look[0] : 0))
    .reduce((sum, each) => sum + each, 0);
  return { ms, height: Math.max(0, ...looks.filter(isSuch).map(([, , { field }]) => field![3]!)) };
}
/** What people saw on the real pages, on this version. */
async function measureFaults() {
  const LINE_PX = 22;
  const first = await at("/code/first", "phone");
  await first.type("hello");
  await delay(1_200);
  const isGone = ([, text]: Look) => !text.startsWith("hello");
  const one = howLong(await during(first, 3_000, first.breakLine), isGone);
  console.log(
    `phone, Enter after "hello": the text is gone for ${one.ms} ms, ` +
      `with ${Math.round(one.height / LINE_PX)} empty lines in its place`,
  );
  await first.viewer.close();

  const again = await at("/code/again", "phone");
  await again.type("hello");
  await delay(1_200);
  const four = await during(again, 3_000, async () => {
    for (let count = 0; count < 4; count++) {
      await again.breakLine();
      await delay(200);
    }
  });
  const many = howLong(four, isGone);
  console.log(
    `phone, Enter pressed four times: the text is gone for ${many.ms} ms, ` +
      `with ${Math.round(many.height / LINE_PX)} empty lines in its place`,
  );
  await empty(again);
  await again.type("again");
  await delay(1_200);
  const known = await during(again, 2_000, again.breakLine);
  const isNarrow = ([, , { field }]: Look) => field![0]! > 50 && field![3]! > 1.5 * LINE_PX;
  console.log(
    `phone, a later Enter: two lines in the row for ${howLong(known, isNarrow).ms} ms, ` +
      "then in the wide layout",
  );
  await again.viewer.close();

  const list = await at("/chat", "phone");
  const looks = await during(list, 3_000, async () => {
    await list.type("- first");
    await list.breakLine();
    await delay(75);
    await list.type("second");
  });
  const typed = looks.findIndex(([, text]) => text.endsWith("first"));
  const lost = howLong(looks.slice(typed), ([, text]) => !text.includes("first"));
  console.log(`phone, Enter in a list and typed on: the text is gone for ${lost.ms} ms`);
  await list.viewer.close();
}

try {
  const problems: string[] = [];
  if (args.faults) await measureFaults();
  else {
    for (const device of ["phone", "computer"] as const)
      if ((args.device ?? device) === device) problems.push(...(await compareTyping(device)));
    if (args.device !== "computer")
      problems.push(...(await compareStanding("/chat")), ...(await compareStanding("/code")));
    if (problems.length > 0) console.error(problems.join("\n"));
    else console.log("ok  the site's composer is as it was recorded on the real pages");
  }
  process.exitCode = problems.length > 0 ? 1 : 0;
} finally {
  clearTimeout(timer);
  await gateway.stop();
  sim.close();
}
process.exit();
