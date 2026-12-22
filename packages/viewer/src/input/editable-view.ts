/**
 * An editing host's text as a reader sees it when the replay's tree is not only the page's: the
 * prediction drawn into it (predict-patch.ts) adds nodes, hides others and changes text nodes.
 * A view names the nodes to leave out and the text nodes to read otherwise; the protocol's
 * editableText, editablePoint and editableOffset then run over it unchanged, through a thin
 * wrapper of the real nodes. Without a view they run over the real nodes directly.
 */
import {
  editableOffset,
  editablePoint,
  editableText,
  TRAILING_BREAK_CLASS,
  type EditableTextNode,
} from "@mirror/protocol";

/** What an editor keeps in an empty line for its height; editableText reads it as no text. */
export function trailingBreak(doc: Document): HTMLBRElement {
  const br = doc.createElement("br");
  br.className = TRAILING_BREAK_CLASS;
  return br;
}

export interface EditableView {
  /** Left out, with everything inside it. */
  skip?(node: Node): boolean;
  /** A text node's text, when it is not its data (undefined: its data). */
  text?(node: Node): string | undefined;
}

class ViewNode implements EditableTextNode {
  constructor(
    readonly node: Node,
    private readonly view: EditableView,
    private readonly wrap: (node: Node) => ViewNode,
  ) {}
  get nodeType() {
    return this.node.nodeType;
  }
  get nodeName() {
    return this.node.nodeName;
  }
  get textContent() {
    return this.view.text?.(this.node) ?? this.node.textContent;
  }
  /** The children the view keeps. */
  get childNodes(): ViewNode[] {
    return this.kept().map(this.wrap);
  }
  kept(): Node[] {
    const skip = this.view.skip;
    const all = Array.from(this.node.childNodes);
    return skip === undefined ? all : all.filter((child) => !skip(child));
  }
  getAttribute(name: string): string | null {
    return this.node.nodeType === 1 ? (this.node as Element).getAttribute(name) : null;
  }
}

function wrapper(view: EditableView) {
  const wrapped = new Map<Node, ViewNode>();
  const wrap = (node: Node): ViewNode => {
    let found = wrapped.get(node);
    if (found === undefined) wrapped.set(node, (found = new ViewNode(node, view, wrap)));
    return found;
  };
  return wrap;
}

/** editableText of `root` as `view` sees it. */
export function viewText(root: Node, view?: EditableView): string {
  if (view === undefined) return editableText(root as unknown as EditableTextNode);
  return editableText(wrapper(view)(root));
}

/** editablePoint of `root` as `view` sees it, as a point among the real nodes. */
export function viewPoint(
  root: Node,
  offset: number,
  view?: EditableView,
): { container: Node; offset: number } | null {
  if (view === undefined) {
    const point = editablePoint(root as unknown as EditableTextNode, offset);
    return point === null
      ? null
      : { container: point.container as unknown as Node, offset: point.offset };
  }
  const point = editablePoint(wrapper(view)(root), offset);
  if (point === null) return null;
  const container = point.container.node;
  if (container.nodeType === 3) return { container, offset: point.offset };
  // An element's offset counts the children the view keeps.
  const kept = point.container.kept();
  const child = kept[point.offset];
  return {
    container,
    offset:
      child === undefined
        ? container.childNodes.length
        : Array.prototype.indexOf.call(container.childNodes, child),
  };
}

/** editableOffset of a real DOM point in `root` as `view` sees it (-1: not in what it sees). */
export function viewOffset(root: Node, container: Node, offset: number, view?: EditableView) {
  if (view === undefined)
    return editableOffset(
      root as unknown as EditableTextNode,
      container as unknown as EditableTextNode,
      offset,
    );
  for (let node: Node | null = container; node !== null && node !== root; node = node.parentNode)
    if (view.skip?.(node) === true) return -1;
  const wrap = wrapper(view);
  let at = offset;
  if (container.nodeType !== 3) {
    // Children before the point that the view keeps.
    const all = Array.from(container.childNodes).slice(0, offset);
    at = view.skip === undefined ? all.length : all.filter((child) => !view.skip!(child)).length;
  }
  return editableOffset(wrap(root), wrap(container), at);
}
