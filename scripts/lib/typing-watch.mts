// Looks at a field that is typed in, here and on the page, at every frame, and judges the two
// afterwards. A smoke that reads both once everything has arrived does not see what a person does
// meanwhile: a text that goes and comes back, lines that nobody typed.
//
// The page takes what is typed one by one, and later; so whatever the field here shows, the page's must
// have held, or come to hold, in the same order. While the person's text goes out it is ahead of the
// page, and behind it where the page changes its field itself. The rules:
//   text    the field here shows no text that the page's neither has had nor gets: none is gone that was
//           typed and not sent, none is there twice, and no message that was sent is there again.
//           What Enter does in a field only the page knows: at the first one, and only there, the field
//           may be wrong until the page has answered, a round trip and ANSWER_MS; but as long as nothing
//           is typed after it, the text is not gone in the first HOLD_MS
//   lines   nor is it ever taller than the page's with what was typed, or with what was typed before, but for
//           the one line that the first Enter may have broken, as one types on in that before the page has
//           answered; or lower than that with the same text, but for a line that goes round the end of its row,
//           which it does in the page for the moment until that has another layout for it
//   height  its box is as high as the page's, a round trip and SETTLE_MS later at the latest
//   break   where the page breaks a line at Enter, that shows a round trip and ANSWER_MS later at the latest
//   layout  what is in the composer (`card`) beside the lines, the place of the field and of its buttons and
//           the room around them, is as on the page, no later than that; and where the page changes it for a
//           line break, the two show in one step, STEP_MS apart at most, unless one types on or presses
//           something; and so do they for a line that goes round the end of its row, also as one types on
//   focus   it does not come back to a field that the person left by a press, unless that sent the text, they
//           type on, or the page brings it
//   caret   the line of the caret is in sight, CARET_MS later at the latest; and the caret stands where the
//           page's does, once neither has changed for a round trip and REST_MS
//   place   the field moves on the screen by no more than the height that it gains or loses, but for a new
//           layout, also over a phone's keyboard, and the page's send button stays in sight
// Letters that an IME composes are not the page's yet: what they are put in place of counts. Where a run knows better, it says
// so (`allow`), and why: which texts the field may show that the page never has, or that it may be behind
// the page.
import type { Page } from "playwright";
import type { SlowLinkConfig } from "./slow-link.mts";

const ANSWER_MS = 100;
const SETTLE_MS = 300;
const HOLD_MS = 300;
const STEP_MS = 50;
const CARET_MS = 100;
/** The person's caret is told once it stands still (SELECTION_SETTLE_MS), and then walked there. */
const REST_MS = 900;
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
  /** The composer beside its lines: how much higher it is, and where the field and the buttons are in it. */
  layout: string;
  isFocused: boolean;
  /** Where in the text the caret is; null while the field has no focus. */
  caret: number | null;
  /** Its line is in the part that shows, and that part is there on the screen. */
  isCaretSeen: boolean;
  top: number;
  bottom: number;
  isSendSeen: boolean;
  isComposing: boolean;
}
interface Trail {
  looks: Look[];
  allowed: Array<Allowance & { from: number; to: number }>;
  /** Enter was pressed at these times, and the field, or something else. */
  enters: number[];
  presses: Array<{ at: number; isField: boolean; isSend: boolean }>;
  /** Shift+Enter was, and any key. */
  breaks: number[];
  keys: number[];
  /** These messages were sent. */
  sent: Array<{ at: number; text: string }>;
  end: number;
}

/** What a field may show, beginning in some stretch of time, that is not the page's. */
export interface Allowance {
  why: string;
  /** These texts, and no other, for as long as it takes. */
  texts?: string[];
  /** What the page's field has had since the last message was sent, though more was typed here since. */
  isBehind?: true;
  /** Any, until the page has answered the Enter before it, as at the first one. */
  isGuess?: true;
}

