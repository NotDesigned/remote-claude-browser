// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { Mod } from "@mirror/protocol";
import {
  brokenLines,
  commonEnds,
  compact,
  holds,
  inBlock,
  mapOffset,
  planHybridEdit,
  play,
  playInput,
  restoreOps,
  walkOps,
  walkStart,
  type FieldState,
  type HybridOp,
  type Sel,
} from "./hybrid-plan";

/** What a field holds once it has taken the ops, one after the other. */
const simulate = (state: FieldState, ops: readonly HybridOp[]): FieldState =>
  ops.reduce(play, state);

const at = (text: string, anchor: number, head = anchor): FieldState => ({ text, anchor, head });
/** The edit's ops, checked to make the page's field what the person's field holds. */
const plan = (prev: FieldState, next: FieldState, key?: string, shift = false) => {
  const ops = planHybridEdit(prev, next, key === undefined ? null : { key, shift });
  expect(simulate(prev, ops)).toEqual(next);
  return ops;
};
const count = (ops: HybridOp[], key: string) =>
  ops.filter((op) => op.t === "key" && op.key === key).length;

/** A field's state written with | for the caret, or [ ] around a selection. */
const field = (text: string): FieldState => {
  const [anchor, head] = [text.search(/[|[]/), text.search(/[|\]]/)];
  return at(text.replace(/[|[\]]/g, ""), anchor, text.includes("[") ? head - 1 : head);
};
const back = (count: number) =>
  Array.from({ length: count }, () => ({ t: "key", key: "Backspace" }) as const);
const forward = (count: number) =>
  Array.from({ length: count }, () => ({ t: "key", key: "Delete" }) as const);
const insert = (text: string): HybridOp => ({ t: "insert", text });
const char = (text: string): HybridOp => ({ t: "char", text });

