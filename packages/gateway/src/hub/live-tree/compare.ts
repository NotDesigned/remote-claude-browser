/** The live tree against the page's own snapshot of the same document. */
import { NATURAL_SIZE } from "@mirror/protocol";
import { declarationMap } from "./inline-style";
import {
  isIframe,
  NodeKind,
  PARENT,
  SHADOW,
  type AttributeValue,
  type LiveTree,
  type TNode,
} from "./live-tree";

export interface Mismatch {
  id: number;
  kind: string;
}

/**
 * Differences between a tree and one just seeded from the page's snapshot (ids are stable across
 * same-document snapshots). Volatile media time and picture sizes, adopted sheets (whose ids the recorder mints
 * again) and style text whose form differs (a sheet's text against its children's) are not
 * compared. An inline style that differs as text is reported as kind "style": the page writes it
 * as the browser serializes it ("0px" for "0"), which needs a CSS engine to compare; the
 * acceptance run compares it in a browser.
 */
export function compareTrees(tree: LiveTree, page: LiveTree): Mismatch[] {
  const mismatches: Mismatch[] = [];
  const add = (id: number, kind: string) => {
    if (mismatches.length < 50) mismatches.push({ id, kind });
  };
  if (page.meta.width !== tree.meta.width || page.meta.height !== tree.meta.height) add(0, "meta");
  const visit = (mine: TNode, theirs: TNode) => {
    if (mine.type !== theirs.type || mine.tagName !== theirs.tagName) {
      add(mine.id, "node");
      return;
    }
    if (mine.type === NodeKind.Element) compareAttributes(mine, theirs, add);
    const styleForm =
      mine.type === NodeKind.Element &&
      mine.tagName === "style" &&
      (typeof mine.attributes?._cssText === "string") !==
        (typeof theirs.attributes?._cssText === "string");
    if (styleForm) return;
    if (
      mine.type !== NodeKind.Element &&
      mine.type !== NodeKind.Document &&
      (mine.textContent ?? "") !== (theirs.textContent ?? "")
    ) {
      const parent = mine[PARENT];
      const capturedStyle =
        parent?.tagName === "style" && typeof parent.attributes?._cssText === "string";
      if (!capturedStyle) add(mine.id, "text");
    }
    for (const shadow of [false, true]) {
      const a = shadow ? (mine[SHADOW] ?? []) : (mine.childNodes ?? []);
      const b = shadow ? (theirs[SHADOW] ?? []) : (theirs.childNodes ?? []);
      if (a.length !== b.length || a.some((child, index) => child.id !== b[index]!.id)) {
        add(mine.id, shadow ? "shadow-children" : "children");
        continue;
      }
      a.forEach((child, index) => visit(child, b[index]!));
    }
    if (isIframe(mine)) {
      const a = tree.frames.get(mine.id);
      const b = page.frames.get(theirs.id);
      if ((a === undefined) !== (b === undefined))
        add(mine.id, a === undefined ? "frame-missing" : "frame-not-in-page");
      else if (a !== undefined && b !== undefined) {
        if (a.id !== b.id) add(mine.id, "frame-id");
        else visit(a, b);
      }
    }
  };
  if (tree.root.id !== page.root.id) add(tree.root.id, "root");
  else visit(tree.root, page.root);
  return mismatches;
}

// The time a medium has come to, whether a frame was still empty when it was written, and the size
// of a picture, which is told only when the page is laid out by it.
const VOLATILE_ATTRIBUTES = new Set(["rr_mediaCurrentTime", "rr_src", NATURAL_SIZE]);

/** Mismatches this module can judge: not inline-style text, which needs a CSS engine. */
export function significantMismatches(mismatches: readonly Mismatch[]): Mismatch[] {
  return mismatches.filter(({ kind }) => kind !== "style");
}

/** What an attribute of a field shows: ticked is true or "", and an empty value may be left out. */
function shown(name: string, value: AttributeValue | undefined): string {
  if (name === "checked" || name === "selected") return String(value !== undefined);
  return String(name === "value" ? (value ?? "") : value);
}

function inSelect(node: TNode): boolean {
  let up = node[PARENT];
  while (up && up.tagName !== "select") up = up[PARENT];
  return Boolean(up);
}

function compareAttributes(
  mine: TNode,
  theirs: TNode,
  add: (id: number, kind: string) => void,
): void {
  const a = mine.attributes ?? {};
  const b = theirs.attributes ?? {};
  const style = mine.tagName === "style" || mine.tagName === "link";
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const name of names) {
    if (VOLATILE_ATTRIBUTES.has(name)) continue;
    if (style && name === "_cssText") continue;
    // A select's value follows its options (compared on their own): one that lost its options
    // has none, whatever input said before.
    if (mine.tagName === "select" && name === "value") continue;
    // Only a box or a choice shows that it is ticked, and only a select which option is chosen.
    if (name === "checked" && a.type !== "checkbox" && a.type !== "radio") continue;
    if (name === "selected" && !inSelect(mine)) continue;
    const x = a[name];
    const y = b[name];
    if (name === "style" && typeof x === "string" && typeof y === "string") {
      const mapA = declarationMap(x);
      const mapB = declarationMap(y);
      if (mapA.size !== mapB.size || [...mapA].some(([key, value]) => mapB.get(key) !== value))
        add(mine.id, "style");
      continue;
    }
    if (shown(name, x) !== shown(name, y)) add(mine.id, `attr:${name}`);
  }
}
