/**
 * Where a press on an element goes in the page, decided from what is really there.
 *
 * The viewer says where in the element it was pressed. Its layout is not the page's: far down a long
 * conversation the same fraction of the element that holds it is tens of pixels off, and the
 * composer lies over that element's end. So a press beside a message could press Send.
 */
import { flatParent, type WheelPointDom } from "./wheel-point";
import { AROUND, CONTROLS, FIELDS, controlName, type PressPlace } from "@mirror/protocol";

/** How far apart the places are that are tried in place of the one asked for. */
const STEP_PX = 6;

type Dom = Pick<WheelPointDom, "hit" | "style">;

function within(element: Element | null, outer: Element): boolean {
  for (let at = element; at !== null; at = flatParent(at)) if (at === outer) return true;
  return false;
}

/** The control an element belongs to, or what the page's cursor says can be pressed. */
function controlOf(element: Element, dom: Dom): Element | null {
  let pointed: Element | null = null;
  for (let at: Element | null = element; at !== null; at = flatParent(at)) {
    // A box and its label are one.
    if (at.matches(CONTROLS)) return at.closest("label") ?? at;
    if (dom.style(at).cursor === "pointer") pointed = at;
    else if (pointed !== null) break;
  }
  return pointed;
}

function topmost(element: Element, x: number, y: number, dom: Dom): Element | null {
  let hit = dom.hit(element.getRootNode() as Document | ShadowRoot, x, y);
  for (let depth = 0; hit !== null && hit !== element && depth < 32; depth++) {
    const inner = hit.shadowRoot && dom.hit(hit.shadowRoot, x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

/**
 * The place asked for, unless another control is there: then the nearest one above or below it that
 * is the element's own. Null when no part of it can be pressed without pressing something else.
 */
export function pressPlace(
  element: Element,
  { rx, ry, name, clear }: PressPlace,
  dom: Dom,
): Pick<PressPlace, "rx" | "ry"> | null {
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  if (view === null || !(rect.width > 0) || !(rect.height > 0)) return { rx, ry };
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, view.innerHeight) - 1;
  const left = Math.max(rect.left, 0);
  const right = Math.min(rect.right, view.innerWidth) - 1;
  if (bottom < top || right < left) return { rx, ry };
  const x = Math.min(right, Math.max(left, rect.left + rx * rect.width));
  const y = Math.min(bottom, Math.max(top, rect.top + ry * rect.height));
  const own = controlOf(element, dom);
  const isIts = (hit: Element | null) => {
    if (hit === null) return true;
    const control = controlOf(hit, dom);
    if (control === null || control === own) return true;
    // The viewer names the outer one of two, such as a row that holds a switch.
    if (own !== null && within(control, own)) return true;
    // Beside the text of a field, in the box that holds it, is the field, too.
    if (control.matches(FIELDS) && within(control, element)) return true;
    // A stand-in for a control that the page has made anew: that one is what was pressed.
    const called = control.matches(CONTROLS) ? controlName(control) : "";
    return called === name && within(control, element);
  };
  /** A tap this near another control would be taken for that one's. */
  const isClear = (atY: number) =>
    AROUND.every(([dx, dy]) => isIts(topmost(element, x + dx, atY + dy, dom)));
  const its = isIts(topmost(element, x, y, dom));
  if (its && (!clear || isClear(y))) return { rx, ry };
  // Elsewhere, but still near another control, a tap would be no better off.
  let near: Pick<PressPlace, "rx" | "ry"> | null = its ? { rx, ry } : null;
  for (let far = STEP_PX; y - far >= top || y + far <= bottom; far += STEP_PX) {
    for (const at of [y - far, y + far]) {
      if (at < top || at > bottom) continue;
      const hit = topmost(element, x, at, dom);
      if (hit === null || !within(hit, element) || !isIts(hit)) continue;
      const place = { rx, ry: (at - rect.top) / rect.height };
      if (isClear(at)) return place;
      if (!clear) near ??= place;
    }
  }
  return near;
}
