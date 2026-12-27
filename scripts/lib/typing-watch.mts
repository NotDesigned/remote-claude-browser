// Looks at a field that is typed in, here and on the page, at every frame, and judges the two
// afterwards. A smoke that reads both once everything has arrived does not see what a person does
// meanwhile: a text that goes and comes back, lines that nobody typed.
//
// The page takes what is typed one by one, and later; so whatever the field here shows, the page's must
// have held, or come to hold, in the same order. While the person's text goes out it is ahead of the
// page, and behind it where the page changes its field itself. Four rules:
//   text    the field here shows no text that the page's neither has had nor gets: none is gone that was
//           typed and not sent, none is there twice, and no message that was sent is there again.
//           What Enter does in a field only the page knows: at the first one, and only there, the field
//           may be wrong until the page has answered, a round trip and ANSWER_MS
//   lines   nor is it ever taller than the page's with what was typed, or with what was typed before
//   height  its box is as high as the page's, a round trip and SETTLE_MS later at the latest
//   caret   the line of the caret is in sight, CARET_MS later at the latest
// Letters that an IME composes are not the page's yet, and are left out.
import type { Page } from "playwright";
import type { SlowLinkConfig } from "./slow-link.mts";

const ANSWER_MS = 100;
const SETTLE_MS = 300;
const CARET_MS = 100;
/** What is typed is at the page by then, however busy the two are. */
const TAKEN_MS = 500;
/** Less than this is no line. */
const HALF_A_LINE_PX = 8;

/** A field from one change of it to the next. */
interface Look {
  at: number;
  text: string;
  /** How high its text is, and its box. */
  tall: number;
  box: number;
  /** The line of the caret is in the part that shows. */
  isCaretSeen: boolean;
  isComposing: boolean;
}
interface Trail {
  looks: Look[];
  /** From when to when the text may be wrong, for so long at a time. */
  excused: Array<{ from: number; to: number; most: number }>;
  /** Enter was pressed at these times, and these messages were sent. */
  enters: number[];
  sent: Array<{ at: number; text: string }>;
  end: number;
}

/** A string, so that the bundler's helpers stay out of it. `where`: the document the field is in. */
const LOOK = String.raw`(selector, where) => {
  const trail = (window.__typingWatch = { looks: [], excused: [], enters: [], sent: [], end: 0 });
  const BLOCK = /^(P|DIV|LI|H[1-6]|PRE|BLOCKQUOTE|UL|OL)$/;
  const textOf = (node) => {
    if (node.nodeType === 3) return node.data;
    if (node.nodeName === "BR") return /trailing/i.test(node.className) ? "" : "\n";
    const nodes = [...node.childNodes];
    if (nodes.length === 1 && nodes[0].nodeName === "BR") return "";
    let text = "";
    let wasBlock = false;
    nodes.forEach((child, index) => {
      const isBlock = BLOCK.test(child.nodeName);
      if (index > 0 && (isBlock || wasBlock)) text += "\n";
      text += textOf(child);
      wasBlock = isBlock;
    });
    return text;
  };
  const now = () => performance.timeOrigin + performance.now();
  let composed = "";
  const known = new WeakSet();
  const listen = (doc) => {
    if (known.has(doc)) return;
    known.add(doc);
    doc.addEventListener("compositionupdate", (event) => (composed = event.data ?? ""), true);
    doc.addEventListener("compositionend", () => (composed = ""), true);
    const enter = () => trail.enters.push(now());
    doc.addEventListener("keydown", (event) => event.key === "Enter" && !event.shiftKey && enter(), true);
    doc.addEventListener("beforeinput", (event) => event.inputType === "insertParagraph" && enter(), true);
  };
  const look = () => {
    const doc = where();
    const field = doc?.querySelector(selector);
    if (!field) return;
    listen(doc);
    const box = field.getBoundingClientRect();
    const selection = doc.getSelection();
    let text, tall, isCaretSeen = true;
    if (field.value !== undefined) {
      text = field.value;
      tall = field.scrollHeight;
    } else {
      text = textOf(field);
      const all = doc.createRange();
      all.selectNodeContents(field);
      tall = all.getBoundingClientRect().height;
      const { focusNode: node, focusOffset: offset } = selection ?? {};
      if (node && field.contains(node)) {
        const caret = doc.createRange();
        caret.setStart(node, offset);
        // An empty line has no rectangle of its own.
        const line = caret.getClientRects()[0] ?? (node.childNodes[offset] ?? node).getBoundingClientRect?.();
        let shown = field.parentElement;
        while (shown && shown !== doc.body && getComputedStyle(shown).overflowY === "visible") shown = shown.parentElement;
        const part = shown === doc.body ? null : shown?.getBoundingClientRect();
        if (line && part) isCaretSeen = line.bottom > part.top + 2 && line.top < part.bottom - 2;
        if (composed) {
          const before = doc.createRange();
          before.setStart(field, 0);
          before.setEnd(node, offset);
          const end = textOf(before.cloneContents()).length;
          const from = text.slice(end - composed.length, end) === composed ? end - composed.length : text.lastIndexOf(composed);
          if (from >= 0) text = text.slice(0, from) + text.slice(from + composed.length);
        }
      }
    }
    const next = { text: text.replace(/\u00a0/g, " "), tall: Math.round(tall), box: Math.round(box.height), isCaretSeen, isComposing: composed !== "" };
    const last = trail.looks.at(-1);
    if (!last || Object.keys(next).some((key) => next[key] !== last[key])) trail.looks.push({ at: now(), ...next });
    trail.end = now();
  };
  // As it was painted, after all that a frame does.
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = look;
  const frame = () => {
    port2.postMessage(0);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  return { look, trail, now };
}`;

