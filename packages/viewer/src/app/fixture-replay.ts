/** A recording shown instead of a live page (?fixture=<path>): no gateway, no session. */
import { EventType, type AgentMsg, type eventWithTime } from "@mirror/protocol";
import type { Mirror } from "../mirror";

/** The tab a fixture replay shows. */
export const FIXTURE_TAB = "fixture-tab";

export async function replayFixture(
  path: string,
  mirror: Mirror,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(`fixture request failed: ${response.status}`);
  const messages = (await response.json()) as AgentMsg[];
  if (signal?.aborted) return;
  const events = messages.flatMap((message): eventWithTime[] =>
    message.kind === "rrweb" ? [message.e] : [],
  );
  const snapshotEnd = events.findIndex((event) => event.type === EventType.FullSnapshot);
  if (snapshotEnd < 0) throw new Error("fixture has no FullSnapshot");
  mirror.handle({
    t: "snapshot",
    tab: FIXTURE_TAB,
    epoch: 1,
    seq: snapshotEnd + 1,
    data: events.slice(0, snapshotEnd + 1),
  });
  const tail = events.slice(snapshotEnd + 1);
  if (tail.length > 0)
    mirror.handle({ t: "delta", tab: FIXTURE_TAB, epoch: 1, seq: snapshotEnd + 2, data: tail });
}
