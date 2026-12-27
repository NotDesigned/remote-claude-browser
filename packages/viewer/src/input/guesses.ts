/**
 * What the page's field may hold while the page has not told what Enter did in it, or a press on a
 * button: break the line, send the text, or nothing.
 *
 * Each guess is a whole field, its text and its selection, and takes everything typed since as the
 * page's field does, key by key (take). So however much is typed on, and however many Enters are on
 * their way, a guess is what the page holds if it is the right one, and no position has to be carried
 * over from one text into another. The page's report of its field tells which one it is (told). Pure:
 * no DOM.
 */
import { play, type FieldState, type HybridOp } from "./hybrid-plan";

/**
 * What the last Enter, or press, did: `kept` is nothing yet, as a page that clears its field late has
 * its text still; `nothing`, that there was no text to send.
 */
export type Did = "broke" | "sent" | "kept" | "nothing";

export interface Guess {
  did: Did;
  page: FieldState;
  /** Where in it begins what is typed since. */
  from: number;
  /** Its text once the page has taken the input so numbered, oldest first, and what was done last then. */
  steps: { iseq: number; text: string; did: Did; by: "enter" | "button" }[];
}

/** Of more guesses than this (four Enters on their way), only the one shown goes on. */
const MOST_GUESSES = 40;

const isBlank = ({ text }: FieldState) => text.trim() === "";
const EMPTY: FieldState = { text: "", anchor: 0, head: 0 };

/** A field in which nothing is open. */
export const sure = (page: FieldState): Guess => ({
  ...{ did: "nothing", page, from: Math.min(page.anchor, page.head) },
  steps: [],
});

/** What each guess comes to at an Enter, or at a press on a button, and which of those `shown` did. */
export function branch(
  guesses: readonly Guess[],
  shown: Guess,
  by: "enter" | "button",
  iseq: number,
  did: Did,
): { guesses: Guess[]; shown: Guess } | null {
  const all = [...new Set([shown, ...guesses])];
  // Nothing is sent of a field without text.
  if (by === "button" && all.every(({ page }) => isBlank(page))) return null;
  const merged = new Map<string, Guess>();
  let next: Guess | null = null;
  for (const guess of all.length > MOST_GUESSES ? [shown] : all) {
    const outcomes: Partial<Record<Did, FieldState>> = isBlank(guess.page)
      ? { nothing: guess.page }
      : { sent: EMPTY, kept: guess.page };
    if (by === "enter") outcomes.broke = play(guess.page, { t: "newline", shift: false });
    for (const [does, page] of Object.entries(outcomes) as [Did, FieldState][]) {
      const { text, anchor, head } = page;
      const steps = [...guess.steps, { iseq, text, did: does, by }];
      const key = JSON.stringify([does, anchor, head, text]);
      const same = merged.get(key);
      // What two ways lead to is one guess from here on, and either way may be the page's.
      if (same) same.steps.push(...steps.filter((step) => !same.steps.includes(step)));
      else merged.set(key, { did: does, page, from: Math.min(anchor, head), steps });
      if (guess === shown && (does === did || (does === "nothing" && did !== "broke")))
        next = merged.get(key)!;
    }
  }
  for (const { steps } of merged.values()) steps.sort((a, b) => a.iseq - b.iseq);
  return { guesses: [...merged.values()], shown: next! };
}

/** The page's field takes one more input, which has this number. */
export function take(guess: Guess, op: HybridOp, iseq: number): void {
  const { text } = guess.page;
  guess.page = play(guess.page, op);
  const last = guess.steps.at(-1);
  if (last && guess.page.text !== text) guess.steps.push({ ...last, iseq, text: guess.page.text });
}

/**
 * The guesses that the page's report of its field is of, once it has taken the input up to `iseq`, and
 * what the last Enter by then did, where that is told. None while the page may be at it still, or has
 * its text yet, which it may clear later.
 */
export function told(
  guesses: readonly Guess[],
  iseq: number,
  isReported: (text: string) => boolean,
): { guesses: Guess[]; enter?: Did } {
  const did = new Set<Did>();
  let isEnter = true;
  const right = guesses.filter((guess) => {
    const last = guess.steps.filter((step) => step.iseq <= iseq).at(-1)?.iseq;
    const now = guess.steps.filter((step) => step.iseq === last && isReported(step.text));
    for (const step of now) {
      did.add(step.did);
      isEnter &&= step.by === "enter";
    }
    return now.length > 0;
  });
  if (did.has("kept")) return { guesses: [] };
  return isEnter && did.size === 1 ? { guesses: right, enter: [...did][0]! } : { guesses: right };
}
