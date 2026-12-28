/**
 * What the page shows around a text field, read from the replay: an open menu that takes the
 * field's keys, the controls that send what the field holds or stop a reply, and those below it.
 */
import { hybridFieldElement } from "./keys";
import { isElement } from "./pointer";

/** How far from the field a visible listbox or menu still belongs to it, in CSS pixels. */
const MENU_REACH_PX = 400;

/**
 * A page menu is open for the field: the field says so (aria-expanded, aria-activedescendant),
 * or a visible listbox or menu with options is shown next to it (claude.ai's slash commands and
 * mentions, a search box's suggestions).
 */
export function menuOpenFor(field: HTMLElement): boolean {
  if (field.getAttribute("aria-expanded") === "true") return true;
  if ((field.getAttribute("aria-activedescendant") ?? "") !== "") return true;
  const doc = field.ownerDocument;
  if (typeof doc.querySelectorAll !== "function") return false;
  const box = field.getBoundingClientRect();
  for (const list of doc.querySelectorAll('[role="listbox"],[role="menu"]')) {
    if (field.contains(list)) continue;
    if (list.querySelector('[role="option"],[role="menuitem"]') === null) continue;
    const rect = list.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.bottom < box.top - MENU_REACH_PX || rect.top > box.bottom + MENU_REACH_PX) continue;
    return true;
  }
  return false;
}

/** What a press on may send the field being edited. */
export const SEND_CONTROLS = "button,[role=button],input[type=submit],input[type=button]";
/** A control that says it sends (claude.ai: `chat-input-send`, "Send message"). */
export const SEND_BUTTON =
  'button[type=submit],input[type=submit],[data-testid*="send" i],[aria-label*="send" i],[aria-label*="发送"]';
/**
 * Whether what is typed depends on a press on `node`: on a text field it takes the page's focus
 * there, on a send control it parts what was typed before it from what comes after.
 */
export function pressServesTyping(node: Node | null): boolean {
  const element = isElement(node) ? node : (node?.parentElement ?? null);
  return element !== null && (hybridFieldElement(element) !== null || pressSends(element));
}
/** Whether a press there sends what is typed, and typing goes on where it is. */
export const pressSends = (element: Element): boolean => element.closest(SEND_BUTTON) !== null;
/** Whether a press there opens a list of the browser's own, over whatever lies beside it. */
export const opensList = (element: Element): boolean =>
  element.closest(
    "select:not([multiple]), input:is([list], [type=date], [type=time], [type=month], [type=week], [type=datetime-local], [type=color])",
  ) !== null;
/** A control that stops a reply being written (claude.ai/code: `code-prompt-stop`, "Stop"). */
const STOP_BUTTON =
  '[data-testid*="stop" i],[aria-label="Stop" i],[aria-label*="stop generating" i],[aria-label*="stop response" i],[aria-label*="停止"]';
/** How many ancestors of the field are searched for its own controls. */
const CONTROL_REACH = 8;
/** How far under a field's text its own controls end at most, in CSS pixels. */
const CONTROLS_BELOW_PX = 120;

const isShown = (element: Element) =>
  typeof element.getClientRects !== "function" || element.getClientRects().length > 0;
/** Not one that is faded out under another, which the page has in its place and nobody can press. */
const isThere = (button: Element) => {
  if (!isShown(button) || button.closest("[inert]") !== null) return false;
  const { visibility, pointerEvents } = button.ownerDocument.defaultView!.getComputedStyle(button);
  return visibility === "visible" && pointerEvents !== "none";
};

/**
 * The bottom of what the person needs in sight to use the field: of its text that shows (a long draft
 * scrolls in a box of its own), and of the controls close below that, as a composer's send button.
 * They are the ones in its nearest ancestor that has any there, whatever they do: a composer may have
 * its send button only once there is text.
 */
export function fieldBottom(field: HTMLElement): number {
  const { body, defaultView } = field.ownerDocument;
  const view = defaultView!;
  let bottom = field.getBoundingClientRect().bottom;
  let box = field.parentElement;
  for (let depth = 0; box !== null && depth < CONTROL_REACH; depth++, box = box.parentElement) {
    // The body's overflow, and the root's, is the window's.
    if (!box.contains(body) && view.getComputedStyle(box).overflowY !== "visible")
      bottom = Math.min(bottom, box.getBoundingClientRect().bottom);
    const below = [...box.querySelectorAll(SEND_CONTROLS)]
      .map((control) => control.getBoundingClientRect())
      .filter((at) => at.height > 0)
      .filter((at) => at.bottom > bottom && at.bottom <= bottom + CONTROLS_BELOW_PX);
    if (below.length > 0) return Math.max(...below.map((at) => at.bottom));
  }
  return bottom;
}

/**
 * Whether Enter in this field is known not to send: next to it the page shows a stop control and
 * no usable send control (a reply being written that a message cannot join). The field's own
 * controls are the ones in its nearest ancestor that holds any.
 */
export function sendBlockedFor(field: HTMLElement): boolean {
  let box: Element | null = field.parentElement;
  for (let depth = 0; box !== null && depth < CONTROL_REACH; depth++, box = box.parentElement) {
    if (typeof box.querySelectorAll !== "function") return false;
    const stops = [...box.querySelectorAll(STOP_BUTTON)].filter(isThere);
    const sends = [...box.querySelectorAll(SEND_BUTTON)].filter(
      (button) =>
        isThere(button) &&
        !(button as HTMLButtonElement).disabled &&
        button.getAttribute("aria-disabled") !== "true",
    );
    if (stops.length === 0 && sends.length === 0) continue;
    return stops.length > 0 && sends.length === 0;
  }
  return false;
}