/** The field here: the replay's own, whichever it is by then. */
const HERE = `document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe")?.contentDocument`;
/** The page's, looked at after every change: several keys may come to it within one frame. */
const THERE = String.raw`(selector, sentIn) => {
  const { look, trail, now } = (${LOOK})(selector, () => document);
  let told = window[sentIn]?.length ?? 0;
  const see = () => {
    for (const text of (window[sentIn] ?? []).slice(told)) trail.sent.push({ at: now(), text });
    told = window[sentIn]?.length ?? 0;
    look();
  };
  new MutationObserver(see).observe(document, { subtree: true, childList: true, characterData: true });
  document.addEventListener("input", () => queueMicrotask(see), true);
  see();
}`;

const isSame = (a: string, b: string) => {
  // What the fixture's input rules make other text of, once the page has it.
  const plain = (text: string) => text.replace(/[-—*]/g, "");
  return plain(a) === plain(b);
};
const show = (text: string) => JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text);

/** The looks for as long as one thing of them stays the same, each with its end. */
const stretches = ({ looks, end }: Trail, key: keyof Look) =>
  looks
    .filter((look, index) => look[key] !== looks[index - 1]?.[key])
    .map((look, index, all) => ({ ...look, end: all[index + 1]?.at ?? end }));

/** What of the field typed in here broke a rule, first things first. */
export function judge(here: Trail, there: Trail, link: SlowLinkConfig): string[] {
  // Both ways may stand still for once (slow-link.mts).
  const stalled = link.stallRate > 0 ? 1_200 : 0;
  const lost = link.lossRate > 0 ? 2 * Math.max(200, 2 * link.rttMs) : 0;
  const late = 2 * link.jitterMs + stalled + lost;
  const trip = link.rttMs + late;
  const faults: Array<{ at: number; what: string }> = [];
  const start = here.looks[0]?.at ?? 0;
  const first = here.enters[0] ?? Infinity;
  const fault = (at: number, what: string) =>
    faults.push({ at, what: `${Math.round(at - start)} ms: ${what}` });

  /**
   * What the page's field holds; without a message sent from it that it has not cleared yet; and with
   * what a page took along that cleared it late, until it is typed there again.
   */
  let typedOn: string[] = [];
  let taken = "";
  const states = there.looks.map((look, index) => {
    const next = there.looks[index + 1]?.at ?? Infinity;
    if (look.text === "") taken = typedOn.at(-1) ?? taken;
    else if (look.text.startsWith(taken)) taken = "";
    typedOn = there.sent
      .filter(({ at, text }) => at < next && look.at - at < 10_000 && look.text.startsWith(text))
      .map(({ text }) => look.text.slice(text.length));
    return { ...look, texts: [look.text, taken + look.text, ...typedOn] };
  });
  let at = 0;
  /** Since when the field has shown what is not the page's, and what of it is worst. */
  let wrong = null as { from: number; what: string; shown: string; has: string } | null;
  const right = (end: number) => {
    if (wrong === null) return;
    const { from, what, shown, has } = wrong;
    wrong = null;
    // Until the page has answered the first Enter, and no longer.
    if (from >= first && end <= first + trip + ANSWER_MS) return;
    if (here.excused.some((it) => it.from <= from && end <= Math.min(it.to, from + it.most + late)))
      return;
    const since =
      from >= first ? `, from ${Math.round(from - first)} ms after the first Enter` : "";
    const ms = Math.round(end - from);
    fault(
      from,
      `text: ${what || "it is not the page's"} for ${ms} ms${since}: the field shows ${shown}, the page has ${has}`,
    );
  };
  for (const [index, look] of here.looks.entries()) {
    const later = states.findIndex(
      (state, n) =>
        n >= at &&
        state.at <= look.at + trip + TAKEN_MS &&
        state.texts.some((text) => isSame(text, look.text)),
    );
    // Taller than what the page has now, or will have of what is typed: never, not even at first.
    const reach = states.filter(
      (state, n) => n >= at - 1 && (n <= at || state.at <= look.at + trip + SETTLE_MS),
    );
    const most = Math.max(0, ...reach.map(({ tall }) => tall));
    if (look.tall > most + HALF_A_LINE_PX && !look.isComposing)
      fault(
        look.at,
        `lines: the field shows ${show(look.text)} ${look.tall} px high, the page has no more than ${most} px (${show(states[at]?.text ?? "")})`,
      );
    if (later >= 0) {
      at = later;
      right(look.at);
      continue;
    }
    const has = states[at]?.text ?? "";
    const back = there.sent.find(
      ({ at, text }) => at < look.at && text !== "" && look.text.includes(text),
    );
    const isGone = has.length > look.text.length;
    const what = back ? "a message that was sent is back" : isGone ? "typed text is gone" : "";
    if (wrong === null || (wrong.what === "" && what !== ""))
      wrong = { from: wrong?.from ?? look.at, what, shown: show(look.text), has: show(has) };
    if (index === here.looks.length - 1) right(here.end);
  }
  for (const { at, isCaretSeen, end } of stretches(here, "isCaretSeen"))
    if (!isCaretSeen && end - at > CARET_MS)
      fault(at, `caret: its line is out of sight for ${Math.round(end - at)} ms`);
  // Every moment here, against all the heights the page's box has around it.
  const boxes = stretches(there, "box");
  for (const { at, box, end } of stretches(here, "box")) {
    let from = at;
    for (const [index, state] of boxes.entries()) {
      const isLast = index === boxes.length - 1;
      if (Math.abs(state.box - box) > 2 || state.at - trip - SETTLE_MS > from) continue;
      from = isLast ? Infinity : Math.max(from, state.end + trip + SETTLE_MS);
    }
    const ms = Math.round(end - from);
    if (ms > 0) fault(from, `height: the field is ${box} px high for ${ms} ms, the page's is not`);
  }
  return faults.sort((a, b) => a.at - b.at).map(({ what }) => what);
}

