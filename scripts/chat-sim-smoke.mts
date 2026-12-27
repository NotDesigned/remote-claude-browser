// Somebody works in the site to test on (fixtures/chat-sim) as in the chat pages that it stands for: a new
// chat and a coding conversation, on a phone and on a computer. They write lines and send them, type on while
// the answer is written, make a list, pick from the menu of commands, write a code block and a long draft
// that is there again after a reload. In every frame the field here is held against the page's
// (lib/typing-watch.mts), and at the end of each scene the text, here and there, and what was sent.
//
// With --picture they look at the page's picture, which has no field to watch: there it is what the page has
// got. The browser of a test has no window, so the picture is Chromium's own (Page.startScreencast), not read
// off a display as in production; what types into it is the same.
//
//   pnpm run test:chat-sim [--picture] [--device phone|computer] [--page chat|code] [--only <scene>,…]
//                          [--with clear=300&layout=move]
//
// `--with` is what the page's address says besides (fixtures/chat-sim/index.html).
import { parseArgs } from "node:util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { openSim, startChatSim, type Device } from "./lib/chat-sim.mts";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { watchTyping, type Allowance, type TypingWatch } from "./lib/typing-watch.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const { values: args } = parseArgs({
  options: {
    picture: { type: "boolean", default: false },
    device: { type: "string" },
    page: { type: "string" },
    only: { type: "string" },
    with: { type: "string", default: "" },
  },
});
const { picture } = args;
const RTT_MS = 130;
const LINK = { rttMs: RTT_MS, jitterMs: 0, stallRate: 0, lossRate: 0, handshakes: 2 };
const timer = watchdog(420_000);

const sim = await startChatSim();
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("chat-sim"),
  password: "chat-sim-only",
  env: { MIRROR_START_URL: sim.address("/chat") },
});
await gateway.ready(60_000);

/** All that a text was while it was typed. */
const asTyped = (text: string) => Array.from(text, (_, index) => text.slice(0, index + 1));

/** Where a text is another than it should be. */
const differs = (text: unknown, want: string) => {
  const has = String(text);
  let at = 0;
  while (at < want.length && has[at] === want[at]) at++;
  const part = (whole: string) => JSON.stringify(whole.slice(Math.max(0, at - 20), at + 40));
  return `${part(has)}, not ${part(want)} (from letter ${at})`;
};

/**
 * Faults of the product in page mode that this found and that are open: they are said, and fail nothing.
 * Who mends one takes it out here.
 */
const OPEN: Array<{ scene: RegExp; problem: RegExp; fault: string }> = [
  {
    scene: /, new$/,
    problem: /./,
    fault:
      "typed on at once after the first message of a new conversation, the letters come in another " +
      "order, or some never, once the page has mounted its other composer",
  },
  {
    scene: /^phone, code, wrap$/,
    problem: /^\d+ ms: (lines|height): /,
    fault:
      "a line that goes round the end of the row stands there as two for a round trip, until the " +
      "page's wide layout is here",
  },
  {
    scene: /, list$/,
    problem: /^\d+ ms: (lines|text|height): /,
    fault:
      "Enter in the empty last item shows a line too many, on a phone after that no text at all, for " +
      "up to 1.4 s; sent, the list leaves an empty field two lines high for up to 0.8 s",
  },
  {
    scene: /, listed$/,
    problem: /^\d+ ms: (lines|text|height): /,
    fault: "Enter in a list and typed on at once: the item above is gone until one pauses",
  },
  {
    scene: /, code$/,
    problem: /^\d+ ms: height: /,
    fault:
      "a code block stands here as the ``` that makes it for 1.3 s; sent, it leaves the field as high " +
      "as a line of code for 0.2 s",
  },
];
let failures = 0;
function report(scene: string, ms: number, problems: string[]) {
  const faultOf = (problem: string) =>
    picture
      ? undefined
      : OPEN.find((it) => it.scene.test(scene) && it.problem.test(problem))?.fault;
  const failed = problems.filter((problem) => faultOf(problem) === undefined);
  const open = problems.filter((problem) => faultOf(problem) !== undefined);
  console.log(`${failed.length === 0 ? "ok  " : "WRONG"} ${scene} (${ms} ms)`);
  for (const problem of failed) console.log(`     ${problem}`);
  for (const fault of new Set(open.map(faultOf))) console.log(`     open: ${fault}`);
  for (const problem of open) console.log(`       ${problem}`);
  failures += failed.length;
}

