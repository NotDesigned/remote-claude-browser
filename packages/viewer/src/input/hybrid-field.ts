/**
 * A text field of the replay (a text input, a textarea or an editing host) as hybrid input reads
 * and writes it: its text and selection, whatever DOM holds them.
 */
import { EDITABLE_BLOCK } from "@mirror/protocol";
import { trailingBreak, viewOffset, viewPoint, viewText } from "./editable-view";
import { HIDDEN, type FieldState, type Sel } from "./hybrid-plan";
import { editingHostOf, isContenteditableEchoField, isTextEditable } from "./keys";
import { isElement } from "./pointer";
import {
  isPasswordField,
  passwordReplacement,
  passwordSelection,
  type PasswordSelection,
} from "./password";
import { commonEnds } from "./proxy-plan";

export interface HybridField {
  readonly element: HTMLElement;
  readonly kind: "value" | "editable";
  /** A single-line input: Shift+Enter breaks no line there. */
  readonly singleLine: boolean;
  read(): FieldState;
  text(): string;
  /** Shows `text` (only the part that differs is written) with the selection `sel`. */
  write(text: string, sel: Sel): void;
  /** The page's text as its stream tells it, `held` being what it is taken to hold. */
  streamed?(text: string, held: string): string;
  /** The person is about to edit the field, and has (passwordText needs both). */
  editing?(): void;
  edited?(): void;
}

/**
 * The text of a password's field. The replay has a mask there for what the page holds and the real
 * characters of what was typed here since, and nothing tells the two apart: so it is never read as
 * text. An edit's own text is what its `input` finds in the place of the selection there was before
 * it; every other character is one of HIDDEN, another for each place, so that two texts differ just
 * where the edit was made.
 */
function passwordText(control: HTMLInputElement) {
  const hidden = (length: number) =>
    Array.from({ length }, (_, at) => String.fromCharCode(0xe000 + (at % 0x1900))).join("");
  let shown = control.value;
  let text = hidden(shown.length);
  let before: PasswordSelection | null = null;
  const get = () => {
    // Not the person's doing (edited): the replay wrote it.
    if (control.value !== shown) {
      shown = control.value;
      text = hidden(shown.length);
    }
    return text;
  };
  return {
    get,
    set(next: string) {
      const last = get();
      shown = next.replace(new RegExp(HIDDEN, "g"), (one) => shown[last.indexOf(one)] ?? "*");
      control.value = shown;
      text = next;
    },
    /** The stream tells how long a password is, no more. */
    streamed: (mask: string, held: string) =>
      mask.length === held.length ? held : hidden(mask.length),
    editing() {
      get();
      before = passwordSelection(control);
    },
    edited() {
      const after = passwordSelection(control);
      // One not seen to begin is a password manager's: it fills the whole field.
      const { edit, value } =
        before === null
          ? { edit: { start: 0, end: text.length }, value: after.value }
          : passwordReplacement(before, after);
      before = null;
      text = text.slice(0, edit.start) + value + text.slice(edit.end);
      shown = after.value;
    },
  };
}

/** The text field hybrid input edits at `target`: a text input, a textarea or an editing host. */
export function hybridFieldElement(target: EventTarget | null): HTMLElement | null {
  const host = editingHostOf(target);
  if (host !== null) return host;
  if (!isElement(target)) return null;
  const tag = target.tagName.toLowerCase();
  if ((tag === "input" || tag === "textarea") && isTextEditable(target))
    return target as HTMLElement;
  return null;
}

/** An editing host's text as the page measures it, a no-break space read as a space. */
export function editableFieldText(host: Node): string {
  return viewText(host).replace(/\u00a0/g, " ");
}

