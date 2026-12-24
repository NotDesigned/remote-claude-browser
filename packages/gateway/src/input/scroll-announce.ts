/**
 * A page that follows a live transcript to its end puts back any scroll it did not see a person
 * start, and only wheel input tells it one did. The agent used to dispatch a synthetic WheelEvent
 * for that, which a page can tell from a real one (`isTrusted` is false). With hardening the relay
 * sends the browser real input instead, before the agent's exact `scrollTo` lands the final
 * position.
 *
 * Whether there is a scroll up at all is the page's call, not the viewer's: the agent compares the
 * requested position with where the scroller is now (the page may have followed its end since the
 * viewer last reported, or be another document), and picks a point that hit-tests to the scroller
 * itself, so Chromium does not hand the wheel to a nested scroller, an overlay or a frame there.
 * The gateway keeps no positions of its own.
 */
import type { WheelPointResult } from "@mirror/protocol";

/** A finger scrolls once it has moved this far (Chromium's touch slop, 15 px). */
const TOUCH_SLOP_PX = 16;
/** Scrolls this close to each other are one gesture. */
const GESTURE_MS = 1_000;

export interface ScrollAnnouncerDeps {
  send(sessionId: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /**
   * Where a wheel would scroll this scroller (nodeId 0: the page itself) up towards `y`, in the
   * tab's viewport, as the agent judges it from the page's live position; undefined for no wheel.
   * A page that is busy is waited for only as long as a scroll itself would be, or `briefly`.
   */
  locate(
    tabId: string,
    nodeId: number,
    y: number,
    briefly: boolean,
  ): Promise<WheelPointResult | undefined>;
}

export interface ScrollAnnouncer {
  /** Called with every scroll the relay sends, before the agent's scroll command. */
  announce(tabId: string, sessionId: string, nodeId: number, y: number): Promise<void>;
}

export function createScrollAnnouncer(deps: ScrollAnnouncerDeps): ScrollAnnouncer {
  const wheel = (sessionId: string, point: WheelPointResult) =>
    deps.send(sessionId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX: 0,
      deltaY: -point.dy,
      modifiers: 0,
      pointerType: "mouse",
    });
  /**
   * The gesture whose scroll up the page has seen. It let go of its end then: the rest of the gesture
   * is not held up for a busy page.
   */
  let seen: { tabId: string; nodeId: number; at: number } | undefined;
  return {
    async announce(tabId, sessionId, nodeId, y) {
      if (!Number.isFinite(y)) return;
      const goesOn =
        seen?.tabId === tabId && seen.nodeId === nodeId && Date.now() - seen.at < GESTURE_MS;
      if (goesOn) seen!.at = Date.now();
      const point = await deps.locate(tabId, nodeId, y, goesOn);
      // A scroll down may have taken the page to its end, which it then follows again.
      seen = point === undefined ? undefined : { tabId, nodeId, at: Date.now() };
      if (point === undefined) return;
      if (point.touch !== true) {
        await wheel(sessionId, point);
        return;
      }
      // A phone does not wheel: a short touch drag is what its person would send. It goes a part of
      // the way, so that the exact position ends it. (Input.synthesizeScrollGesture answers that it
      // did this, but the page gets no touchmove and does not scroll.)
      const lifted = Date.now() / 1_000;
      const part = TOUCH_SLOP_PX + point.dy * 0.6;
      for (const [type, moved, before] of [
        ["touchStart", 0, 0.24],
        ["touchMove", TOUCH_SLOP_PX, 0.22],
        ["touchMove", part, 0.2],
        // By these times the finger rests before it is lifted: the page does not coast on.
        ["touchMove", part, 0.1],
        ["touchEnd", undefined, 0],
      ] as const)
        await deps.send(sessionId, "Input.dispatchTouchEvent", {
          type,
          touchPoints: moved === undefined ? [] : [{ x: point.x, y: point.y + moved }],
          timestamp: lifted - before,
        });
    },
  };
}

export function isWheelPoint(value: unknown): value is WheelPointResult {
  if (typeof value !== "object" || value === null) return false;
  const point = value as Partial<WheelPointResult>;
  return (
    [point.x, point.y, point.dy].every(
      (part) => typeof part === "number" && Number.isFinite(part),
    ) && point.dy! > 0
  );
}

/** Whether a point is inside the viewport and, for a frame's content, inside its frames. */
export function insideViewport(
  point: { x: number; y: number },
  viewport: { w: number; h: number } | undefined,
  clip?: { left: number; top: number; right: number; bottom: number },
): boolean {
  const { x, y } = point;
  if (x < 0 || y < 0) return false;
  if (clip !== undefined && (x < clip.left || x >= clip.right || y < clip.top || y >= clip.bottom))
    return false;
  return viewport === undefined || (x < viewport.w && y < viewport.h);
}
