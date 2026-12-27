/**
 * How many line breaks the text of the page's focused editor has, as the page reported that text and
 * the tree, which has every change from before the report, still tells it (EditState.breaks).
 */
import { editableText, editHash, type EditableTextNode, type EditState } from "@mirror/protocol";
import { NodeKind, type LiveTree, type TNode } from "./live-tree";

const asEditable = (node: TNode): EditableTextNode => ({
  nodeType: node.type === NodeKind.Text ? 3 : 1,
  nodeName: node.tagName?.toUpperCase() ?? "",
  textContent: node.textContent ?? "",
  childNodes: (node.childNodes ?? []).map(asEditable),
  getAttribute: (name) => String(node.attributes?.[name] ?? ""),
});

/** Null for any other field, and where the two do not agree on the text. */
export function editorBreaks(tree: LiveTree, edit: EditState): number | null {
  const node = tree.nodes.get(edit.node);
  if (node?.attributes?.contenteditable === undefined) return null;
  const text = editableText(asEditable(node));
  return editHash(text) === edit.hash ? text.split("\n").length - 1 : null;
}