/** Watches the field from now on. */
export async function watchTyping(
  viewer: Page,
  page: { evaluate(expression: string): Promise<unknown> },
  { selector = "#composer", sentIn = "sentMessages", link }: WatchOptions,
) {
  await page.evaluate(`(${THERE})(${JSON.stringify(selector)}, ${JSON.stringify(sentIn)})`);
  await viewer.evaluate(`(${LOOK})(${JSON.stringify(selector)}, () => ${HERE}).look()`);
  const trailOf = `JSON.stringify(window.__typingWatch)`;
  /** What broke a rule. */
  const faults = async (): Promise<string[]> => {
    const here = JSON.parse((await viewer.evaluate(trailOf)) as string) as Trail;
    const there = JSON.parse((await page.evaluate(trailOf)) as string) as Trail;
    if (process.env.SMOKE_DEBUG)
      for (const [name, { looks }] of Object.entries({ here, there }))
        for (const { at, ...look } of looks)
          console.log(
            `watch ${name} ${Math.round(at - here.looks[0]!.at)} ${JSON.stringify(look)}`,
          );
    return judge(here, there, link);
  };
  /** While `body` runs, the text may be wrong for up to `most` ms at a time: `why` is in the log. */
  const excuse = async (why: string, most: number, body: () => Promise<void>) => {
    console.log(`watch: for up to ${most} ms at a time, ${why}`);
    const now = `performance.timeOrigin + performance.now()`;
    await viewer.evaluate(
      `__typingWatch.excused.push({ from: ${now}, to: 1e15, most: ${most} }); 0`,
    );
    await body();
    await viewer.evaluate(`__typingWatch.excused.at(-1).to = ${now}`);
  };
  return { faults, excuse };
}
export type TypingWatch = Awaited<ReturnType<typeof watchTyping>>;
interface WatchOptions {
  selector?: string;
  /** The page's list of the messages sent, by its name on the window. */
  sentIn?: string;
  link: SlowLinkConfig;
}