/** A string, so that the bundler's helpers stay out of it. `where`: the document the field is in. */
const LOOK = String.raw`(selector, where, card) => {
  const trail = (window.__typingWatch = { looks: [], allowed: [], enters: [], presses: [], breaks: [], keys: [], sent: [], end: 0 });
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
  let replaced = "";
  const selected = (doc) => {
    const field = doc.activeElement;
    if (field?.value !== undefined) return field.value.slice(field.selectionStart, field.selectionEnd);
    const selection = doc.getSelection();
    return selection?.rangeCount ? textOf(selection.getRangeAt(0).cloneContents()) : "";
  };
  const known = new WeakSet();
  const listen = (doc) => {
    if (known.has(doc)) return;
    known.add(doc);
    doc.addEventListener("compositionstart", () => (replaced = selected(doc)), true);
    doc.addEventListener("compositionupdate", (event) => (composed = event.data ?? ""), true);
    doc.addEventListener("compositionend", () => (composed = replaced = ""), true);
    const enter = () => trail.enters.push(now());
    doc.addEventListener("keydown", (event) => event.key === "Enter" && !event.shiftKey && enter(), true);
    doc.addEventListener("beforeinput", (event) => event.inputType === "insertParagraph" && enter(), true);
    const isIn = (target, selector) => !!target.closest?.(selector);
    const press = ({ target }) => trail.presses.push({ at: now(), isField: isIn(target, selector), isSend: isIn(target, "#send") });
    const typed = (event) => {
      trail.keys.push(now());
      if (event.key === "Enter" && event.shiftKey) trail.breaks.push(now());
    };
    for (const type of ["keydown", "beforeinput", "compositionstart"]) doc.addEventListener(type, typed, true);
    doc.addEventListener("pointerdown", press, true);
  };
  // A text area does not say where its lines are: a copy of its text does, which is not in the page.
  const ruler = document.createElement("div");
  const areaLine = (field, caret) => {
    const style = field.ownerDocument.defaultView.getComputedStyle(field);
    for (const name of ["font", "letter-spacing", "padding", "line-height", "word-break", "tab-size"])
      ruler.style.setProperty(name, style.getPropertyValue(name));
    ruler.style.cssText += ";position:fixed;left:0;top:0;visibility:hidden;box-sizing:border-box;white-space:pre-wrap;overflow-wrap:break-word;width:" + field.clientWidth + "px";
    const mark = document.createElement("span");
    mark.textContent = "\u200b";
    ruler.replaceChildren(field.value.slice(0, caret), mark, field.value.slice(caret));
    if (!ruler.isConnected) document.body.append(ruler);
    const { top, bottom } = mark.getBoundingClientRect();
    return { top: top - field.scrollTop, bottom: bottom - field.scrollTop };
  };
  const look = () => {
    const doc = where();
    const field = doc?.querySelector(selector);
    if (!field) return;
    listen(doc);
    const box = field.getBoundingClientRect();
    const view = doc.defaultView;
    const isFocused = field.contains(doc.activeElement);
    let text, tall, caret = null, line = null, part = null;
    if (field.value !== undefined) {
      text = field.value;
      tall = field.scrollHeight;
      caret = field.selectionDirection === "backward" ? field.selectionStart : field.selectionEnd;
      if (doc !== document && field.nodeName === "TEXTAREA") {
        line = areaLine(field, caret);
        part = { top: 0, bottom: field.clientHeight };
      }
    } else {
      text = textOf(field);
      const all = doc.createRange();
      all.selectNodeContents(field);
      tall = all.getBoundingClientRect().height;
      const { focusNode: node, focusOffset: offset } = doc.getSelection() ?? {};
      let shown = field.parentElement;
      while (shown && shown !== doc.body && view.getComputedStyle(shown).overflowY === "visible") shown = shown.parentElement;
      part = shown === doc.body ? null : shown?.getBoundingClientRect();
      if (node && field.contains(node)) {
        const at = doc.createRange();
        at.setStart(node, offset);
        // An empty line has no rectangle of its own.
        line = at.getClientRects()[0] ?? (node.childNodes[offset] ?? node).getBoundingClientRect?.();
        const before = doc.createRange();
        before.setStart(field, 0);
        before.setEnd(node, offset);
        const until = before.cloneContents();
        // Between two nodes: after a break it is in the next line.
        let inner = until;
        for (let up = node; up !== field && inner.lastChild; up = up.parentNode) inner = inner.lastChild;
        if (node.nodeType === 1) inner.append("|");
        caret = Math.min(text.length, textOf(until).length - (node.nodeType === 1 ? 1 : 0));
      }
    }
    if (composed && caret !== null) {
      const from = text.slice(caret - composed.length, caret) === composed ? caret - composed.length : text.lastIndexOf(composed);
      if (from >= 0) text = text.slice(0, from) + replaced + text.slice(from + composed.length);
    }
    const isCaretSeen = !line || !part || (line.bottom > part.top + 2 && line.top < part.bottom - 2);
    // On the screen: the replay's page is drawn smaller or larger in its frame.
    const frame = view.frameElement;
    const outer = frame?.getBoundingClientRect();
    const scale = frame ? outer.width / frame.offsetWidth : 1;
    const onScreen = (y) => Math.round((outer?.top ?? 0) + y * scale);
    const seen = field.value === undefined && part ? part : box;
    const send = doc.querySelector("#send")?.getBoundingClientRect();
    const around = card && field.closest(card)?.getBoundingClientRect();
    const placed = around
      ? [
          around.height - (seen.bottom - seen.top),
          ...[box.left - around.left, box.width, around.bottom - seen.bottom],
          ...[...field.closest(card).querySelectorAll("button")].flatMap((node) => {
            const it = node.getBoundingClientRect();
            return [it.left - around.left, it.width, it.height, around.bottom - it.bottom];
          }),
        ]
      : [];
    const visible = window.visualViewport;
    const next = {
      text: text.replace(/\u00a0/g, " "),
      tall: Math.round(tall),
      box: Math.round(box.height),
      layout: placed.map(Math.round).join(" "),
      isFocused,
      caret: isFocused && !composed ? caret : null,
      isCaretSeen,
      top: onScreen(seen.top),
      bottom: onScreen(seen.bottom),
      isSendSeen: !send || onScreen(send.bottom) <= visible.offsetTop + visible.height + 1,
      isComposing: composed !== "",
    };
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
const THERE = String.raw`(selector, sentIn, card) => {
  const { look, trail, now } = (${LOOK})(selector, () => document, card);
  let told = window[sentIn]?.length ?? 0;
  const see = () => {
    for (const text of (window[sentIn] ?? []).slice(told)) trail.sent.push({ at: now(), text });
    told = window[sentIn]?.length ?? 0;
    look();
  };
  new MutationObserver(see).observe(document, { subtree: true, childList: true, characterData: true });
  document.addEventListener("input", () => queueMicrotask(see), true);
  document.addEventListener("selectionchange", see);
  see();
}`;

const isSame = (a: string, b: string) => {
  // What the fixture's input rules make other text of, once the page has it.
  const plain = (text: string) => text.replace(/^- /gm, "").replace(/[-—*]/g, "");
  return plain(a) === plain(b);
};
/** The same, but for what rounding makes of it. */
const isLike = (one: string, other: string) => {
  const [here, there] = [one, other].map((layout) => layout.split(" ").map(Number));
  return (
    here!.length === there!.length && here!.every((px, index) => Math.abs(px - there![index]!) <= 2)
  );
};
const show = (text: string) => JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text);

/** The looks for as long as these things of them stay the same, each with its end. */
const stretches = ({ looks, end }: Trail, ...keys: Array<keyof Look>) =>
  looks
    .filter((look, index) => keys.some((key) => look[key] !== looks[index - 1]?.[key]))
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
   * what a page took along that cleared it late, until it is typed there again. Each from when it does.
   */
  let typedOn: string[] = [];
  let taken = "";
  const states = there.looks.map((look, index) => {
    const next = there.looks[index + 1]?.at ?? Infinity;
    if (look.text === "") taken = typedOn.at(-1) ?? taken;
    else if (look.text.startsWith(taken)) taken = "";
    const sent = there.sent
      .filter(({ at, text }) => at < next && look.at - at < 10_000 && look.text.startsWith(text))
      .map(({ at, text }) => ({ text: look.text.slice(text.length), from: at }));
    typedOn = sent.map(({ text }) => text);
    const whole = [look.text, taken + look.text].map((text) => ({ text, from: look.at }));
    return { ...look, texts: [...whole, ...sent] };
  });
  let at = 0;
  /** Since when the field has shown what is not the page's, and what of it is worst. */
  let wrong = null as {
    from: number;
    what: string;
    shown: string;
    has: string;
    looks: Look[];
  } | null;
  const hadPage = ({ at, text }: Look) => {
    const sent = there.sent.filter((message) => message.at <= at).at(-1)?.at ?? 0;
    return states.some((state) => state.at >= sent && state.at <= at && state.text === text);
  };
  const allowedAt = (at: number) => here.allowed.filter(({ from, to }) => from <= at && at <= to);
  const behind = (look: Look) => allowedAt(look.at).some((it) => it.isBehind) && hadPage(look);
  /** Not yet answered: and nothing is written into a word that an IME composes, only after it. */
  const isGuessed = (from: number, end: number) => {
    const enter = here.enters.filter((at) => at <= from).at(-1) ?? -Infinity;
    const isDone = ({ at, isComposing }: Look) => at >= enter + trip && !isComposing;
    const answered = Math.max(enter + trip, here.looks.find(isDone)?.at ?? here.end);
    return allowedAt(from).some((it) => it.isGuess) && end <= answered + ANSWER_MS;
  };
  /**
   * The page may send that text; until it has told, that is in sight, and under it what was typed since,
   * which the page gets as a line of its own, as all that it has, or after a text that it kept.
   */
  const isBroken = ({ at, text, tall }: Look) => {
    const [before, line, ...more] = text.split("\n");
    if (at < first || at > first + trip + ANSWER_MS || !line || more.length > 0) return false;
    const isTyped = there.looks.some((state) => {
      const isKept = state.text.startsWith(before!);
      const rest = isKept ? state.text.slice(before!.length) : state.text;
      return [rest, ...state.text.split("\n").slice(1)].some((part) => part.startsWith(line));
    });
    const isHigh = ({ tall: high, text: has }: Look) =>
      has.startsWith(before!) && tall <= high + 3 * HALF_A_LINE_PX;
    return isTyped && there.looks.some(isHigh);
  };
  const right = (end: number) => {
    if (wrong === null) return;
    const { from, what, shown, has, looks } = wrong;
    wrong = null;
    // Until the page has answered the first Enter, and no longer.
    const isGone = looks.some(({ text, isComposing }) => text === "" && !isComposing);
    const isEarly = from < first + HOLD_MS && isGone;
    if (from >= first && end <= first + trip + ANSWER_MS && !isEarly) return;
    const isAllowed = ({ texts }: Allowance) => looks.every(({ text }) => texts?.includes(text));
    if (isGuessed(from, end) || allowedAt(from).some(isAllowed)) return;
    const since =
      from >= first ? `, from ${Math.round(from - first)} ms after the first Enter` : "";
    const ms = Math.round(end - from);
    fault(
      from,
      `text: ${what || "it is not the page's"} for ${ms} ms${since}: the field shows ${shown}, the page has ${has}`,
    );
  };
  for (const [index, look] of here.looks.entries()) {
    // Nothing comes to the page while the link is down.
    const next = there.looks.find((state) => state.at > look.at)?.at ?? look.at;
    const later = states.findIndex(
      (state, n) =>
        n >= at &&
        state.at <= next + trip + TAKEN_MS &&
        // An empty field is not one whose text is sent much later.
        state.texts.some(
          ({ text, from }) =>
            from <= Math.max(state.at, look.at + trip + TAKEN_MS) && isSame(text, look.text),
        ),
    );
    // Taller than what the page has now, or will have of what is typed: never, not even at first.
    const reach = states.filter(
      (state, n) => n >= at - 1 && (n <= at || state.at <= look.at + trip + SETTLE_MS),
    );
    const most = Math.max(0, ...reach.map(({ tall }) => tall));
    const isOne = isGuessed(look.at, look.at) || isBroken(look);
    if (look.tall > most + HALF_A_LINE_PX && !look.isComposing && !isOne)
      fault(
        look.at,
        `lines: the field shows ${show(look.text)} ${look.tall} px high, the page has no more than ${most} px (${show(states[at]?.text ?? "")})`,
      );
    // Not against a page that has a sent message still, which is gone here.
    const same = states[later];
    const moved = there.looks.find(
      (state) => same !== undefined && state.at > same.at && !isLike(state.layout, same.layout),
    );
    const isPassing = same !== undefined && moved !== undefined && moved.at - same.at < SETTLE_MS;
    const isLower = same !== undefined && isSame(same.text, look.text) && !isPassing;
    const least = isLower ? same.tall : 0;
    if (look.tall < least - HALF_A_LINE_PX && !look.isComposing && !behind(look))
      fault(
        look.at,
        `lines: the field shows ${show(look.text)} ${look.tall} px high, and the page ${least} px`,
      );
    if (behind(look) || later >= 0) {
      if (!behind(look)) at = later;
      right(look.at);
      continue;
    }
    const has = states[at]?.text ?? "";
    const back = there.sent.find(
      ({ at, text }) => at < look.at && text !== "" && look.text.includes(text),
    );
    const isGone = has.length > look.text.length;
    const what = back ? "a message that was sent is back" : isGone ? "typed text is gone" : "";
    const looks = [...(wrong?.looks ?? []), look];
    if (wrong === null || (wrong.what === "" && what !== ""))
      wrong = { from: wrong?.from ?? look.at, what, shown: show(look.text), has: show(has), looks };
    else wrong.looks = looks;
    if (index === here.looks.length - 1) right(here.end);
  }
  for (const { at, isCaretSeen, end } of stretches(here, "isCaretSeen"))
    if (!isCaretSeen && end - at > CARET_MS)
      fault(at, `caret: its line is out of sight for ${Math.round(end - at)} ms`);
  for (const { at, isSendSeen, end } of stretches(here, "isSendSeen"))
    if (!isSendSeen && here.looks[0]!.isSendSeen)
      fault(at, `place: the send button is out of sight for ${Math.round(end - at)} ms`);
  for (const [index, { at, top, bottom, layout }] of here.looks.entries()) {
    const last = here.looks[index - 1];
    if (last === undefined || !isLike(last.layout, layout)) continue;
    const [up, down] = [top - last.top, bottom - last.bottom];
    const grown = Math.abs(bottom - top - (last.bottom - last.top));
    if (Math.max(Math.abs(up), Math.abs(down)) > grown + 2)
      fault(at, `place: the field moved from ${last.top}-${last.bottom} to ${top}-${bottom} px`);
  }
  // Where both have come to rest, with the same text.
  for (const one of stretches(here, "caret", "text"))
    for (const other of stretches(there, "caret", "text")) {
      const rest = Math.min(one.end, other.end) - Math.max(one.at, other.at);
      if (rest < trip + REST_MS || one.caret === null || other.caret === null) continue;
      if (one.text === other.text && one.caret !== other.caret)
        fault(
          Math.max(one.at, other.at) + trip + REST_MS,
          `caret: it stands at ${one.caret} of ${show(one.text)}, the page's at ${other.caret}`,
        );
    }
  /** Every moment here, against all that the page has around it. */
  const follows = (key: "box" | "layout", isNear: (here: Look, there: Look) => boolean) => {
    const theirs = stretches(there, key);
    return stretches(here, key).flatMap((look) => {
      if (allowedAt(look.at).some((it) => it.isBehind)) return [];
      let from = look.at;
      for (const [index, state] of theirs.entries()) {
        const isLast = index === theirs.length - 1;
        if (!isNear(look, state) || state.at - trip - SETTLE_MS > from) continue;
        from = isLast ? Infinity : Math.max(from, state.end + trip + SETTLE_MS);
      }
      const ms = Math.round(look.end - from);
      return ms > 0 ? [{ look, from, ms }] : [];
    });
  };
  for (const { look, from, ms } of follows(
    "box",
    (one, other) => Math.abs(one.box - other.box) <= 2,
  ))
    if (!isGuessed(from, look.end))
      fault(from, `height: the field is ${look.box} px high for ${ms} ms, the page's is not`);
  for (const { look, from, ms } of follows("layout", (one, other) =>
    isLike(one.layout, other.layout),
  ))
    // Shorter than that it is on its way (a transition).
    if (ms > STEP_MS)
      fault(from, `layout: the composer is ${look.layout} for ${ms} ms, the page's is not`);
  /** The looks with another layout than before; not those that go on with that, bit by bit. */
  const moves = here.looks.filter(
    ({ at, layout }, index) =>
      index > 0 && !isLike(layout, here.looks[index - 1]!.layout) && at > start,
  );
  const steps = moves.filter(({ at }, index) => index === 0 || at - moves[index - 1]!.at > STEP_MS);
  for (const enter of [...here.enters, ...here.breaks]) {
    const first = here.looks.findLastIndex(({ at }) => at <= enter);
    const last = here.looks[first];
    const index = here.looks.findIndex((look, n) => n > first && look.text !== last?.text);
    const shown = here.looks[index];
    if (last === undefined || allowedAt(enter).length > 0) continue;
    const isBreak = ({ text }: Look, n: number, all: Look[]) => text === `${all[n - 1]?.text}\n`;
    const theirs = there.looks.find((look, n, all) => look.at >= enter && isBreak(look, n, all));
    // Typed on, or another key than that one's.
    if (theirs === undefined || shown?.text !== `${last.text}\n` || shown.isComposing) continue;
    const due = Math.max(enter + trip, theirs.at + link.rttMs / 2 + late);
    if (shown.at > due + ANSWER_MS)
      fault(enter, `break: the line breaks ${Math.round(shown.at - enter)} ms after Enter`);
    const next = here.looks.slice(index).find(({ text }) => text !== shown.text)?.at ?? Infinity;
    const until = Math.min(next, shown.at + trip + SETTLE_MS);
    for (const { at } of steps) {
      if (at < enter || at > until || Math.abs(at - shown.at) <= STEP_MS) continue;
      // Nor after a press, before which the field shows all that it will.
      if (here.presses.some((press) => press.at > enter && press.at < at)) continue;
      const ms = Math.round(Math.abs(at - shown.at));
      const when = at < shown.at ? "after" : "before";
      fault(shown.at, `layout: the line breaks ${ms} ms ${when} the composer moves`);
    }
  }
  const breaksIn = (text: string) => text.split("\n").length;
  for (const [index, { at, text, tall, layout }] of here.looks.entries()) {
    const last = here.looks[index - 1];
    if (last === undefined || tall < last.tall + HALF_A_LINE_PX || !isLike(layout, last.layout))
      continue;
    if (breaksIn(text) !== breaksIn(last.text)) continue;
    const wait = Math.round((steps.find((step) => step.at > at)?.at ?? Infinity) - at);
    if (wait > STEP_MS && wait < trip + SETTLE_MS)
      fault(at, `layout: a line goes round the row ${wait} ms before the composer moves`);
  }
  for (const { at, isField, isSend } of here.presses) {
    if (isField || isSend) continue;
    const back = here.presses.find((press) => press.isField && press.at > at)?.at ?? Infinity;
    const since = here.looks.filter((look) => look.at >= at && look.at < back);
    const left = since.findIndex(({ isFocused }) => !isFocused);
    const again = left < 0 ? undefined : since.slice(left).find(({ isFocused }) => isFocused);
    if (again === undefined || here.keys.some((key) => key > at && key <= again.at)) continue;
    const known = Math.max(again.at, at + trip);
    if (there.looks.findLast((look) => look.at <= known)?.isFocused) continue;
    fault(
      again.at,
      `focus: it is in the field again ${Math.round(again.at - at)} ms after a press elsewhere`,
    );
  }
  return faults.sort((a, b) => a.at - b.at).map(({ what }) => what);
}

