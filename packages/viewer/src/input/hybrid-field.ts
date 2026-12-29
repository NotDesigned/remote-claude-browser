/**
 * A text field of the replay (a text input, a textarea or an editing host) as hybrid input reads
 * and writes it: its text and selection, whatever DOM holds them.
 */
import {
  EDITABLE_BLOCK,
  editableOffset,
  editablePoint,
  editableText,
  TRAILING_BREAK_CLASS,
  type EditablePoint,
} from "@mirror/protocol";
import { lineAt } from "./caret-tail";
import { commonEnds, type FieldState, type Sel } from "./hybrid-plan";
import { hybridFieldElement, isContenteditableEchoField } from "./keys";
import { isPasswordField, passwordText, type PasswordEdits } from "./password";

export interface HybridField {
  readonly element: HTMLElement;
  readonly kind: "value" | "editable";
  /** A single-line input: Shift+Enter breaks no line there. */
  readonly singleLine: boolean;
  read(): FieldState;
  text(): string;
  /**
   * Shows `text` (only the part that differs is written) with the selection `sel`. In an editing host
   * that the person has left (`isAway`) that stays where it is, as it would bring the focus back.
   */
  write(text: string, sel: Sel, isAway?: boolean): void;
  /**
   * An editing host only: puts text before (whole lines) and after what it holds, which stays in its
   * nodes, with the caret in them: an IME may be composing there.
   */
  surround?(before: string, after: string): void;
  /** And: takes out the lines before this offset, where the line of what an IME composes begins, or before. */
  cutBefore?(offset: number): void;
  /**
   * And: tells the breaks that only keep an empty line open from those that are text. A browser makes one
   * as the last letter of a line is deleted. Where the page has put its own beside one that was made here
   * (write), the line would be two lines high, and have an empty one above what is typed there.
   */
  tidy?(): void;
  /**
   * An editing host only: its text stays in one row, with its end in sight as in a field of one line; or
   * goes round the end of the row again.
   */
  holdRow?(isHeld: boolean): void;
  /** The caret is in an item of a list that has no text: Enter takes that out of the list there. */
  isInEmptyItem?(): boolean;
  /** Where the line of an offset is drawn, in its document's window; null when that is not known. */
  line(offset: number): Pick<DOMRect, "top" | "bottom"> | null;
  /** A password: its text is not read from the replay, which shows a mask (passwordText). */
  readonly password?: PasswordEdits;
}

const TRAILING_BREAK = `br.${TRAILING_BREAK_CLASS}`;

/** An editing host's text as the page measures it, a no-break space read as a space. */
export function editableFieldText(host: Node): string {
  return editableText(host).replace(/\u00a0/g, " ");
}

/** What an editor keeps in an empty line for its height; editableText reads it as no text. */
function trailingBreak(doc: Document): HTMLBRElement {
  const br = doc.createElement("br");
  br.className = TRAILING_BREAK_CLASS;
  return br;
}

/** A line of an editor. */
function lineOf(doc: Document, text: string): HTMLElement {
  const line = doc.createElement("p");
  line.append(text === "" ? trailingBreak(doc) : text);
  return line;
}

/** The break that keeps an empty line open goes with its first text, as in a browser. */
function dropPlaceholder(line: Node): void {
  const [placeholder, more] = line.childNodes;
  if (placeholder?.nodeName === "BR" && more === undefined) placeholder.remove();
}

/**
 * Deletes from one point of an editing host to another. Lines that stood in blocks of their own are
 * one then, in the first block, as in an editor: a Range would leave both blocks, and end up between
 * them. The range is where the deleted text was.
 */
