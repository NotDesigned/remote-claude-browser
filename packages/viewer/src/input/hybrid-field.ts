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
} from "@mirror/protocol";
import { commonEnds, type FieldState, type Sel } from "./hybrid-plan";
import { editingHostOf, isContenteditableEchoField, isTextEditable } from "./keys";
import { isElement } from "./pointer";

export interface HybridField {
  readonly element: HTMLElement;
  readonly kind: "value" | "editable";
  /** A single-line input: Shift+Enter breaks no line there. */
  readonly singleLine: boolean;
  read(): FieldState;
  text(): string;
  /** Shows `text` (only the part that differs is written) with the selection `sel`. */
  write(text: string, sel: Sel): void;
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
  return editableText(host).replace(/\u00a0/g, " ");
}

/** What an editor keeps in an empty line for its height; editableText reads it as no text. */
function trailingBreak(doc: Document): HTMLBRElement {
  const br = doc.createElement("br");
  br.className = TRAILING_BREAK_CLASS;
  return br;
}

/** The replay element's field, as hybrid input reads and writes it. */
export function domField(element: Element): HybridField | null {
  const host = hybridFieldElement(element);
  if (host === null) return null;
  if (!isContenteditableEchoField(host)) {
    const control = host as HTMLInputElement | HTMLTextAreaElement;
    const read = (): FieldState => {
      const text = control.value ?? "";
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
      text: () => control.value ?? "",
      write(text, sel) {
        if (control.value !== text) control.value = text;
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
        const from = editablePoint<Node>(host, prefix);
        const to = editablePoint<Node>(host, current.length - suffix);
        if (from !== null && to !== null) {
          const range = doc.createRange();
          range.setStart(from.container, from.offset);
          range.setEnd(to.container, to.offset);
          range.deleteContents();
          const inserted = next.slice(prefix, next.length - suffix);
          if (inserted !== "") {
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