/** Watches the field from now on. */
export async function watchTyping(
  viewer: Page,
  page: { evaluate(expression: string): Promise<unknown> },
  { selector = "#composer", sentIn = "sentMessages", card = "", link }: WatchOptions,
) {
  const [field, sent, around] = [selector, sentIn, card].map((name) => JSON.stringify(name));
  await page.evaluate(`(${THERE})(${field}, ${sent}, ${around})`);
  await viewer.evaluate(`(${LOOK})(${field}, () => ${HERE}, ${around}).look()`);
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
  /** While `body` runs, the field may begin to show this. */
  const allow = async (what: Allowance, body: () => Promise<void>) => {
    console.log(`watch: ${what.texts?.join(" | ") ?? "another text"} is allowed: ${what.why}`);
    const now = `performance.timeOrigin + performance.now()`;
    const allowed = `{ from: ${now}, to: 1e15, ...${JSON.stringify(what)} }`;
    await viewer.evaluate(`__typingWatch.allowed.push(${allowed}); 0`);
    await body();
    await viewer.evaluate(`__typingWatch.allowed.at(-1).to = ${now}`);
  };
  /** Whatever was seen until now does not count. */
  const restart = async () => {
    for (const side of [viewer, page]) await side.evaluate(`__typingWatch.looks.length = 0`);
  };
  return { faults, allow, restart };
}
export type TypingWatch = Awaited<ReturnType<typeof watchTyping>>;
interface WatchOptions {
  selector?: string;
  /** The page's list of the messages sent, by its name on the window. */
  sentIn?: string;
  /** What the field stands in with its buttons. */
  card?: string;
  link: SlowLinkConfig;
}
