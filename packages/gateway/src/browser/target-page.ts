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
