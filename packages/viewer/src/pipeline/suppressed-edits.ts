/**
 * What the page did to an editor that the replay was not shown while it was typed in
 * (pipeline/echo.ts): kept by recorder id, to know afterwards whether the two went apart. Pure but
 * for reading the replay's nodes.
 */
import { EDITABLE_BLOCK, TRAILING_BREAK_CLASS } from "@mirror/protocol";
import { compact } from "../input/hybrid-plan";

export interface SuppressedEdits {
  /** The page's latest text of each text node it changed or added. */
  texts: Map<number, string>;
  /** Parents of the nodes it added, to forget the texts of a subtree it removed again. */
  parents: Map<number, number>;
  /** The nodes the page removed, with their text. */
  removed: Array<{ id: number; text: string }>;
}

export const noSuppressedEdits = (): SuppressedEdits => ({
  texts: new Map(),
  parents: new Map(),
  removed: [],
});

export function collectSerializedNodeIds(
  node: { id: number; childNodes?: unknown[] },
  ids: Set<number>,
): void {
  ids.add(node.id);
  for (const child of node.childNodes ?? []) {
    collectSerializedNodeIds(child as { id: number; childNodes?: unknown[] }, ids);
  }
}

interface SerializedNode {
  id: number;
  type?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  textContent?: string;
  childNodes?: unknown[];
}

/** rrweb's serialized node type for text. */
const SERIALIZED_TEXT = 3;

export function recordAddedTexts(
  edits: SuppressedEdits,
  node: SerializedNode,
  parentId: number,
): void {
  edits.parents.set(node.id, parentId);
  if (node.type === SERIALIZED_TEXT) edits.texts.set(node.id, node.textContent ?? "");
  for (const child of node.childNodes ?? []) {
    recordAddedTexts(edits, child as SerializedNode, node.id);
  }
}

/** A serialized node's text, as far as the record carries it. */
export function serializedText(node: SerializedNode): string {
  if (node.type === SERIALIZED_TEXT) return node.textContent ?? "";
  return (node.childNodes ?? []).map((child) => serializedText(child as SerializedNode)).join("");
}

/** Whether a serialized node is another line of an editor: a block, or a break that is text. */
export function isLine({ tagName = "", attributes }: SerializedNode): boolean {
  if (tagName === "br") return !String(attributes?.class ?? "").includes(TRAILING_BREAK_CLASS);
  return EDITABLE_BLOCK.test(tagName.toUpperCase());
}

/** The text the page had added below a node this replay never got. */
export function subtreeText(edits: SuppressedEdits, id: number): string {
  let text = "";
  for (const [node, value] of edits.texts) {
    for (let at: number | undefined = node; at !== undefined; at = edits.parents.get(at)) {
      if (at === id) {
        text += value;
        break;
      }
    }
  }
  return text;
}

/**
 * Whether a mutation batch takes the text Enter sent out of the editor (and does not put it back):
 * the page clearing its composer after sending, seen in this replay's own nodes.
 */
export function clearsSentText(
  sent: { element: HTMLElement; text: string },
  data: {
    removes: Array<{ id: number }>;
    texts: Array<{ id: number; value: string | null }>;
    adds: Array<{ parentId: number; node: unknown }>;
  },
  nodeFor: (id: number) => Node | null,
): boolean {
  const wanted = compact(sent.text);
  if (wanted === "") return false;
  const inside = (node: Node | null): node is Node =>
    node !== null && (node === (sent.element as Node) || sent.element.contains(node));
  let removed = "";
  let added = "";
  for (const mutation of data.removes) {
    const node = nodeFor(mutation.id);
    if (inside(node)) removed += node.textContent ?? "";
  }
  for (const mutation of data.texts) {
    const node = nodeFor(mutation.id);
    if (!inside(node)) continue;
    removed += node.textContent ?? "";
    added += mutation.value ?? "";
  }
  for (const mutation of data.adds)
    if (inside(nodeFor(mutation.parentId)))
      added += serializedText(mutation.node as SerializedNode);
  return compact(removed).includes(wanted) && !compact(added).includes(wanted);
}

/** A removed node takes the text of everything the page had added below it along. */
export function forgetSubtree(edits: SuppressedEdits, id: number): void {
  const inside = (node: number): boolean => {
    for (let at: number | undefined = node; at !== undefined; at = edits.parents.get(at)) {
      if (at === id) return true;
    }
    return false;
  };
  for (const node of [...edits.texts.keys()]) if (inside(node)) edits.texts.delete(node);
}

function normalizedText(text: string): string {
  return text.replace(/\u00a0/g, " ").trim();
}

/**
 * Whether the page's editor, as far as the suppressed changes tell, holds other text than this
 * replay's: a text node both have reads differently, the page has text this one lacks, or it
 * removed text that this one still shows. Echoes of local typing pass: their text is all here
 * already, in whatever nodes the browser made.
 */
export function diverged(
  element: HTMLElement,
  edits: SuppressedEdits,
  nodeFor: (id: number) => Node | null,
): boolean {
  const local = normalizedText(element.textContent ?? "");
  const remote = [...edits.texts.values()].map(normalizedText).filter((text) => text !== "");
  // A node this replay has is compared as itself; only text it never got is looked for in the
  // editor's text, where another node holding the same words would otherwise pass for it.
  for (const [id, text] of edits.texts) {
    const node = nodeFor(id);
    if (node === null) {
      const wanted = normalizedText(text);
      if (wanted !== "" && !local.includes(wanted)) return true;
    } else if (element.contains(node)) {
      if (normalizedText(node.textContent ?? "") !== normalizedText(text)) return true;
    }
    // The page moved the node out of this editor: not this editor's text.
  }
  return edits.removed.some(({ id, text }) => {
    const node = nodeFor(id);
    // The page took this node out: this editor still showing it, with text the page holds
    // nowhere else, is apart from it. Another node with the same words is not.
    const shown =
      node === null
        ? normalizedText(text)
        : element.contains(node)
          ? normalizedText(node.textContent ?? "")
          : "";
    if (shown === "" || remote.some((kept) => kept.includes(shown))) return false;
    return node !== null || local.includes(shown);
  });
}