/** The replay element's field, as hybrid input reads and writes it. */
export function domField(element: Element): HybridField | null {
  const host = hybridFieldElement(element);
  if (host === null) return null;
  if (!isContenteditableEchoField(host)) {
    const control = host as HTMLInputElement | HTMLTextAreaElement;
    const { get, set, ...password } = isPasswordField(host)
      ? passwordText(host)
      : { get: () => control.value ?? "", set: (text: string) => void (control.value = text) };
    // Written once, a control no longer shows its `value` attribute, which pages that keep it up to
    // date (React) change while the field is edited here.
    set(get());
    const read = (): FieldState => {
      const text = get();
      const start = control.selectionStart ?? text.length;
      const end = control.selectionEnd ?? start;
      return control.selectionDirection === "backward"
        ? { text, anchor: end, head: start }
        : { text, anchor: start, head: end };
    };
    return {
      element: control,
      kind: "value",
      singleLine: control.tagName.toLowerCase() === "input",
      read,
      text: get,
      ...password,
      write(text, sel) {
        if (get() !== text) set(text);
        try {
          const backward = sel.head < sel.anchor;
          control.setSelectionRange(
            Math.min(sel.anchor, sel.head),
            Math.max(sel.anchor, sel.head),
            backward ? "backward" : "forward",
          );
        } catch {
          // Some inputs have no selection.
        }
      },
    };
  }
  const doc = host.ownerDocument;
  const text = () => editableFieldText(host);
  const select = (sel: Sel) => {
    const anchor = viewPoint(host, sel.anchor);
    const head = viewPoint(host, sel.head);
    const selection = doc.getSelection();
    if (anchor === null || head === null || selection === null) return;
    try {
      selection.setBaseAndExtent(anchor.container, anchor.offset, head.container, head.offset);
    } catch {
      // A point the selection refuses: it stays where it is.
    }
  };
  return {
    element: host,
    kind: "editable",
    singleLine: false,
    read() {
      const value = text();
      const selection = doc.getSelection();
      let anchor = value.length;
      let head = value.length;
      if (selection?.anchorNode && selection.focusNode) {
        const a = viewOffset(host, selection.anchorNode, selection.anchorOffset);
        const h = viewOffset(host, selection.focusNode, selection.focusOffset);
        if (a >= 0 && h >= 0) {
          anchor = a;
          head = h;
        }
      }
      return { text: value, anchor, head };
    },
    text,
    write(next, sel) {
      const current = text();
      if (next === "" && current !== "") {
        // Emptied as an editor leaves an empty field: one block holding the placeholder break,
        // the caret inside it. Deleting the text alone leaves a bare block the caret falls out
        // of, and what is typed next lands beside it, outside any paragraph.
        const first = host.firstElementChild;
        const block =
          first !== null && EDITABLE_BLOCK.test(first.tagName) ? first : doc.createElement("p");
        for (const child of [...host.childNodes]) if (child !== block) child.remove();
        if (block.parentNode !== host) host.append(block);
        block.replaceChildren(trailingBreak(doc));
        try {
          doc.getSelection()?.setBaseAndExtent(block, 0, block, 0);
        } catch {
          // A point the selection refuses: it stays where it is.
        }
        return;
      }
      if (current !== next) {
        // Only the part that differs: the rest keeps its nodes and their replay ids.
        const { prefix, suffix } = commonEnds(current, next);
        const from = viewPoint(host, prefix);
        const to = viewPoint(host, current.length - suffix);
        if (from !== null && to !== null) {
          const range = doc.createRange();
          range.setStart(from.container, from.offset);
          range.setEnd(to.container, to.offset);
          range.deleteContents();
          const inserted = next.slice(prefix, next.length - suffix);
          if (inserted !== "") {
            // The break that keeps an empty line open goes with its first text, as in a browser.
            const [placeholder, more] = range.startContainer.childNodes;
            if (placeholder?.nodeName === "BR" && more === undefined) placeholder.remove();
            // Line breaks as <br>, as a browser makes them; one that ends its block gets the
            // placeholder a browser adds (editableText does not count it), or no line shows.
            const fragment = doc.createDocumentFragment();
            inserted.split("\n").forEach((part, index) => {
              if (index > 0) fragment.append(doc.createElement("br"));
              if (part !== "") fragment.append(doc.createTextNode(part));
            });
            const last = fragment.lastChild;
            range.insertNode(fragment);
            if (inserted.endsWith("\n") && last !== null) {
              let after = last.nextSibling;
              while (after !== null && after.nodeType === 3 && after.textContent === "")
                after = after.nextSibling;
              if (after === null) (last as ChildNode).after(trailingBreak(doc));
            }
          }
        }
      }
      select(sel);
    },
  };
}
