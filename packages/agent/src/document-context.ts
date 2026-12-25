import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  POPOVER_OPEN,
  type eventWithTime,
} from "@mirror/protocol";

/** rrweb-snapshot's NodeType.Document, a serialized node's `type`. */
export const SERIALIZED_DOCUMENT_NODE = 0;

interface SerializedNode {
  type: number;
  id: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNode[];
  documentUrl?: string;
  baseUrl?: string;
}

/**
 * Capture before rrweb remaps child-frame ids into the top document's namespace. The same walk
 * gives the pictures it passes their natural size (natural-size.ts), says which popovers are open
 * (popovers.ts), and notes the frames: the snapshot's, or each added tree's, in order. They are
 * returned so that nothing walks the trees again (see createReturnedDocumentCheck).
 */
export function captureDocumentContext(
  event: eventWithTime,
  nodeFor: (id: number) => Node | null,
  naturalSize: (picture: Node, id: number) => string | null,
  popoverOpen: (popover: Element, id: number) => boolean,
): number[][] | undefined {
  const sayOpen = (id: number, attributes: Record<string, unknown> | undefined) => {
    if (attributes?.popover === undefined || attributes.popover === null) return;
    const popover = nodeFor(id) as Element | null;
    if (popover !== null && popoverOpen(popover, id)) attributes[POPOVER_OPEN] = "";
  };
  const visit = (node: SerializedNode, frames: number[]): number[] => {
    if (node.type === SERIALIZED_DOCUMENT_NODE) {
      const document = nodeFor(node.id);
      if (document?.nodeType === 9) {
        node.documentUrl = (document as Document).URL;
        node.baseUrl = document.baseURI;
      }
    } else if (node.tagName === "iframe") frames.push(node.id);
    else if (node.tagName === "img") {
      const picture = nodeFor(node.id);
      const size = picture && naturalSize(picture, node.id);
      if (size) (node.attributes ??= {})[NATURAL_SIZE] = size;
    }
    sayOpen(node.id, node.attributes);
    for (const child of node.childNodes ?? []) visit(child, frames);
    return frames;
  };
  if (event.type === EventType.FullSnapshot)
    return [visit(event.data.node as unknown as SerializedNode, [])];
  if (
    event.type === EventType.IncrementalSnapshot &&
    event.data.source === IncrementalSource.Mutation
  ) {
    for (const { id, attributes } of event.data.attributes) sayOpen(id, attributes);
    return event.data.adds.map((addition) => visit(addition.node as unknown as SerializedNode, []));
  }
  return undefined;
}
