// Somebody works in the site to test on (fixtures/chat-sim) as in the chat pages that it stands for: a new
// chat and a coding conversation, on a phone and on a computer. They write lines and send them, type on while
// the answer is written, make a list, pick from the menu of commands, write a code block and a long draft
// that is there again after a reload. In every frame the field here is held against the page's
// (lib/typing-watch.mts), and at the end of each scene the text, here and there, and what was sent.
//
// With --picture they look at the page's picture: there it is what the page has got, but for a composer that
// comes late (gap), whose text is watched in the copy that is seen through the picture. The browser of a test
// has no window, so the picture is Chromium's own (Page.startScreencast), not read off a display as in
// production; what types into it is the same.
//
//   pnpm run test:chat-sim [--picture] [--device phone|computer] [--page chat|code] [--only <scene>,…]
//                          [--with clear=300&layout=move]
//
// `--with` is what the page's address says besides (fixtures/chat-sim/index.html).
import { parseArgs } from "node:util";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { openSim, startChatSim, type Device } from "./lib/chat-sim.mts";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { needsEncoder } from "./lib/encoder.mts";
import { slowLinkConfig } from "./lib/slow-link.mts";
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
if (picture) needsEncoder();
const LINK = { ...slowLinkConfig({ SMOKE_RTT_MS: "130", ...process.env }), handshakes: 2 };
const RTT_MS = LINK.rttMs;
const timer = watchdog(600_000);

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
const OPEN: Array<{ scene: RegExp; problem: RegExp; fault: string }> = [];
let [failures, ran] = [0, 0];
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
  ran += 1;
}

