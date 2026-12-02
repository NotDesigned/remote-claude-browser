/**
 * The prediction of an editing host, drawn in the replay's own editor (single-writer input).
 *
 * A contenteditable's layout (its fonts, inline marks, paragraphs, wrapping) is only known to the
 * replay's own DOM: a copy of the text drawn above it cannot show a deletion or anything typed in
 * the middle, since the replay's text after the edit stays where it was until the page's echo
 * arrives (typing ABCD and deleting C left D in place for a round trip, then snapped it left).
 * So the predicted text is put into the replay's editor itself, reversibly: the text nodes the
 * edit touches get the predicted text (their own text is kept here), the nodes the edit removes
 * are hidden, and what it adds (another line, a paragraph, the tail of a merged one, an IME's
 * preedit) is inserted as nodes of this module's own. Everything the edit does not touch, with
 * its rrweb ids, stays where it is, so the replay's mutations and a live tree's subtree patches
 * apply as before.
 *
 * The page stays the only writer: whatever the replay changes in a touched node (seen by a
 * MutationObserver) is the page's and is kept, and every draw reverts the patch first and makes
 * it again from the replay as it now is. Readers of the page's text (replayEditableText) see past
 * the patch; measurements of what is on screen (caret.ts) see it (shownView).
 */
import { normalizeEditableText } from "@mirror/protocol";
import { viewPoint, viewText, type EditableView } from "./editable-view";

const BLOCK = /^(P|DIV|LI|PRE|BLOCKQUOTE|H[1-6])$/;
/** Read as no text (editableText): what keeps an empty line's height. */
const FILLER_CLASS = "ProseMirror-trailingBreak";
/** A placeholder shown by an empty editor's class (tiptap's is-empty, is-editor-empty). */
const EMPTY_CLASS = /(?:^|-)(?:empty|placeholder)(?:-|$)/i;

/** A class attribute without an empty editor's placeholder classes (null: it has none). */
function withoutEmpty(value: string): string | null {
  const names = value.split(/\s+/).filter(Boolean);
  const kept = names.filter((name) => !EMPTY_CLASS.test(name));
  return kept.length === names.length ? null : kept.join(" ");
}

export interface PatchRun {
  text: string;
  /** An IME's preedit (underlined), or text the page may not have had (dotted). */
  style?: "preedit" | "late";
}

interface Applied {
  host: HTMLElement;
  /** The page's text of each text node of the replay shown otherwise. */
  texts: Map<Text, string>;
  hidden: Set<Element>;
  /** Class attributes of the replay changed (an empty editor's placeholder class), as they were. */
  classes: Map<Element, string>;
  added: Set<Node>;
  observer: MutationObserver | null;
}

const applied = new WeakMap<Node, Applied>();

/** What the replay's observer saw the page change: it is the page's now, and stays. */
function take(state: Applied, records: MutationRecord[]): void {
  for (const record of records) {
    if (record.type === "characterData") state.texts.delete(record.target as Text);
    else if (record.type === "attributes") {
      const element = record.target as Element;
      if (record.attributeName === "hidden") state.hidden.delete(element);
      else if (record.attributeName === "class") state.classes.delete(element);
    }
  }
}

function flush(state: Applied): void {
  const records = state.observer?.takeRecords();
  if (records !== undefined) take(state, records);
}

/** The view of what is on screen in `host` while a prediction is drawn into it. */
export function shownView(host: Node): EditableView | undefined {
  const state = applied.get(host);
  if (state === undefined) return undefined;
  return { skip: (node) => state.hidden.has(node as Element) };
}

/** The view of the page's own text in `host`, past any prediction drawn into it. */
export function pageView(host: Node): EditableView | undefined {
  const state = applied.get(host);
  if (state === undefined) return undefined;
  flush(state);
  return {
    skip: (node) => state.added.has(node),
    text: (node) => state.texts.get(node as Text),
  };
}

/** An editing host's text as the page has it (editableText, past a prediction drawn into it). */
export function replayEditableText(host: Node): string {
  return viewText(host, pageView(host));
}

export interface InPlacePatch {
  /**
   * Shows `runs` in place of [from, to) of the host's text (offsets of its text as the page has
   * it), in the host itself. `expected` is the whole text then shown (with any preedit): false,
   * with nothing changed, when the host's structure does not allow it.
   */
  apply(host: HTMLElement, from: number, to: number, runs: PatchRun[], expected: string): boolean;
  /** Puts the replay back as the page has it. */
  revert(): void;
  /** The host drawn into now. */
  host(): HTMLElement | null;
}

