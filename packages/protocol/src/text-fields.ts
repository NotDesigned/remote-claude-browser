/**
 * The text fields of a page that lie on top of all else, and what is in sight of each.
 *
 * Picture mode lets one type into page mode's own copy of a field, through a hole in the picture. The
 * gateway asks the page, and the viewer its copy, by the same rule, and where both have a field at the
 * same place there is a hole (viewer/src/px-fields.ts).
 */
import type { Box } from "./agent";

/** Not one for a single letter: the page moves on to the next with each, before its focus is known. */
const TEXT_FIELDS =
  ":is(textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=password], [contenteditable]:not([contenteditable] *)):read-write:not([maxlength='1'])";
/** A page's few fields; a table of hundreds is not worth the page's time. */
const MOST_LOOKED_AT = 60;
const MOST_FIELDS = 8;
const LEAST_SIDE_PX = 12;
/** The boxes of a code or a date are like that too, whatever they say they hold. */
const LEAST_SHAPE = 2;
/** So far inside its corners it is looked whether the field is on top there: they may be round. */
const CORNER_PX = 4;
const ROUND_SHARE = 0.15;

interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}
export interface FieldElement {
  readonly localName: string;
  readonly parentElement: FieldElement | null;
  readonly ownerDocument: FieldDocument;
  getBoundingClientRect(): Edges;
  contains(other: unknown): boolean;
}
export interface FieldDocument {
  readonly documentElement: { readonly clientWidth: number; readonly clientHeight: number };
  readonly defaultView: {
    getComputedStyle(element: never): { readonly overflowX: string; readonly overflowY: string };
  } | null;
  querySelectorAll(selectors: string): ArrayLike<unknown>;
  elementFromPoint(x: number, y: number): unknown;
}

/** What is in sight of a field in its document's window; null when that is next to nothing. */
export function fieldBox(field: FieldElement): Box | null {
  const { documentElement, defaultView } = field.ownerDocument;
  let { left, top, right, bottom } = field.getBoundingClientRect();
  const clip = (by: Edges) => {
    left = Math.max(left, by.left);
    top = Math.max(top, by.top);
    right = Math.min(right, by.right);
    bottom = Math.min(bottom, by.bottom);
  };
  clip({
    left: 0,
    top: 0,
    right: documentElement.clientWidth,
    bottom: documentElement.clientHeight,
  });
  for (let at = field.parentElement; at !== null; at = at.parentElement) {
    if (right - left < LEAST_SIDE_PX || bottom - top < LEAST_SIDE_PX) return null;
    const { overflowX, overflowY } = defaultView!.getComputedStyle(at as never);
    if (overflowX !== "visible" || overflowY !== "visible") clip(at.getBoundingClientRect());
  }
  const [x, y] = [Math.round(left), Math.round(top)];
  const [w, h] = [Math.round(right) - x, Math.round(bottom) - y];
  return w < LEAST_SIDE_PX || h < LEAST_SIDE_PX ? null : { x, y, w, h };
}

/** Those of a document, and not of the documents inside it. */
export function textFields<Field extends FieldElement>(
  document: FieldDocument,
): { field: Field; box: Box }[] {
  const found: { field: Field; box: Box }[] = [];
  const fields = Array.from(document.querySelectorAll(TEXT_FIELDS) as ArrayLike<Field>);
  for (const field of fields.slice(0, MOST_LOOKED_AT)) {
    const box = fieldBox(field);
    if (box === null) continue;
    const { x, y, w, h } = box;
    if (field.localName === "input" && w < h * LEAST_SHAPE) continue;
    const corner = CORNER_PX + Math.min(w, h) * ROUND_SHARE;
    const onTop = [
      [x + w / 2, y + h / 2],
      [x + corner, y + corner],
      [x + w - corner, y + h - corner],
    ].every(([x, y]) => field.contains(document.elementFromPoint(x!, y!)));
    if (onTop) found.push({ field, box });
    if (found.length === MOST_FIELDS) break;
  }
  return found;
}
