/**
 * A control that was pressed shows it until the page has dealt with the press. The page's own answer
 * takes a round trip and the page's work, and a finger has no hover: until then nothing would say
 * that a tap was taken. It shows no more than that; what comes of the press is the page's to say.
 */
import type { InputUp } from "@mirror/protocol";
import { CLICK_CONTROL, isElement } from "./pointer";

/** On the pressed control in the replay (replay-styles.ts). */
export const PRESSED_ATTRIBUTE = "data-mirror-pressed";

export function createPressMark(options: {
  getNode(id: number): Node | null;
  /** The last press sent is still to be acknowledged. */
  outstanding(): boolean;
}) {
  /** The node pressed, while the button or finger is down on it. */
  let down: number | null = null;
  let marked: Element | null = null;
  const clear = () => {
    marked?.removeAttribute(PRESSED_ATTRIBUTE);
    marked = null;
  };
  return {
    /** To be told of all input, once it is sent. */
    sent(message: InputUp): void {
      if (message.t !== "ptr") return;
      const { kind, nodeId } = message;
      if (kind === "down") {
        clear();
        down = message.button === 0 ? nodeId : null;
      } else if (kind === "move" && message.pointerType === "touch") {
        // A finger that moves with it down drags.
        down = null;
      } else if (kind === "up") {
        const released = down === nodeId && options.outstanding();
        down = null;
        const node = released ? options.getNode(nodeId) : null;
        marked = isElement(node) ? node.closest(CLICK_CONTROL) : null;
        marked?.setAttribute(PRESSED_ATTRIBUTE, "");
      }
    },
    /** The page has dealt with some input. */
    settled(): void {
      if (!options.outstanding()) clear();
    },
    clear,
  };
}
