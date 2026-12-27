import { describe, expect, it } from "vitest";
import { branch, sure, take, told, type Did, type Guess } from "./guesses";

const at = (text: string, caret = text.length) => ({ text, anchor: caret, head: caret });
const enter = (guesses: Guess[], shown: Guess, iseq: number, did: Did) =>
  branch(guesses, shown, "enter", iseq, did)!;
const type = (guesses: Guess[], text: string, iseq: number) => {
  for (const guess of guesses) take(guess, { t: "insert", text }, iseq);
};
const holds = (guesses: Guess[]) => guesses.map(({ did, page }) => `${did}:${page.text}`).sort();
const is = (text: string) => (other: string) => other === text;

describe("what the page's field may hold after Enter", () => {
  it("has a guess for each thing Enter may do, and the one that is shown", () => {
    const { guesses, shown } = enter([], sure(at("ab")), 1, "broke");
    expect(holds(guesses)).toEqual(["broke:ab\n", "kept:ab", "sent:"]);
    expect(shown.page).toEqual(at("ab\n"));
    // Without a text there is nothing to send.
    const blank = enter([], sure(at("\n")), 1, "sent");
    expect(holds(blank.guesses)).toEqual(["broke:\n\n", "nothing:\n"]);
    expect(blank.shown.did).toBe("nothing");
    expect(branch([], sure(at(" ")), "button", 1, "sent")).toBeNull();
  });

  it("takes what is typed on into each of them, where the caret is there", () => {
    const { guesses } = enter([], sure(at("ab", 1)), 1, "sent");
    type(guesses, "x", 2);
    expect(holds(guesses)).toEqual(["broke:a\nxb", "kept:axb", "sent:x"]);
    expect(guesses.find(({ did }) => did === "broke")).toMatchObject({
      ...{ page: at("a\nxb", 3), from: 2 },
    });
  });

  it("is told by the page's report which one it is, however much came after it", () => {
    const first = enter([], sure(at("a")), 1, "sent");
    type(first.guesses, "b", 2);
    const { guesses } = enter(first.guesses, first.shown, 3, "sent");
    type(guesses, "c", 4);
    // Of the first Enter: it broke the line, and what the second did is open.
    const one = told(guesses, 1, is("a\n"));
    expect(one.enter).toBe("broke");
    expect(holds(one.guesses)).toEqual(["broke:a\nb\nc", "kept:a\nbc", "sent:c"]);
    expect(told(one.guesses, 4, is("a\nb\nc"))).toMatchObject({
      ...{ enter: "broke", guesses: [{ page: { text: "a\nb\nc" } }] },
    });
  });

  it("is told nothing while the page has its text still, which it may clear later", () => {
    const { guesses } = enter([], sure(at("ab")), 1, "sent");
    const kept = guesses.find(({ did }) => did === "kept");
    expect(told(guesses, 1, is("ab"))).toEqual({ guesses: [], enter: "kept", kept });
    // Unless how many lines the text ends in is not in the report.
    expect(told(guesses, 1, (text) => text.trim() === "ab")).toEqual({ guesses: [], kept });
    // Nor by a report that is of none of them.
    expect(told(guesses, 1, is("another")).guesses).toEqual([]);
  });

  it("keeps few of them, however often Enter is pressed before the page answers", () => {
    let { guesses, shown } = { guesses: [] as Guess[], shown: sure(at("a")) };
    for (let iseq = 1; iseq < 40; iseq += 2) {
      ({ guesses, shown } = enter(guesses, shown, iseq, "broke"));
      type(guesses, "b", iseq + 1);
      expect(guesses.length).toBeLessThan(100);
      expect(guesses).toContain(shown);
    }
    expect(shown.page.text).toBe(`a${"\nb".repeat(20)}`);
  });
});