function deleteBetween(host: Node, from: EditablePoint<Node>, to: EditablePoint<Node>): Range {
  const blockAt = (point: EditablePoint<Node>): Element | null => {
    let node: Node | null = point.container;
    while (node !== null && node !== host && !EDITABLE_BLOCK.test(node.nodeName))
      node = node.parentNode;
    return node === host ? null : (node as Element | null);
  };
  const first = blockAt(from);
  const last = blockAt(to);
  const range = host.ownerDocument!.createRange();
  const cover = () => {
    range.setStart(from.container, from.offset);
    range.setEnd(to.container, to.offset);
  };
  cover();
  // Many go at once: for each that goes by itself Chromium looks at all the ranges there are, and it leaves
  // thousands of a paste.
  const box = range.commonAncestorContainer as Element;
  const nodes = [...box.childNodes];
  const [begin, end] = [from, to].map((point) =>
    nodes.findIndex((node) => node.contains(point.container)),
  ) as [number, number];
  if (begin >= 0 && end - begin > nodes.length / 2) {
    box.replaceChildren(...nodes.slice(0, begin + 1), ...nodes.slice(end));
    cover();
  }
  range.deleteContents();
  // An empty text beside the break of a line that is emptied would make that a line of its own (editableText).
  for (const { container } of [from, to])
    if (container.nodeType === 3 && container.textContent === "") (container as Text).remove();
  if (first === null || last === null || first.contains(last) || last.contains(first)) return range;
  dropPlaceholder(first);
  dropPlaceholder(last);
  range.selectNodeContents(first);
  range.collapse(false);
  first.append(...last.childNodes);
  // With what it was alone in (a list item).
  let gone: Element = last;
  while (gone.parentElement !== host && gone.parentElement?.childNodes.length === 1)
    gone = gone.parentElement;
  gone.remove();
  if (first.firstChild === null) first.append(trailingBreak(host.ownerDocument!));
  return range;
}

/**
 * A text area that is given another text goes to its top: back to where it was, and as far down as the
 * line of the caret, which is the last one of the text up to there.
 */
function keepInSight(area: HTMLInputElement | HTMLTextAreaElement, caret: number, top: number) {
  const { value, clientHeight } = area;
  if (area.scrollHeight <= clientHeight) return;
  area.value = value.slice(0, caret);
  const bottom = area.scrollHeight;
  area.value = value;
  area.scrollTop = Math.max(top, bottom - clientHeight);
}

