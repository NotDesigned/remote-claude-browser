/**
 * Tells a picture view which of its wheels the page has taken, and when the picture shows it.
 *
 * The second is known here only by time: the page draws within a few of its frames, and the display
 * is read 24 times a second. It is sent on the pictures' own connection, after them, so the viewer
 * need not guess how long its link takes: what is not on the pictures it has by then, the page did
 * not do.
 */
import type { TabId } from "@mirror/protocol";

/** From a wheel's answer until every picture that shows it has left, on a page with work to do. */
const SHOWN_MS = 250;

export interface WheelReports {
  /** The page has answered this wheel. */
  taken(viewerId: string, tab: TabId, n: number): void;
  dispose(): void;
}

export function createWheelReports(
  send: (
    viewerId: string,
    message: { t: "px-scrolled"; tab: TabId; n: number; shown?: true },
  ) => void,
  /** No pictures are taken while a viewer is behind with those it was sent. */
  behind: () => boolean = () => false,
): WheelReports {
  const waiting = new Map<string, { n: number; timer: ReturnType<typeof setTimeout> }>();
  return {
    taken(viewerId, tab, n) {
      send(viewerId, { t: "px-scrolled", tab, n });
      // One of a scroll that goes on is reported while it does: the page may not follow it at all.
      const key = `${viewerId}\n${tab}`;
      if (waiting.has(key)) {
        waiting.get(key)!.n = n;
        return;
      }
      const report = (reported: number) => {
        const timer = setTimeout(() => {
          if (behind()) return report(reported);
          send(viewerId, { t: "px-scrolled", tab, n: reported, shown: true });
          const { n } = waiting.get(key)!;
          if (n === reported) waiting.delete(key);
          else report(n);
        }, SHOWN_MS);
        timer.unref?.();
        waiting.set(key, { n: waiting.get(key)?.n ?? reported, timer });
      };
      report(n);
    },
    dispose() {
      for (const { timer } of waiting.values()) clearTimeout(timer);
      waiting.clear();
    },
  };
}