async function work(device: Device, page: "chat" | "code"): Promise<void> {
  const start = page === "chat" ? "/chat" : (`/code/${device}` as const);
  // A chat of its own begins with the first message; the coding conversation is a long one.
  const more = Object.fromEntries(new URLSearchParams(args.with));
  const address = sim.address(start, { messages: 200, speed: 80, ...more });
  /** Their own: a scene may make it slower. */
  const link = { ...LINK };
  const person = await openSim(address, {
    gateway,
    device,
    owner: `${device}-${page}`,
    link,
    picture,
  });
  const { viewer, remote, type, breakLine } = person;
  const problems: string[] = [];
  const watchHere = () =>
    watchTyping(viewer.page, { evaluate: remote }, { link, card: ".composer" });
  /** None on a picture. */
  let watch: TypingWatch | undefined;
  const allow = (what: Allowance, body: () => Promise<void>) =>
    watch === undefined ? body() : watch.allow(what, body);
  /**
   * The coding composer's text goes to another place with its second line, in the page as well: how far a
   * field may move is what the watch knows of one that stays where it is.
   */
  const faults = async (isLong = false) =>
    ((await watch?.faults()) ?? []).filter(
      (what) =>
        (!picture || what.includes(": text: ")) &&
        (page === "chat" || !what.includes(": place: the field")) &&
        // A long draft's bar to scroll with takes some of its width on a computer, in the page alone.
        !(isLong && device === "computer" && what.includes(": layout: the composer is")),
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
  const holds = async (want: string, withinMs = 6_000) => {
    const both = async () => {
      const there = await remote("sim.composer.text()");
      if (watch === undefined) return [there, there];
      return [there, await viewer.page.evaluate("__typingWatch.looks.at(-1)?.text")];
    };
    await waitFor(
      "the text",
      async () => (await both()).every((text) => text === want) || undefined,
      { timeoutMs: withinMs, pollMs: 50 },
    ).catch(async () => {
      const [there, here] = await both();
      if (there !== want) problems.push(`the page's field has ${differs(there, want)}`);
      if (here !== want) problems.push(`the field here has ${differs(here, want)}`);
    });
  };
  const { keyboard } = viewer.page;
  /** Sends what the field holds, and types on at once. */
  const send = async (text: string, next = "") => {
    await person.send();
    sent.push(text);
    if (next !== "") await type(next);
    /** The last message in sight. */
    const shown = async () => {
      const last = `[...document.querySelectorAll(".asked")].at(-1)?.querySelectorAll("p") ?? []`;
      const lines = picture
        ? await remote(`[...(${last})].map((p) => p.textContent)`)
        : await viewer.mirror.locator(".asked").last().locator("p").allTextContents();
      return (lines as string[]).join("\n");
    };
    await waitFor("the message", async () => (await shown()) === text || undefined, {
      timeoutMs: 5_000,
      pollMs: 50,
    }).catch(async () => problems.push(`the message shown is ${differs(await shown(), text)}`));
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
  /** Nothing is known here any more of what Enter does on the site. */
  const forget = async () => {
    if (picture) return;
    await viewer.page.reload();
    await viewer.shows((await remote("document.documentElement.dataset.page")) as string);
    await delay(1_500);
    watch = await watchHere();
  };
  const clear = async () => {
    await toField();
    await viewer.page.keyboard.press("Control+a");
    await viewer.page.keyboard.press("Backspace");
    await holds("");
    await wait();
  };

  /**
   * On a picture its copy has the field that is seen through it. Where a scene goes by what the person sees
   * there, which can be another text than the page's for a while, it is looked at as well.
   */
  const seen = (body: () => Promise<void>) => async () => {
    if (!picture) return body();
    watch = await watchHere();
    try {
      await body();
      problems.push(...(await faults()));
    } finally {
      watch = undefined;
    }
  };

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
    /**
     * The first Enter that this viewer sees, and on at once. Where it breaks the line, the text before it does
     * not go out of sight. Where it sends, that text is gone once the page has answered, and stays away.
     */
    async unknown() {
      const breaks = device === "phone";
      const [next, why] = breaks
        ? ["two", "what makes the list shows until the page has made it"]
        : ["二", "it is not known that Enter sends here until the page has answered it"];
      const made = asTyped(next).map((typed) => `\n${typed}`);
      // At once, or once the page has answered: its list is on its way then, and not here.
      const pauses: Array<[first: string, pauseMs: number]> = [
        ["one", 0],
        ["- one", 0],
      ];
      if (breaks) pauses.push(["- one", RTT_MS * 2]);
      for (const [first, pauseMs] of pauses) {
        await forget();
        await toField();
        const texts = [...asTyped(first), ...["", "\n", ...made].map((more) => first + more)];
        await allow(breaks ? { why, texts } : { why, isGuess: true }, async () => {
          await type(first);
          await keyboard.press("Enter");
          await delay(pauseMs);
          if (breaks) await type(next);
          else await person.compose("er", next);
          await wait();
        });
        if (!breaks) sent.push("one");
        await holds(breaks ? `one\n${next}` : next);
        if (!picture) {
          const { looks, enters } = (await viewer.page.evaluate("__typingWatch")) as {
            looks: Array<{ at: number; text: string }>;
            enters: number[];
          };
          const since = looks.filter(({ at }) => at >= enters[0]!);
          const gone = since.find(({ text }) => !text.includes("one"));
          const ms = Math.round((gone?.at ?? Infinity) - enters[0]!);
          if (breaks && gone)
            problems.push(`what was typed before Enter is gone ${ms} ms after it`);
          if (!breaks && ms > RTT_MS + 250)
            problems.push(`the message is there ${ms} ms after Enter`);
        }
        await answered();
        await clear();
      }
    },
    /**
     * The first Enter that this viewer sees, answered late, as nobody types on or a second one comes before
     * that: nothing goes out of sight but what the page has sent.
     */
    ...(!picture &&
      page === "chat" && {
        async slow() {
          const breaks = device === "phone";
          link.rttMs = 600;
          const answer = () => delay(link.rttMs * 2 + 400);
          try {
            for (const text of breaks ? ["one\n", "one\ntwo\nthree", "- one\ntwo"] : ["one"]) {
              await forget();
              await toField();
              await answer();
              // Its copy is asked for with the answer, and comes a round trip after that.
              const why = "what makes the list shows until the page's list is here";
              const isBehind = text.startsWith("- ") || undefined;
              await allow({ why, texts: asTyped(text), isBehind }, async () => {
                for (const [nth, line] of text.split("\n").entries()) {
                  if (nth > 0) await keyboard.press("Enter");
                  await type(line);
                  // The page's button is ready to send by then, or it is not.
                  if (nth === 0 && !isBehind) await answer();
                }
                if (!breaks) await keyboard.press("Enter");
                await answer();
              });
              if (!breaks) sent.push(text);
              await holds(breaks ? text.replace("- ", "") : "");
              await answered();
              problems.push(...(await faults()));
              await clear();
            }
          } finally {
            link.rttMs = RTT_MS;
          }
        },
      }),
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
      // As one looks at the page first, its field is seen through a picture by then.
      if (picture) await delay(1_000);
      await toField();
      await type("hello");
      await wait();
      await send("hello", "typed on");
      await answered();
      await send("typed on");
      await answered();
    },
    /**
     * The page has its new composer only a moment after the first message. What is typed until then goes
     * nowhere, and what is typed after that is in it: here as there, and at no time anything else.
     */
    async gap() {
      const start = page === "chat" ? "/chat" : "/code";
      const mount = 400;
      const line = "typed on beside the answer";
      for (const [pauseMs, isTwice] of [[0], [60], [300], [60, true]] as Array<[number, true?]>) {
        await person.visit(sim.address(start, { speed: 80, focus: 1, mount }));
        await begin();
        if (picture) {
          await delay(1_000);
          // The copy under it has the field that is seen through it.
          watch = await watchHere();
        }
        await toField();
        await type("hello");
        await wait();
        await person.send();
        sent.push("hello");
        // The one that sent is gone here by then, and the next one comes a round trip after the page's.
        const isNext = delay(mount - 50).then(() => watch!.restart());
        await delay(pauseMs);
        if (isTwice) await keyboard.press("Enter");
        else await type(line);
        await isNext;
        await wait();
        const has = String(await remote("sim.composer.text()"));
        if (isTwice ? has !== "" : has === "" || !line.endsWith(has))
          problems.push(`the page's field has ${JSON.stringify(has)} of what was typed`);
        await holds(has);
        await answered();
        problems.push(...(await faults()));
      }
      if (picture) watch = undefined;
    },
    ...(picture && {
      /** A press in the new composer in the middle of a word: that goes into it, and one goes on behind it. */
      async tapped() {
        const start = page === "chat" ? "/chat" : "/code";
        // Pressed at once, the field is not seen through the picture yet: its text comes by the hidden one.
        const rounds = [
          [1_000, 0],
          [1_000, 150],
          [1_000, 300],
          [0, 300],
        ] as Array<[number, number]>;
        for (const [lookMs, pauseMs] of rounds) {
          await person.visit(sim.address(start, { speed: 80, focus: 1, mount: 400 }));
          await begin();
          await delay(lookMs);
          await toField();
          await type("hello");
          await wait();
          await person.send(true);
          sent.push("hello");
          await delay(300);
          await person.compose("zhong");
          await delay(900);
          await person.toField();
          await delay(pauseMs);
          await type("abc");
          await wait();
          await holds("zhongabc");
          await answered();
        }
      },
      /** A word that is composed as the new composer comes: it stays whole, and ends there. */
      async whole() {
        const start = page === "chat" ? "/chat" : "/code";
        for (const pauseMs of [150, 300]) {
          await person.visit(sim.address(start, { speed: 80, focus: 1, mount: 400 }));
          await begin();
          await delay(1_000);
          await toField();
          await type("hello");
          await wait();
          await person.send(true);
          sent.push("hello");
          await delay(pauseMs);
          await person.compose("zhongguoren", "中国人");
          await wait();
          await holds("中国人");
          await answered();
          await send("中国人");
          await answered();
        }
      },
    }),
    /** The page does not take the message, as at a limit: it is here again soon, and one goes on with it. */
    refused: seen(async () => {
      const why = "a message is gone here until it is known that the page has it still";
      await toField();
      await type("hello");
      // No copy of the text is on its way by then, which would show it again.
      await delay(1_500);
      await remote("void (sim.options.refuse = true)");
      await allow({ why, texts: [""] }, async () => {
        await person.send(true);
        await delay(RTT_MS * 2);
        await holds("hello", 1_200);
      });
      // The empty field that was here is not the one of the next message.
      problems.push(...(await faults()));
      await watch?.restart();
      await remote("void (sim.options.refuse = false)");
      await toField();
      await type(" again");
      await holds("hello again");
      await send("hello again");
      await answered();
    }),
    /** Typed on at once, and then the text itself put right: what is sent the next time is what one sees. */
    corrected: seen(async () => {
      const why = "a message is gone here until it is known that the page has it still";
      await toField();
      await type("hello");
      await delay(1_500);
      await remote("void (sim.options.refuse = true)");
      await allow({ why, texts: ["", "x"] }, async () => {
        await person.send(true);
        await type("x");
        await holds("hellox", 2_000);
      });
      problems.push(...(await faults()));
      await watch?.restart();
      await toField();
      for (let count = 0; count < 3; count++) await keyboard.press("Backspace");
      await delay(200);
      await remote("void (sim.options.refuse = false)");
      await send("hel");
      await answered();
    }),
    ...(device === "computer" && {
      /** The first Enter of a site taken back at once: the message is there again, and one goes on behind it. */
      async undone() {
        // With the first message a chat gets another composer, which has nothing to take back.
        await toField();
        await type("first");
        await send("first");
        await answered();
        for (const pauseMs of [300, 700]) {
          await forget();
          await toField();
          await type("hello");
          await delay(1_000);
          const why = "what Enter did shows, and the undo of it, as the page tells of them";
          await allow({ why, texts: ["", "hello\n", "hello"], isGuess: true }, async () => {
            await keyboard.press("Enter");
            sent.push("hello");
            await keyboard.press("Control+z");
            await delay(pauseMs);
            await type("x");
            await wait();
          });
          await holds("hellox");
          await answered();
          await clear();
        }
      },
      /** The first Enter of a site, which the page does not take, and what was typed since taken back. */
      async back() {
        await forget();
        await toField();
        await type("hello");
        await delay(1_500);
        await remote("void (sim.options.refuse = true)");
        const texts = ["", "n", "ne", "x"].flatMap((typed) => [typed, `hello\n${typed}`]);
        const why = "a message is gone here until it is known that the page has it still";
        await allow({ why, texts, isGuess: true }, async () => {
          await keyboard.press("Enter");
          await type("ne");
          // The page has answered: the text before is gone, and what was typed since is taken back.
          await delay(RTT_MS);
          for (let count = 0; count < 2; count++) {
            await keyboard.press("Backspace");
            await delay(80);
          }
          await type("x");
          await delay(2_000);
          await holds("hellox");
        });
        problems.push(...(await faults()));
        await watch?.restart();
        await remote("void (sim.options.refuse = false)");
        await clear();
      },
    }),
    ...(!picture && {
      /** The page clears its field long after the press, with what was typed there since: that stays here. */
      async late() {
        await toField();
        await type("hello");
        await delay(1_500);
        await remote("void (sim.options.clear = 1_200)");
        const why =
          "a message shows again that the page has still, and goes with what was typed since";
        await allow({ why, texts: ["", ...asTyped("next"), "hellonext"] }, async () => {
          await person.send(true);
          sent.push("hello");
          await type("next");
          await delay(2_000);
          await holds("next");
        });
        await remote("void (sim.options.clear = 0)");
        await type(" word");
        await wait();
        await holds("next word");
        await answered();
        await send("next word");
        await answered();
      },
    }),
    /** A word that an input method begins at once after the press on Send. */
    async word() {
      await toField();
      await type("hello");
      await wait();
      await person.send(true);
      sent.push("hello");
      await delay(40);
      await person.compose("tianqi", "天气");
      await wait();
      await holds("天气");
      await answered();
      await send("天气");
      await answered();
    },
    /** A press on Send in the middle of a word: what the keyboard makes of that goes with it, and no more. */
    async cut() {
      // Open: on a picture, a word that comes late is taken for the next message.
      const rounds = [...(picture ? [] : [["你好", "on"]]), ["", "😊"]] as Array<[string, string]>;
      for (const [late, next] of rounds) {
        await toField();
        // An editor has nothing to send as long as a word is composed.
        await type("I say ");
        await wait();
        await person.compose("nihao");
        await person.send(true);
        sent.push("I say nihao");
        await delay(100);
        if (late !== "") await keyboard.insertText(late);
        await keyboard.insertText(next);
        await wait();
        await holds(next);
        await answered();
        await send(next);
        await answered();
      }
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
    ...(device === "phone" && {
      /** The page gives its new composer no focus: what is typed goes nowhere, and stays nowhere here. */
      async unfocused() {
        const start = page === "chat" ? "/chat" : "/code";
        await person.visit(sim.address(start, { speed: 80, focus: 0 }));
        await begin();
        await toField();
        await type("hello");
        await wait();
        const why = "what is typed shows until it is known that the page has no field for it";
        await allow({ why, texts: asTyped("typed on") }, async () => {
          await person.send();
          sent.push("hello");
          await type("typed on");
          await holds("", 1_000);
        });
        await toField();
        await type("again");
        await holds("again");
        await answered();
        await send("again");
        await answered();
      },
    }),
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
    /** A picture that was copied is pasted: into the field, and as one has only looked at the page. */
    ...(device === "computer" && {
      async image() {
        await viewer.page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        await viewer.page.evaluate(async () => {
          const canvas = Object.assign(document.createElement("canvas"), { width: 40, height: 30 });
          canvas.getContext("2d")!.fillRect(0, 0, 20, 30);
          const image = await new Promise<Blob>((done) => canvas.toBlob((blob) => done(blob!)));
          await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
        });
        const attached = `[...document.querySelectorAll(".attached img")].map((it) => it.naturalWidth).join()`;
        const comes = (want: string) =>
          waitFor("the picture", async () => (await remote(attached)) === want || undefined, {
            timeoutMs: 6_000,
            pollMs: 50,
          }).catch(async () =>
            problems.push(`the page has the pictures "${await remote(attached)}", not "${want}"`),
          );
        await toField();
        await type("look");
        await keyboard.press("Control+v");
        await comes("40");
        await holds("look");
        await person.press(".facts");
        await delay(RTT_MS * 2);
        await keyboard.press("Control+v");
        await comes("40,40");
        await clear();
      },
    }),
    /** Enter makes the block, over a paragraph that stays there: what is typed goes into the block. */
    /** Its words get elements of their own as the page colours them, under the caret as well. */
    async code() {
      const why = "what makes the code block shows until the page has made it";
      const paste = async (text: string) => {
        await viewer.page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        await viewer.page.evaluate((copied) => navigator.clipboard.writeText(copied), text);
        await keyboard.press("Control+v");
      };
      const line = "let a = 1";
      for (const pauseMs of [1_200, 0]) {
        await toField();
        const made = ["", "\n", ...asTyped(line).map((typed) => `\n${typed}`)];
        const texts = [...asTyped("```js"), ...made.map((more) => "```js" + more)];
        await allow({ why, texts, isBehind: true }, async () => {
          await type("```js");
          await delay(pauseMs);
          await breakLine();
          await delay(pauseMs);
          await type(line);
          await wait();
        });
        await type(";");
        await wait();
        await holds("let a = 1;\n");
        await breakLine();
        await type("let b");
        await wait();
        await paste(" = 2;\nlet c = 3;\n\nreturn 4");
        await wait();
        await type(";");
        await wait();
        const code = "let a = 1;\nlet b = 2;\nlet c = 3;\n\nreturn 4;";
        await holds(`${code}\n`);
        await send(code);
        await answered();
      }
    },
    /** The focus leaves the field before the page has coloured what was typed. */
    async left() {
      const why = "what makes the code block shows until the page has made it";
      await toField();
      await allow({ why, texts: asTyped("```js\n"), isBehind: true }, async () => {
        await type("```js");
        await breakLine();
        await wait();
      });
      await type("let a = 1");
      await person.press(".plus");
      await wait();
      await holds("let a = 1\n");
      await person.send(true);
      sent.push("let a = 1");
      await wait();
      await holds("");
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
      problems.push(...(await faults(true)));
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
    /** Reloaded while the page is still far behind what is in the field here: it keeps the whole draft. */
    async behind() {
      const line = "kept though the page is busy";
      await toField();
      await remote(`void addEventListener("input", () => {
        for (const until = performance.now() + 100; performance.now() < until; );
      })`);
      const why = "the page is busy";
      await allow({ why, texts: asTyped(line) }, async () => {
        await type(line, 15);
        await delay(1_000);
      });
      problems.push(...(await faults()));
      await person.reload();
      await begin();
      await holds(line);
      await toField();
      await keyboard.press("Control+End");
      await type(".");
      await wait();
      await send(`${line}.`);
    },
    /** The page reloads itself then: what it did not get is gone, and the bar says that until one types on. */
    async gone() {
      const line = "some of this is gone with the page";
      await toField();
      await remote(`{
        let count = 0;
        addEventListener("input", () => {
          for (const until = performance.now() + 100; performance.now() < until; );
          if (++count === 8) location.reload();
        });
      }`);
      const told = viewer.page.getByRole("button", { name: "输入未同步" });
      // Looked for from now on: it goes again with what is typed after the page is back.
      const isTold = told.waitFor({ timeout: 15_000 });
      const why = "the page is busy";
      await allow({ why, texts: asTyped(line), isBehind: true }, () =>
        person.load(() => type(line, 15)),
      );
      await isTold;
      await begin();
      const kept = String(await remote("sim.composer.text()"));
      await holds(kept);
      // The workbench may have covered the page as it takes it up anew: nobody presses on that.
      await viewer.page.locator(".mirror-status").waitFor({ state: "detached", timeout: 5_000 });
      await toField();
      await keyboard.press("Control+End");
      await type("again");
      await told.waitFor({ state: "hidden", timeout: 5_000 });
      await holds(`${kept}again`);
      await send(`${kept}again`);
    },
  };

  try {
    await begin();
    await delay(1_500);
    const names = Object.keys(scenes);
    // Not every scene is one of either device.
    for (const name of args.only?.split(",").filter((it) => names.includes(it)) ?? names) {
      const began = Date.now();
      await watch?.restart();
      [sent, before] = [[], Number(await remote("sentMessages.length"))];
      await scenes[name]!().catch((error: Error) => problems.push(error.message));
      problems.push(...(await faults(name === "draft")));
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
  process.exitCode = failures > 0 || ran === 0 ? 1 : 0;
} finally {
  clearTimeout(timer);
  await gateway.stop();
  sim.close();
}
process.exit();