describe("an edit next to the caret, told as a keyboard would", () => {
  it.each<[string, string, string, string | undefined, HybridOp[]]>([
    ["a space, as its key", "ab|", "ab |", " ", [char(" ")]],
    ["text no key just typed", "ab|", "abc|", undefined, [insert("c")]],
    ["another character than the key's", "ab|", "abé|", "e", [insert("é")]],
    ["a soft keyboard's word", "say |", "say hello |", "o", [insert("hello ")]],
    ["at a caret in the middle", "a|c", "ab|c", "b", [char("b")]],
    ["the same character as the next", "a|bc", "ab|bc", "b", [char("b")]],
    ["into an empty field", "|", "x|", "x", [char("x")]],
    ["an IME's text", "pinyin |", "pinyin 你好|", undefined, [insert("你好")]],
    ["an emoji", "smile |", "smile 😀|", undefined, [insert("😀")]],
    ["a family of emoji", "|", "👩‍👩‍👧|", undefined, [insert("👩‍👩‍👧")]],
    ["several lines pasted", "x|", "xone\ntwo|", undefined, [insert("one\ntwo")]],
    ["a word deleted back", "one two|", "one |", undefined, back(3)],
    ["an emoji deleted back", "a😀|", "a|", undefined, back(1)],
    ["a family of emoji deleted back", "a👩‍👩‍👧|", "a|", undefined, back(1)],
    ["a flag deleted forward", "|🇨🇳b", "|b", undefined, forward(1)],
    ["deleted back in the middle", "abc|def", "ab|def", undefined, back(1)],
    ["Chinese characters deleted back", "你好世界|", "你好|", undefined, back(2)],
    ["everything deleted", "hello|", "|", undefined, back(5)],
    ["deleted on both sides", "ab|cd", "a|d", undefined, [...back(1), ...forward(1)]],
    ["an autocorrected word", "fix teh |", "fix the |", undefined, [...back(3), insert("he ")]],
    [
      "a word composed again (Gboard)",
      "hello wrold|",
      "hello world|",
      undefined,
      [...back(4), insert("orld")],
    ],
    ["typed over a selection", "a[bc]d", "ax|d", "x", [char("x")]],
    ["a selection deleted", "a[bc]d", "a|d", undefined, back(1)],
    ["everything selected and typed over", "[hello]", "y|", "y", [char("y")]],
  ])("%s", (_name, prev, next, key, ops) => {
    expect(plan(field(prev), field(next), key)).toEqual(ops);
  });

  it.each([
    ["a word, the caret left where the keyboard left it", "fix teh |", "fix the| "],
    ["a word away from the caret", "teh cat sat|", "the cat sat|"],
    ["after the caret", "|ab xyz", "|ab xz"],
    ["an IME's reconversion", "我想去北京|", "我想去背景|"],
    ["two dashes made one", "a --|", "a —|"],
    ["text with an emoji suggestion", "love |", "❤️ |"],
    ["the caret moved with the edit", "ab|", "|abc"],
    ["an edit starting outside the selection", "ab[cd]", "x|"],
  ])("ends where the person's field did: %s", (_name, prev, next) => {
    plan(field(prev), field(next));
  });

  it("selects the range instead once that takes more than 48 presses", () => {
    const count = (length: number) =>
      plan(field(`${"y".repeat(length)}|`), field("|")).filter(
        (op) => op.t === "key" && op.key === "Backspace",
      ).length;
    expect(count(48)).toBe(48);
    expect(count(49)).toBe(1);
  });

  it("never splits a surrogate pair where the texts begin to differ", () => {
    expect(commonEnds("a😀", "a😃")).toEqual({ prefix: 1, suffix: 0 });
    expect(commonEnds("😀b", "😃b")).toEqual({ prefix: 0, suffix: 1 });
    expect(commonEnds("abc", "abc")).toEqual({ prefix: 3, suffix: 0 });
  });

  it("counts code points in a browser without Intl.Segmenter", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    try {
      const without = await import("./hybrid-plan");
      // A flag is one grapheme but two code points.
      expect(without.planHybridEdit(field("a🇯🇵|"), field("a|"))).toEqual(back(2));
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("hybrid edit plans", () => {
  it("types a key's character as that key, an IME's or a keyboard's word as text", () => {
    expect(plan(at("hell", 4), at("hello", 5), "o")).toEqual([{ t: "char", text: "o" }]);
    expect(plan(at("ni ", 3), at("ni 你好", 5))).toEqual([{ t: "insert", text: "你好" }]);
  });

  it("deletes backward, forward, a word and a line", () => {
    expect(plan(at("hello", 5), at("hell", 4))).toEqual([{ t: "key", key: "Backspace" }]);
    expect(plan(at("hello", 0), at("ello", 0))).toEqual([{ t: "key", key: "Delete" }]);
    // Alt+Backspace (deleteWordBackward).
    expect(count(plan(at("one two", 7), at("one ", 4)), "Backspace")).toBe(3);
    // Cmd+Backspace (deleteSoftLineBackward) over more than 48 graphemes: selected, then deleted.
    const line = "x".repeat(80);
    const ops = plan(at(line, 80), at("", 0));
    expect(ops.filter((op) => op.t === "key" && op.key === "Backspace")).toHaveLength(1);
  });

  it("replaces a selection with what is typed over it, or deletes it", () => {
    expect(plan(at("say hello now", 4, 9), at("say bye now", 7))).toEqual([
      { t: "insert", text: "bye" },
    ]);
    expect(plan(at("say hello now", 9, 4), at("say  now", 4))).toEqual([
      { t: "key", key: "Backspace" },
    ]);
  });

  it("puts an autocorrect of the word before the caret right (insertReplacementText)", () => {
    // "teh " -> "the ": deleted back to where it differs and typed again from the caret.
    const ops = plan(at("I saw teh ", 10), at("I saw the ", 10));
    expect(ops.at(-1)).toEqual({ t: "insert", text: "he " });
  });

  it("types dictation's words and a paste of several lines at the caret", () => {
    expect(plan(at("Note: ", 6), at("Note: buy milk and eggs", 23))).toEqual([
      { t: "insert", text: "buy milk and eggs" },
    ]);
    const pasted = "line 1\nline 2\nline 3";
    expect(plan(at("ab", 1), at(`a${pasted}b`, 1 + pasted.length))).toEqual([
      { t: "insert", text: pasted },
    ]);
  });

  it("sends Shift+Enter's line break as the key", () => {
    expect(plan(at("ab", 2), at("ab\n", 3), "Enter", true)).toEqual([
      { t: "newline", shift: true },
    ]);
  });

  it("edits a multi-paragraph editing host, a paragraph break counting as one", () => {
    // Merging two paragraphs with Backspace at the start of the second.
    expect(plan(at("one\ntwo", 4), at("onetwo", 3))).toEqual([{ t: "key", key: "Backspace" }]);
    // Typing in the first paragraph while the caret is there.
    expect(plan(at("one\ntwo", 3), at("ones\ntwo", 4), "s")).toEqual([{ t: "char", text: "s" }]);
  });

  it("selects an edit far from the caret and types over it", () => {
    const text = "a".repeat(100) + " middle " + "b".repeat(100);
    const next = text.replace("middle", "centre");
    // The person's caret was at the start; something replaced a word in the middle.
    const ops = plan(at(text, 0), at(next, 0));
    expect(ops.filter((op) => op.t === "insert")).toEqual([{ t: "insert", text: "centr" }]);
    // Walked there from the nearer place it can start: the caret, or an end of the field.
    expect(ops.length).toBeLessThan(115);
  });

  it("leaves the page's selection where the person's is after the edit", () => {
    const ops = plan(at("abc", 3), at("abcd", 4, 1));
    expect(ops.filter((op) => op.t === "key" && op.shift === true)).toHaveLength(3);
  });

  it("is right for random edits and selections", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const alphabet = ["a", "b", " ", "\n", "é", "👍", "中"];
    const word = (n: number) =>
      Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join("");
    for (let round = 0; round < 400; round++) {
      const text = word(random(30));
      const a = random(text.length + 1);
      const h = random(4) === 0 ? random(text.length + 1) : a;
      const from = Math.min(a, h) + random(Math.abs(h - a) + 1);
      const to = Math.min(text.length, from + random(5));
      const inserted = word(random(6));
      const nextText = text.slice(0, from) + inserted + text.slice(to);
      const caret = random(nextText.length + 1);
      const prev = at(text, a, h);
      const next = at(nextText, caret);
      // Offsets that split a surrogate pair are no caret a person can have.
      const splits = (value: string, offset: number) =>
        offset > 0 && /[\ud800-\udbff]/.test(value[offset - 1] ?? "") && offset < value.length;
      if (splits(text, a) || splits(text, h) || splits(nextText, caret)) continue;
      const ops = planHybridEdit(prev, next);
      expect(simulate(prev, ops), JSON.stringify({ prev, next })).toEqual(next);
    }
  });
});

describe("hybrid selection moves", () => {
  it("walks the caret with arrows, Shift held to select", () => {
    expect(walkOps("hello", { anchor: 5, head: 5 }, { anchor: 3, head: 3 })).toEqual([
      { t: "key", key: "ArrowLeft" },
      { t: "key", key: "ArrowLeft" },
    ]);
    const select = walkOps("hello world", { anchor: 0, head: 0 }, { anchor: 6, head: 11 });
    expect(simulate(at("hello world", 0), select)).toEqual(at("hello world", 6, 11));
    // A backward selection (a drag to the left, a long press's handle).
    const back = walkOps("hello world", { anchor: 11, head: 11 }, { anchor: 11, head: 6 });
    expect(simulate(at("hello world", 11), back)).toEqual(at("hello world", 11, 6));
  });

  it("collapses a selection from its nearer end", () => {
    expect(walkOps("hello world", { anchor: 0, head: 11 }, { anchor: 11, head: 11 })).toEqual([
      { t: "key", key: "ArrowRight" },
    ]);
  });

  it("selects all with Select All", () => {
    expect(walkOps("hello", { anchor: 2, head: 2 }, { anchor: 0, head: 5 })).toEqual([
      { t: "selectAll" },
    ]);
  });

  it("starts from an end of the field when the page's caret is not known", () => {
    const text = "x".repeat(50);
    const ops = walkOps(text, null, { anchor: 48, head: 48 });
    expect(ops.slice(0, 2)).toEqual([{ t: "selectAll" }, { t: "key", key: "ArrowRight" }]);
    expect(count(ops, "ArrowLeft")).toBe(2);
    expect(simulate(at(text, 13), ops)).toEqual(at(text, 48));
    expect(walkOps("", null, { anchor: 0, head: 0 })).toEqual([]);
    // Nothing is counted from an end of a text that may have more before it, or after it.
    const from = { anchor: 40, head: 40 };
    const near = { anchor: 1, head: 1 };
    expect(walkOps(text, from, near)).toHaveLength(3);
    expect(walkOps(text, from, near, true)).toEqual(Array(39).fill({ t: "key", key: "ArrowLeft" }));
    expect(walkOps("ab", null, near, true)).toEqual([
      ...[{ t: "selectAll" }, { t: "key", key: "ArrowRight" }],
      { t: "key", key: "ArrowLeft" },
    ]);
  });

  it("moves nothing when the selection is where it should be", () => {
    expect(walkOps("abc", { anchor: 1, head: 2 }, { anchor: 1, head: 2 })).toEqual([]);
    // All of it, whichever end the caret is at: the page says 0 to 3 again after each Select All.
    expect(walkOps("abc", { anchor: 0, head: 3 }, { anchor: 3, head: 0 })).toEqual([]);
  });

  it("knows where its arrows set out", () => {
    const text = "x".repeat(50);
    const start = (from: Sel | null, to: number, end = to) =>
      walkStart(walkOps(text, from, { anchor: to, head: end }), text, from?.head ?? 0);
    expect(start({ anchor: 30, head: 30 }, 28)).toBe(30);
    // By way of the nearer end.
    expect(start({ anchor: 45, head: 45 }, 3)).toBe(0);
    expect(start(null, 48)).toBe(50);
    // Select All alone leaves the caret, and the boxes around it, where they were.
    expect(start({ anchor: 30, head: 30 }, 0, 50)).toBe(null);
  });
});

describe("an input on its way to the page", () => {
  const press = (key: string, mods = 0, kind: "down" | "up" = "down", text?: string) =>
    ({ t: "key", tab: "t", kind, key, code: key, mods, ...(text && { text }) }) as const;

  it("does in the field what a keyboard does there", () => {
    const field = at("abc", 3);
    expect(playInput(field, { t: "text", tab: "t", insert: "de" })).toEqual(at("abcde", 5));
    expect(playInput(field, press("d"))).toEqual(at("abcd", 4));
    expect(playInput(field, press("D", Mod.Shift, "down", "D"))).toEqual(at("abcD", 4));
    expect(playInput(field, press("Enter"))).toEqual(at("abc\n", 4));
    expect(playInput(field, press("Backspace"))).toEqual(at("ab", 2));
    expect(playInput(field, press("ArrowLeft", Mod.Shift))).toEqual(at("abc", 3, 2));
    expect(playInput(field, press("a", Mod.Ctrl))).toEqual(at("abc", 0, 3));
    for (const nothing of [press("d", 0, "up"), press("Shift", Mod.Shift)])
      expect(playInput(field, nothing)).toEqual(field);
  });

  it("is not known for what is no typing", () => {
    for (const other of [press("Tab"), press("ArrowUp"), press("b", Mod.Ctrl), press("a", Mod.Alt)])
      expect(playInput(at("abc", 3), other)).toBeNull();
  });
});

describe("page changes and Enter", () => {
  it("maps the caret through the page's own change", () => {
    // An input rule: "--" became "—" just before the caret.
    expect(mapOffset("a--", "a—", 3)).toBe(2);
    // The composer cleared after sending.
    expect(mapOffset("hello", "", 5)).toBe(0);
    // A change after the caret leaves it.
    expect(mapOffset("ab cd", "ab cde", 1)).toBe(1);
    // A change around the caret puts it after the new text.
    expect(mapOffset("# title", "title", 1)).toBe(0);
    // Letters that the page writes otherwise are where they were.
    expect(mapOffset("hello", "HELLO", 2)).toBe(2);
  });

  it("types back only what the page lost of the text typed after Enter", () => {
    // The page cleared after all of it had landed.
    expect(restoreOps("", null, "world", 5)).toEqual([{ t: "insert", text: "world" }]);
    // It cleared after "wor": "ld" came after the clear.
    const ops = restoreOps("ld", { anchor: 2, head: 2 }, "world", 5)!;
    expect(simulate(at("ld", 2), ops)).toEqual(at("world", 5));
    expect(ops.filter((op) => op.t === "insert")).toEqual([{ t: "insert", text: "wor" }]);
    // The page holds all of it, or something else: nothing is typed.
    expect(restoreOps("world", null, "world", 5)).toBeNull();
    expect(restoreOps("other", null, "world", 5)).toBeNull();
    // Whitespace, a no-break space too, does not count: editors spread it as they like.
    expect(compact(" a\u00a0b\n\tc ")).toBe("abc");
    expect(holds("hello\u00a0world", "hello world")).toBe(true);
    // A line break typed after Enter is put back as text, never as Shift+Enter.
    expect(restoreOps("", null, "\n", 1)).toEqual([{ t: "insert", text: "\n" }]);
  });
});

describe("lines Enter broke in the page's field", () => {
  it.each([
    ["at the end", "one|", "one\n|"],
    ["twice", "one|", "one\n\n|"],
    ["before another break", "one|\ntwo", "one\n|\ntwo"],
    ["in the middle", "one|two", "one\n|two"],
    ["over a selection", "o[ne]two", "o\n|two"],
    ["behind the caret since", "one|two", "o\nne|two"],
    ["ahead of it", "|one", "|one\n"],
  ])("keeps the caret where the person goes on: %s", (_name, before, after) => {
    const { text, ...sel } = field(before);
    const { text: page, ...wanted } = field(after);
    expect(brokenLines(text, page, sel)).toEqual(wanted);
  });

  it.each([
    ["with nothing in it", "```js\n|", "|\n"],
    ["with a line", "```\nlet a;|", "let a;|\n"],
    ["with lines, under others", "one\n```\na\nb|c", "one\na\nb|c\n"],
  ])("keeps the caret in a block that they make: %s", (_name, before, after) => {
    const { text, ...sel } = field(before);
    const { text: page, ...wanted } = field(after);
    expect(inBlock(text, page, sel)).toEqual(wanted);
  });

  it("knows a list, and an empty line more, from a block", () => {
    const end = (length: number) => ({ anchor: length, head: length });
    expect(inBlock("- one\n", "one\n", end(6))).toBeNull();
    expect(inBlock("one\ntwo", "one\ntwo\n", end(7))).toBeNull();
    // The caret is above it.
    expect(inBlock("one\n```\na", "one\na\n", end(3))).toBeNull();
    // A rule, which has no lines.
    expect(inBlock("one\n---\n", "one\n\n", end(8))).toBeNull();
  });

  it("knows any other change", () => {
    for (const page of ["", "one", "one\nx", "on\n", "one two"])
      expect(brokenLines("one|", page, { anchor: 3, head: 3 })).toBeNull();
  });
});
