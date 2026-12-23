import type { Protocol } from "puppeteer-core";
import type { TargetRef } from "../types";

/** The page a target belongs to: itself, or the one its frame is in. */
export function pageOf(
  target: TargetRef | undefined,
  targets: ReadonlyMap<string, TargetRef>,
): TargetRef | undefined {
  let page = target;
  while (page?.type === "iframe")
    page = page.parentTargetId === undefined ? undefined : targets.get(page.parentTargetId);
  return page;
}

/** Whether this navigation is about to bring another document to the page of `target`. */
export const leavesPage = (
  target: TargetRef | undefined,
  { frameId, navigationType }: Protocol.Page.FrameStartedNavigatingEvent,
): boolean =>
  // A page's main frame has its target's id.
  target?.targetId === frameId && !/sameDocument/i.test(navigationType);
