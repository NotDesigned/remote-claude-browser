import { HIDDEN } from "./hybrid-plan";

/** Passwords remain masked in the recording, including after a site's show-password toggle. */
const passwordFields = new WeakSet<Element>();

export function isPasswordField(element: Element): element is HTMLInputElement {
  if (element.tagName.toLowerCase() !== "input") return false;
  const input = element as HTMLInputElement;
  if (input.type === "password" || input.getAttribute("data-rr-is-password") !== null)
    passwordFields.add(input);
  return passwordFields.has(input);
}

/** What a password's field tells besides its text (hybrid-field.ts). */
export interface PasswordEdits {
  /** The person is about to edit the field, and has: what they typed is only known from both. */
  editing(): void;
  edited(): void;
  /** The page's text by its stream, which tells how long it is, no more. `held`: what it is taken for. */
  streamed(mask: string, held: string): string;
}

/**
 * The text of a password's field. The replay has a mask there for what the page holds and the real
 * characters of what was typed here since, and nothing tells the two apart: so it is never read as
 * text. An edit's own text is what its `input` finds in the place of the selection there was before
 * it; every other character is one of HIDDEN, another for each place, so that two texts differ just
 * where the edit was made.
 */
export function passwordText(control: HTMLInputElement) {
  const hidden = (length: number) =>
    Array.from({ length }, (_, at) => String.fromCharCode(0xe000 + (at % 0x1900))).join("");
  const look = () => ({
    value: control.value,
    start: control.selectionStart ?? 0,
    end: control.selectionEnd ?? 0,
  });
  let shown = control.value;
  let text = hidden(shown.length);
  let before: ReturnType<typeof look> | null = null;
  const get = () => {
    // Not the person's doing (edited): the replay wrote it.
    if (control.value !== shown) {
      shown = control.value;
      text = hidden(shown.length);
    }
    return text;
  };
  const set = (next: string) => {
    const last = get();
    shown = next.replace(new RegExp(HIDDEN, "g"), (one) => shown[last.indexOf(one)] ?? "*");
    control.value = shown;
    text = next;
  };
  const password: PasswordEdits = {
    editing() {
      get();
      before = look();
    },
    edited() {
      const was = before;
      const now = look();
      before = null;
      // One not seen to begin is a password manager's: it fills the whole field.
      let prefix = 0;
      let suffix = 0;
      if (was !== null) {
        const same = (at: number) => was.value.at(at) === now.value.at(at);
        while (prefix < Math.min(was.start, now.start) && same(prefix)) prefix++;
        // What followed the selection still does, unless a deletion took of it up to the caret. The
        // caret alone does not tell: Chrome may put it past what it typed.
        const rest = was.value.length - was.end;
        const kept = now.value.length - rest >= was.start;
        const after = kept ? rest : Math.min(rest, now.value.length - now.end);
        while (suffix < after && same(-suffix - 1)) suffix++;
      }
      text =
        text.slice(0, prefix) +
        now.value.slice(prefix, now.value.length - suffix) +
        text.slice(text.length - suffix);
      shown = now.value;
    },
    streamed: (mask, held) => (mask.length === held.length ? held : hidden(mask.length)),
  };
  return { get, set, password };
}
