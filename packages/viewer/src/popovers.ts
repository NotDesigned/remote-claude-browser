/**
 * Opens and closes the page's popovers here as the page does: only then does this browser show them,
 * above all else, and the page's own `:popover-open` rules hold. Each is a manual one here. The
 * browser would close the others by itself when one opens, or at a press beside it, and only the page
 * knows whether that is what it does.
 */
import { EventType, IncrementalSource, POPOVER_OPEN, type eventWithTime } from "@mirror/protocol";
import type { Replayer } from "@rrweb/replay";

type Attributes = Record<string, unknown>;
type Popover = HTMLElement & { showPopover?(): void; hidePopover?(): void };

export function popoverReplay() {
  /** Those with something new to do, once they are in their document. */
  const unsettled = new Map<Popover, boolean>();

  const say = (node: Node | null, attributes: Attributes | undefined) => {
    if (node?.nodeType !== 1 || attributes === undefined) return;
    const popover = node as Popover;
    if (typeof attributes.popover === "string") popover.setAttribute("popover", "manual");
    if (attributes[POPOVER_OPEN] !== undefined)
      unsettled.set(popover, attributes[POPOVER_OPEN] !== null);
  };
  const settle = () => {
    for (const [popover, open] of unsettled) {
      if (!popover.isConnected) continue;
      unsettled.delete(popover);
      try {
        if (popover.matches(":popover-open") === open) continue;
        if (open) popover.showPopover?.();
        else popover.hidePopover?.();
      } catch {
        // A browser without popovers shows every one of them, or the page's element is none here.
      }
    }
  };

  return {
    /** Also to be called before a snapshot's scrollers are put where the page has them. */
    settle,
    onBuild(node: Node, { replayer }: { replayer: Pick<Replayer, "getMirror"> }) {
      // A frame's document, whose scrollers are next.
      if (node.nodeType === 9) return settle();
      const recorded = replayer.getMirror().getMeta(node as never) as { attributes?: Attributes };
      say(node, recorded?.attributes);
    },
    handler(
      event: eventWithTime,
      _isSync: boolean,
      { replayer }: { replayer: Pick<Replayer, "getMirror"> },
    ) {
      if (
        event.type === EventType.IncrementalSnapshot &&
        event.data.source === IncrementalSource.Mutation
      )
        for (const { id, attributes } of event.data.attributes)
          say(replayer.getMirror().getNode(id), attributes);
      settle();
    },
  };
}