/** The replay element's field, as hybrid input reads and writes it. */
export function domField(element: Element): HybridField | null {
  const host = hybridFieldElement(element);
  if (host === null) return null;
  if (!isContenteditableEchoField(host)) {
    const control = host as HTMLInputElement | HTMLTextAreaElement;
    const { get, set, ...rest } = isPasswordField(host)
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
      ...rest,
      write(text, sel) {
        if (get() !== text) {
          const top = control.scrollTop;
          set(text);
          if (control.tagName === "TEXTAREA") keepInSight(control, sel.head, top);
        }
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
      line(offset) {
        // The browser does not say where a control draws its text: as far down as it is in the text.
        const { top } = control.getBoundingClientRect();
        const share = offset / Math.max(1, get().length);
        const at = top + control.scrollHeight * share - control.scrollTop;
        return { top: at, bottom: at };
      },
    };
  }
  const doc = host.ownerDocument;
  const text = () => editableFieldText(host);
  /** What the page said of its style, while a row is held. */
  let styled: { was: string | null } | null = null;
  const select = (sel: Sel) => {
    const anchor = editablePoint<Node>(host, sel.anchor);
    const head = editablePoint<Node>(host, sel.head);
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
        const a = editableOffset(host, selection.anchorNode, selection.anchorOffset);
        const h = editableOffset(host, selection.focusNode, selection.focusOffset);
        if (a >= 0 && h >= 0) {
          anchor = a;
          head = h;
        }
      }
      return { text: value, anchor, head };
    },
    text,
    write(next, sel, isAway) {
      const current = text();
      if (next === "" && current !== "") {
        // Emptied as an editor leaves an empty field: one block holding the placeholder break,
        // the caret inside it. Deleting the text alone leaves a bare block the caret falls out
        // of, and what is typed next lands beside it, outside any paragraph.
        // Not a list or a code block, which goes with its text in an editor, nor a box round one.
        const first = host.firstElementChild;
        const holdsLines = [...(first?.children ?? [])].some((e) => EDITABLE_BLOCK.test(e.tagName));
        const isLine = first !== null && /^(P|DIV)$/.test(first.tagName) && !holdsLines;
        const block = isLine ? first : doc.createElement("p");
        for (const child of [...host.childNodes]) if (child !== block) child.remove();
        if (block.parentNode !== host) host.append(block);
        block.replaceChildren(trailingBreak(doc));
        if (isAway) return;
        try {
          doc.getSelection()?.setBaseAndExtent(block, 0, block, 0);
        } catch {
          // A point the selection refuses: it stays where it is.
        }
        return;
      }
      if (current !== next) {
        // Only the part that differs: the rest keeps its nodes and their replay ids. A line broken before
        // an empty one is the one at the caret, which may be in another block than that.
        const ends = commonEnds(current, next);
        const grown = Math.max(0, next.length - current.length);
        const before = Math.max(0, Math.min(sel.anchor, sel.head) - grown);
        const atCaret = commonEnds(current, next, before);
        const isAsMuch = atCaret.prefix + atCaret.suffix === ends.prefix + ends.suffix;
        const { prefix, suffix } = isAsMuch ? atCaret : ends;
        const from = editablePoint<Node>(host, prefix);
        const to = editablePoint<Node>(host, current.length - suffix);
        const inserted = next.slice(prefix, next.length - suffix);
        const isInOne = from !== null && from.container === to?.container;
        if (
          isInOne &&
          from.container.nodeType === 3 &&
          inserted !== "" &&
          !inserted.includes("\n")
        ) {
          // In the text itself, as a browser edits it: it goes with that where the page takes it away.
          (from.container as Text).replaceData(from.offset, to!.offset - from.offset, inserted);
        } else if (from !== null && to !== null) {
          const range = deleteBetween(host, from, to);
          if (inserted !== "") {
            dropPlaceholder(range.startContainer);
            // Line breaks as <br>, as a browser makes them; one that ends its block gets the
            // placeholder a browser adds (editableText does not count it), or no line shows.
            const fragment = doc.createDocumentFragment();
            inserted.split("\n").forEach((part, index) => {
              if (index > 0) fragment.append(doc.createElement("br"));
              if (part !== "") fragment.append(doc.createTextNode(part));
            });
            const { firstChild: first, lastChild: last } = fragment;
            range.insertNode(fragment);
            // Splitting a text at its end leaves an empty one. With the caret in it, a browser ends
            // an IME's composition after its first letter, which then stays in the text.
            for (const beside of [first?.previousSibling, last?.nextSibling])
              if (beside?.nodeType === 3 && beside.textContent === "") beside.remove();
            if (inserted.endsWith("\n") && last?.nextSibling === null)
              last.after(trailingBreak(doc));
          }
        }
      }
      if (!isAway) select(sel);
    },
    surround(before, after) {
      const lines = (text: string) => text.split("\n").map((line) => lineOf(doc, line));
      const [rest = "", ...below] = after.split("\n");
      // Text stands beside the lines where a browser took the last of them out (Backspace).
      const last = host.lastChild;
      const line = last !== null && EDITABLE_BLOCK.test(last.nodeName) ? (last as Element) : host;
      if (rest !== "") {
        dropPlaceholder(line);
        line.append(rest);
      }
      host.prepend(...lines(before).slice(0, -1));
      if (below.length > 0) host.append(...lines(below.join("\n")));
    },
    cutBefore(offset) {
      const to = editablePoint<Node>(host, offset);
      if (to === null) return;
      const range = doc.createRange();
      range.selectNodeContents(host);
      // The text that is composed itself is not touched.
      if (to.container.nodeType === 3 && to.offset === 0) range.setEndBefore(to.container);
      else range.setEnd(to.container, to.offset);
      range.deleteContents();
    },
    holdRow(isHeld) {
      if (styled !== null) {
        if (styled.was === null) host.removeAttribute("style");
        else host.setAttribute("style", styled.was);
        styled = null;
      }
      if (!isHeld) return;
      styled = { was: host.getAttribute("style") };
      host.style.setProperty("white-space", "pre", "important");
      // With room for the caret.
      const over = host.scrollWidth - host.clientWidth + 2;
      host.style.setProperty("text-indent", `${-Math.max(0, over)}px`, "important");
      host.style.setProperty("clip-path", "inset(-4px 0)");
    },
    isInEmptyItem() {
      const at = doc.getSelection()?.anchorNode ?? null;
      const item = (at?.nodeType === 1 ? (at as Element) : at?.parentElement)?.closest("li");
      return item != null && host.contains(item) && item.textContent === "";
    },
    tidy() {
      const at = doc.getSelection()?.anchorNode ?? null;
      const last = at !== null && host.contains(at) ? at.lastChild : null;
      if (last?.nodeName === "BR" && last.previousSibling?.nodeName === "BR")
        (last as Element).className ||= TRAILING_BREAK_CLASS;
      for (const kept of host.querySelectorAll(TRAILING_BREAK))
        if (kept.nextSibling !== null) kept.remove();
      // Beside text that is typed here, the image that ProseMirror keeps before a break is one more place
      // for the caret, where an arrow stops and nothing is seen to move.
      for (const image of host.querySelectorAll("img.ProseMirror-separator"))
        if (image.previousSibling?.nodeType === 3 || image.nextSibling?.nodeType === 3)
          image.remove();
    },
    line(offset) {
      const at = editablePoint<Node>(host, offset);
      return (at && lineAt(at.container, at.offset)) ?? null;
    },
  };
}