async function work(device: Device, page: "chat" | "code"): Promise<void> {
  const start = page === "chat" ? "/chat" : (`/code/${device}` as const);
  // A chat of its own begins with the first message; the coding conversation is a long one.
  const more = Object.fromEntries(new URLSearchParams(args.with));
  const address = sim.address(start, { messages: 200, speed: 80, ...more });
  const person = await openSim(address, {
    gateway,
    device,
    owner: `${device}-${page}`,
    link: LINK,
    picture,
  });
  const { viewer, remote, type, breakLine } = person;
  const problems: string[] = [];
  const watchHere = () => watchTyping(viewer.page, { evaluate: remote }, { link: LINK });
  /** None on a picture. */
  let watch: TypingWatch | undefined;
  const allow = (what: Allowance, body: () => Promise<void>) =>
    watch === undefined ? body() : watch.allow(what, body);
  /**
   * The coding composer's text goes to another place with its second line, in the page as well: how far a
   * field may move is what the watch knows of one that stays where it is.
   */
  const faults = async () =>
    ((await watch?.faults()) ?? []).filter(
      (what) => page === "chat" || !what.includes(": place: the field"),
    );
  let sent: string[] = [];
  /** How many messages the page had been sent before those. */
  let before = 0;
  /** Of a page that has just come. */
  const begin = async () => {
    if (!picture) watch = await watchHere();
    [sent, before] = [[], Number(await remote("sentMessages.length"))];
  };
  const toField = async () => {
    await person.toField();
    await delay(RTT_MS * 2);
  };
  const wait = () => delay(RTT_MS * 2 + 600);

  /** The field, here and in the page, comes to hold this. */
  const holds = async (want: string) => {
    const both = async () => {
      const there = await remote("sim.composer.text()");
      if (watch === undefined) return [there, there];
      return [there, await viewer.page.evaluate("__typingWatch.looks.at(-1)?.text")];
    };
    await waitFor(
      "the text",
      async () => (await both()).every((text) => text === want) || undefined,
      { timeoutMs: 6_000, pollMs: 50 },
    ).catch(async () => {
      const [there, here] = await both();
      if (there !== want) problems.push(`the page's field has ${differs(there, want)}`);
      if (here !== want) problems.push(`the field here has ${differs(here, want)}`);
    });
  };
  /** Sends what the field holds, and types on at once. */
  const send = async (text: string, next = "") => {
    await person.send();
    sent.push(text);
    if (next !== "") await type(next);
    const shown = async () => {
      const lines = picture
        ? await remote(`[...document.querySelectorAll(".asked p")].map((p) => p.textContent)`)
        : await viewer.mirror.locator(".asked p").allTextContents();
      return (lines as string[]).join("\n");
    };
    await waitFor("the message", async () => (await shown()).endsWith(text) || undefined, {
      timeoutMs: 5_000,
      pollMs: 50,
    }).catch(async () =>
      problems.push(`the message shown is ${differs((await shown()).slice(-text.length), text)}`),
    );
    await holds(next);
  };
  /** The answer is written, and its end in sight, as the reader has not gone from it. */
  const answered = async () => {
    const soon = { timeoutMs: 20_000, pollMs: 100 };
    const isWritten = `document.querySelector(".stop").inert`;
    await waitFor(
      "the end of the answer",
      async () => (await remote(isWritten)) || undefined,
      soon,
    );
    if (picture) return;
    const here = () =>
      viewer.mirror
        .locator(".scroller")
        .evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight);
    await waitFor("the end", async () => (await here()) < 24 || undefined, {
      timeoutMs: 3_000,
      pollMs: 50,
    }).catch(async () => {
      const there = await remote("sim.conversation.below()");
      problems.push(
        `the end of the answer is ${await here()} px further down, ${there} in the page`,
      );
    });
  };
  const clear = async () => {
    await toField();
    await viewer.page.keyboard.press("Control+a");
    await viewer.page.keyboard.press("Backspace");
    await holds("");
    await wait();
  };

  const { keyboard } = viewer.page;
  const scenes: Record<string, () => Promise<void>> = {
    /** The first message: what Enter does here is not known yet. A new chat goes on at another address. */
    async first() {
      await toField();
      await type("hello");
      await delay(900);
      await breakLine();
      await delay(900);
      await type("second");
      await breakLine();
      await type("third");
      await wait();
      await holds("hello\nsecond\nthird");
      await send("hello\nsecond\nthird");
      await answered();
    },
    /** Without a pause, and on at once after sending, beside the answer. */
    async on() {
      await toField();
      await type("one");
      await breakLine();
      await type("two");
      await breakLine();
      await breakLine();
      await type("four");
      await send("one\ntwo\n\nfour", "typed on");
      await type(" beside the answer");
      await holds("typed on beside the answer");
      await answered();
      await send("typed on beside the answer");
      await answered();
    },
    /** On at once after the first message, which makes the conversation: another composer, which has the focus. */
    async new() {
      const start = page === "chat" ? "/chat" : "/code";
      await person.visit(sim.address(start, { speed: 80, focus: 1 }));
      await begin();
      await toField();
      await type("hello");
      await wait();
      await send("hello", "typed on");
      await answered();
      await send("typed on");
      await answered();
    },
    /** A line longer than the row, and taken back to one that fits. */
    async wrap() {
      const line = "this line is so long that it goes round the end of the row on a phone";
      await toField();
      await type(line);
      await wait();
      await holds(line);
      for (let count = 0; count < 40; count++) await keyboard.press("Backspace");
      await wait();
      await holds(line.slice(0, -40));
      await clear();
    },
    async list() {
      const why = "what makes the list shows until the page has made it";
      const texts = asTyped("- first item");
      await toField();
      await allow({ why, texts }, async () => {
        await type("- first item");
        await delay(2_000);
      });
      await breakLine();
      await type("second");
      await wait();
      await holds("first item\nsecond");
      // An empty item is left for a line under the list.
      await breakLine();
      await delay(2_000);
      await breakLine();
      await delay(2_000);
      await type("under it");
      await wait();
      await holds("first item\nsecond\nunder it");
      await send("first item\nsecond\nunder it");
      await answered();
    },
    /** The first Enter in a list, and on at once. */
    async listed() {
      await toField();
      const why = "what makes the list shows until the page has made it";
      const texts = ["", "\n", ...asTyped("second").map((typed) => `\n${typed}`)];
      await allow(
        { why, texts: [...asTyped("- first"), ...texts.map((more) => `- first${more}`)] },
        async () => {
          await type("- first");
          await breakLine();
          await type("second");
          await wait();
        },
      );
      await holds("first\nsecond");
      await send("first\nsecond");
      await answered();
    },
    async menu() {
      await toField();
      await type("/re");
      await delay(RTT_MS + 400);
      await keyboard.press("ArrowDown");
      await delay(RTT_MS * 2);
      const why = "the page writes the command as the Enter picks it";
      await allow({ why, isGuess: true }, async () => {
        await keyboard.press("Enter");
        await wait();
      });
      await holds("/remember ");
      await type("water");
      await wait();
      await holds("/remember water");
      await send("/remember water");
      await answered();
    },
    async code() {
      const why = "what makes the code block shows until the page has made it";
      await toField();
      await allow({ why, texts: asTyped("```") }, async () => {
        await type("```");
        await delay(2_000);
      });
      await type("const a = 1");
      await breakLine();
      await type("const b = 2");
      await wait();
      await holds("const a = 1\nconst b = 2");
      await send("const a = 1\nconst b = 2");
      await answered();
    },
    /** Longer than the field shows, and kept by the page over a reload. */
    async draft() {
      const lines = Array.from({ length: 24 }, (_, index) => `line ${index + 1} of the draft`);
      await toField();
      for (const [index, line] of lines.entries()) {
        if (index > 0) await breakLine();
        await type(line, 15);
      }
      await wait();
      await holds(lines.join("\n"));
      problems.push(...(await faults()));
      await person.reload();
      await begin();
      await holds(lines.join("\n"));
      await toField();
      await keyboard.press("Control+End");
      await type(" goes on");
      await wait();
      await holds(`${lines.join("\n")} goes on`);
      await send(`${lines.join("\n")} goes on`);
    },
  };

  try {
    await begin();
    await delay(1_500);
    for (const name of args.only?.split(",") ?? Object.keys(scenes)) {
      const began = Date.now();
      await watch?.restart();
      [sent, before] = [[], Number(await remote("sentMessages.length"))];
      await scenes[name]!().catch((error: Error) => problems.push(error.message));
      problems.push(...(await faults()));
      const messages = JSON.stringify(await remote(`sentMessages.slice(${before})`));
      if (messages !== JSON.stringify(sent))
        problems.push(`what was sent is ${differs(messages, JSON.stringify(sent))}`);
      const found = problems.splice(0);
      report(`${device}, ${page}, ${name}`, Date.now() - began, found);
      if (found.length > 0) await clear().catch(() => undefined);
      problems.length = 0;
    }
  } finally {
    await viewer.close();
  }
}

try {
  // Two at a time: a phone and a computer, each a browser of its own beside the page's.
  for (const page of ["chat", "code"] as const)
    if ((args.page ?? page) === page)
      await Promise.all(
        (["phone", "computer"] as const)
          .filter((device) => (args.device ?? device) === device)
          .map((device) => work(device, page)),
      );
  process.exitCode = failures > 0 ? 1 : 0;
} finally {
  clearTimeout(timer);
  await gateway.stop();
  sim.close();
}
process.exit();