export function createInPlacePatch(): InPlacePatch {
  let state: Applied | null = null;

  const revert = () => {
    if (state === null) return;
    const current = state;
    state = null;
    flush(current);
    current.observer?.disconnect();
    applied.delete(current.host);
    for (const node of current.added) node.parentNode?.removeChild(node);
    for (const [text, data] of current.texts) text.data = data;
    for (const element of current.hidden) element.removeAttribute("hidden");
    for (const [element, value] of current.classes) element.setAttribute("class", value);
  };

  const apply = (
    host: HTMLElement,
    from: number,
    to: number,
    runs: PatchRun[],
    expected: string,
  ): boolean => {
    revert();
    const doc = host.ownerDocument;
    if (!host.isConnected || from > to) return false;
    const wasEmpty = normalizeEditableText(viewText(host)) === "";
    const startPoint = viewPoint(host, from);
    const endPoint = viewPoint(host, to);
    if (startPoint === null || endPoint === null) return false;
    const next: Applied = {
      host,
      texts: new Map(),
      hidden: new Set(),
      classes: new Map(),
      added: new Set(),
      observer: null,
    };
    state = next;
    applied.set(host, next);
    const add = (node: Node) => next.added.add(node);
    const setData = (text: Text, data: string) => {
      if (text.data === data) return;
      if (!next.added.has(text) && !next.texts.has(text)) next.texts.set(text, text.data);
      text.data = data;
    };
    const hide = (element: Element) => {
      if (next.hidden.has(element) || element.hasAttribute("hidden")) return;
      next.hidden.add(element);
      element.setAttribute("hidden", "");
    };
    const blockHasLayout = (container: Node) =>
      container !== host ||
      !Array.from(host.childNodes).some((child) => BLOCK.test(child.nodeName));
    /** A text node at a DOM point (a new, empty one at an element's). */
    const textAt = (point: {
      container: Node;
      offset: number;
    }): { node: Text; offset: number } | null => {
      if (point.container.nodeType === 3)
        return { node: point.container as Text, offset: point.offset };
      if (!blockHasLayout(point.container)) return null;
      // An empty line's own break goes with text in the line (a filler keeps it if it stays empty).
      const children = point.container.childNodes;
      if (children.length === 1 && children[0]!.nodeName === "BR") hide(children[0] as Element);
      const text = doc.createTextNode("");
      point.container.insertBefore(text, point.container.childNodes[point.offset] ?? null);
      add(text);
      return { node: text, offset: 0 };
    };
    const fail = () => {
      revert();
      return false;
    };
    const start = textAt(startPoint);
    if (start === null) return fail();
    const end =
      endPoint.container === startPoint.container && endPoint.offset === startPoint.offset
        ? start
        : textAt(endPoint);
    if (end === null) return fail();
    const blockOf = (node: Node): Element => {
      for (
        let element = node.parentElement;
        element !== null && element !== host;
        element = element.parentElement
      )
        if (BLOCK.test(element.nodeName)) return element;
      return host;
    };
    const startBlock = blockOf(start.node);
    const endBlock = blockOf(end.node);

    // The replacement, line by line.
    const lines: PatchRun[][] = [[]];
    for (const run of runs)
      run.text.split("\n").forEach((part, index) => {
        if (index > 0) lines.push([]);
        if (part !== "") lines[lines.length - 1]!.push({ ...run, text: part });
      });
    const make = (run: PatchRun): Node => {
      const text = doc.createTextNode(run.text);
      if (run.style === undefined) return text;
      const span = doc.createElement("span");
      span.style.textDecoration = run.style === "preedit" ? "underline" : "underline dotted";
      span.append(text);
      return span;
    };
    const filler = () => {
      const br = doc.createElement("br");
      br.className = FILLER_CLASS;
      return br;
    };
    const line0 = lines[0]!;
    const plainFirst = line0[0] !== undefined && line0[0].style === undefined;
    const first = plainFirst ? line0[0]!.text : "";
    const firstRest = (plainFirst ? line0.slice(1) : line0).map(make);
    const insertAfter = (ref: Node, nodes: Node[]) => {
      const parent = ref.parentNode;
      if (parent === null) return;
      const before = ref.nextSibling;
      for (const node of nodes) {
        parent.insertBefore(node, before);
        add(node);
      }
    };
    /** The node after `node` in document order, inside `within` (its own children first). */
    const following = (node: Node, within: Node, children = true): Node | null => {
      if (children && node.firstChild !== null) return node.firstChild;
      for (
        let current: Node | null = node;
        current !== null && current !== within;
        current = current.parentNode
      )
        if (current.nextSibling !== null) return current.nextSibling;
      return null;
    };
    /** Takes away a node the edit removes: a text node's text, a line break or other leaf. */
    const clear = (node: Node) => {
      if (next.added.has(node)) return;
      if (node.nodeType === 3) setData(node as Text, "");
      else if (node.nodeType === 1 && (node.nodeName === "BR" || node.firstChild === null))
        hide(node as Element);
    };

    const hasText = (block: Node) =>
      viewText(block, { skip: (node) => next.hidden.has(node as Element) }) !== "";

    const inline = startBlock === endBlock && (lines.length === 1 || startBlock === host);
    if (inline) {
      if (start.node !== end.node) {
        let node = following(start.node, host);
        while (node !== null && node !== end.node) {
          clear(node);
          node = following(node, host);
        }
        if (node === null) return fail();
      }
      const extra = [...firstRest];
      for (let index = 1; index < lines.length; index++)
        extra.push(doc.createElement("br"), ...lines[index]!.map(make));
      const data = start.node.data;
      if (start.node === end.node) {
        const tail = data.slice(end.offset);
        if (tail !== "") extra.push(doc.createTextNode(tail));
      } else setData(end.node, end.node.data.slice(end.offset));
      setData(start.node, data.slice(0, start.offset) + first);
      insertAfter(start.node, extra);
    } else {
      // Lines as blocks (an editor's paragraphs). A first line of the host's own inline text
      // (a plain editing host's, before its first block) can take a block's line joined to it.
      if (endBlock === host || (startBlock === host && lines.length > 1)) return fail();
      if (
        startBlock !== host &&
        startBlock !== endBlock &&
        (startBlock.contains(endBlock) || endBlock.contains(startBlock))
      )
        return fail();
      // What follows the edit in its last line, with its marks, before anything is changed.
      const tail: Node[] = [];
      let after = false;
      const rest = (source: Node): Node | null => {
        if (source === end.node) {
          after = true;
          const text = end.node.data.slice(end.offset);
          return text === "" ? null : doc.createTextNode(text);
        }
        if (after) return source.cloneNode(true);
        if (!source.contains(end.node)) return null;
        const copy = source.cloneNode(false);
        for (const child of Array.from(source.childNodes)) {
          const part = rest(child);
          if (part !== null) copy.appendChild(part);
        }
        return copy;
      };
      for (const child of Array.from(endBlock.childNodes)) {
        const part = rest(child);
        if (part !== null) tail.push(part);
      }
      // The start's line ends at the edit; the lines in between and the end's line are hidden
      // (its tail is carried over).
      const within = startBlock === endBlock ? startBlock : host;
      let node = following(start.node, within);
      while (node !== null && node !== endBlock) {
        if (
          startBlock !== endBlock &&
          node.nodeType === 1 &&
          BLOCK.test(node.nodeName) &&
          !node.contains(endBlock)
        ) {
          hide(node as Element);
          node = following(node, within, false);
          continue;
        }
        if (!node.contains(endBlock)) clear(node);
        node = following(node, within);
      }
      if (startBlock !== endBlock) {
        if (node === null) return fail();
        hide(endBlock);
      }
      setData(start.node, start.node.data.slice(0, start.offset) + first);
      insertAfter(start.node, lines.length === 1 ? [...firstRest, ...tail] : firstRest);
      let ref: Node = endBlock;
      for (let index = 1; index < lines.length; index++) {
        const block = startBlock.cloneNode(false) as Element;
        block.removeAttribute("id");
        const kept = withoutEmpty(block.getAttribute("class") ?? "");
        if (kept !== null) block.setAttribute("class", kept);
        block.append(...lines[index]!.map(make));
        if (index === lines.length - 1) block.append(...tail);
        if (!hasText(block)) block.append(filler());
        insertAfter(ref, [block]);
        ref = block;
      }
    }
    // A line left with no text keeps its height, as the editor's own trailing break does.
    if (!hasText(startBlock)) {
      const br = filler();
      startBlock.appendChild(br);
      add(br);
    }

    // An empty editor's placeholder goes once it holds text, as the page's will.
    if (wasEmpty && normalizeEditableText(expected) !== "")
      for (const element of [host, ...Array.from(host.querySelectorAll("[class]"))]) {
        if (next.added.has(element)) continue;
        const value = element.getAttribute("class");
        if (value === null || next.classes.has(element)) continue;
        const kept = withoutEmpty(value);
        if (kept === null) continue;
        next.classes.set(element, value);
        element.setAttribute("class", kept);
      }

    // The patch must show exactly the prediction, and what it hides must be gone from the page.
    const shown = viewText(host, { skip: (node) => next.hidden.has(node as Element) });
    if (normalizeEditableText(shown) !== normalizeEditableText(expected)) return fail();
    for (const element of next.hidden)
      if (typeof element.getClientRects === "function" && element.getClientRects().length > 0)
        return fail();

    const Observer = doc.defaultView?.MutationObserver;
    if (Observer !== undefined) {
      next.observer = new Observer((records) => take(next, records));
      next.observer.observe(host, {
        characterData: true,
        attributes: true,
        attributeFilter: ["hidden", "class"],
        subtree: true,
      });
    }
    return true;
  };

  return {
    apply,
    revert,
    host: () => state?.host ?? null,
  };
}
