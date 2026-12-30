/**
 * The log's lines about viewer connections: why each one ended, and what the page says of one that
 * it lost. Without them a page that was hidden, a link that broke and a restart look the same.
 * A line names the session, never an address or a person.
 */
import { VIEWER_REPLACED_CODE, type LoopbackState, type MicReport } from "@mirror/protocol";

const HOUR_MS = 60 * 60_000;

/** One viewer connection, for its last line. */
export interface ViewerSpan {
  sessionId: string;
  phone: boolean;
  startedAt: number;
  /** Since when its page has been hidden, if it is. */
  hiddenAt?: number | undefined;
}

/** The connection's `lost` parameter: why the page gave its last one up, for how long, how many tries. */
const LOST = /^([a-z]{1,20}(?:-\d{4})?)\.(\d{1,9})\.(\d{1,5})$/;

export function viewerLog(write: (line: string) => void = console.log, now = () => Date.now()) {
  /** When each session's connections of the last hour ended. */
  const ends = new Map<string, number[]>();
  return {
    ended({ sessionId, phone, startedAt, hiddenAt }: ViewerSpan, why: string): void {
      const at = now();
      const recent = (ends.get(sessionId) ?? []).filter((end) => at - end < HOUR_MS);
      recent.push(at);
      ends.set(sessionId, recent);
      write(
        `viewer: ${sessionId} ${phone ? "phone" : "computer"} ${span(at - startedAt)}, ${why}` +
          (hiddenAt === undefined ? "" : `, hidden for ${span(at - hiddenAt)}`) +
          ` (${recent.length} in the last hour)`,
      );
    },
    /** A page is back from a loss: what the gateway could not see of it. */
    back(sessionId: string, lost: string | null): void {
      const said = LOST.exec(lost ?? "");
      if (said === null) return;
      write(
        `viewer: ${sessionId} back after ${span(Number(said[2]))}, ${said[3]} tries, lost by: ${said[1]}`,
      );
    },
    forget: (sessionId: string): void => void ends.delete(sessionId),
  };
}

/** What a close event of the socket says, when the gateway did not end the connection itself. */
export function closedBy(code: number, reason: string): string {
  switch (code) {
    case 1000:
      return `the page: ${/^[a-z -]{1,40}$/.test(reason) ? reason : "done"}`;
    case 1001:
      return "the page was closed or loaded again";
    // An earlier build's page says nothing when it closes, as it did whenever it was hidden.
    case 1005:
      return "the page closed it";
    case 1006:
      return "the link broke";
    case VIEWER_REPLACED_CODE:
      return "another page took over";
    default:
      return `code ${code}`;
  }
}

/**
 * What a page says of a capture of its device's microphone: with none of its frames, or silent ones, it is
 * the device that gives nothing, and else the way from here to the page. It comes from outside.
 */
export function micLine(sessionId: string, given: { [Of in keyof MicReport]?: unknown } | null) {
  const { isOn, seconds, frames, held, level, context, rate, route, renewed, breaks, loopback } =
    given ?? {};
  const word = (value: unknown) =>
    typeof value === "string" && /^[a-z]{1,20}$/.test(value) ? value : "?";
  const count = (value: unknown) => (Number.isSafeInteger(value) ? `${value as number}` : "?");
  const { ice, sender, receiver } = (loopback ?? {}) as { [Of in keyof LoopbackState]?: unknown };
  const tried = `, WebRTC ${word(ice)} with ${count(sender)} and ${count(receiver)} addresses`;
  return (
    `voice: ${sessionId} microphone ${isOn === true ? "is" : "was"} on for ${count(seconds)} s, ` +
    `${count(frames)} frames, ${word(level)}, ${count(held)} held back, renewed ${count(renewed)}×, ` +
    `context ${word(context)} at ${count(rate)} Hz, sound by ${word(route)}` +
    (loopback ? tried : "") +
    (breaks === undefined ? "" : `, which broke off ${count(breaks)}×`)
  );
}

/** No more lines than so many a minute for each session: how many a page sends is its own. */
export function atMost(lines: number, write: (line: string) => void = console.log, now = Date.now) {
  const last = new Map<string, number[]>();
  return (sessionId: string, line: string): void => {
    for (const [id, at] of last) if (now() - at.at(-1)! > 60_000) last.delete(id);
    const recent = (last.get(sessionId) ?? []).filter((at) => now() - at < 60_000);
    if (recent.length >= lines) return;
    last.set(sessionId, [...recent, now()]);
    write(line);
  };
}

export function span(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)} s`;
  if (seconds < 120) return `${Math.round(seconds)} s`;
  return `${Math.round(seconds / 60)} min`;
}
