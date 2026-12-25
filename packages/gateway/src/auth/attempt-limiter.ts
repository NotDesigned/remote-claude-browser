/**
 * Limits password checks (signing in, changing a password).
 *
 * - A client, and a device or user the gateway already knows, has at most one check in flight and
 *   waits longer after each failure. The right password forgets the failures under that name only:
 *   else an own account would clear the guesses at somebody else's.
 * - A name takes a number of failures from strangers in a while, wherever they come from. It is
 *   more than one client gets to in that time, so that one alone cannot close a name to its owner.
 * - Strangers get at most `maxPending` checks at once, which bounds the scrypt work anyone can ask of
 *   the gateway.
 *
 * Whoever the gateway knows is held to the first only, and so gets in while strangers use up the rest.
 */
import { isIP } from "node:net";
import { parseIpv6 } from "../net/public-target";

/** Password checks at once for all clients the gateway does not know. */
export const MAX_PENDING_LOGINS = 16;
const MAX_KEYS = 10_000;
const RESET_MS = 15 * 60_000;
/** One client alone fails about 35 times in RESET_MS. */
const MAX_NAME_FAILURES = 100;
/** Failures that count for the wait; from the 7th on it is the longest. */
const KEPT_FAILURES = 16;

interface Attempt {
  /** The last failures. */
  failed: { name: string; at: number }[];
  until: number;
  at: number;
  pending: boolean;
}

export interface PasswordCheck {
  ip: string;
  /** Whose password it is, the same for every spelling (usernameKey). */
  name: string;
  /** The signed-in user, or the device somebody signed in on before, that the request proves. */
  holder?: string;
}

/** A check that was let through; exactly one of its methods should be called when it is done. */
export interface AttemptTicket {
  /** The password matched: the failures under this name are forgotten. */
  succeed(): void;
  /** The password did not match: the next check has to wait longer. */
  fail(): void;
  /** The check did not finish (an error): nothing is counted. */
  release(): void;
}

export type AttemptLimiter = ReturnType<typeof createAttemptLimiter>;

/**
 * What counts as one client: an address, but for IPv6 the /64 it is in. A customer has at least
 * that many addresses, and could use another one each time.
 */
export function clientNetwork(ip: string): string {
  const words = isIP(ip) === 6 ? parseIpv6(ip.toLowerCase().split("%", 1)[0]!) : undefined;
  if (!words) return ip;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff)
    return words
      .slice(6)
      .flatMap((word) => [word >> 8, word & 0xff])
      .join(".");
  return `${words
    .slice(0, 4)
    .map((word) => word.toString(16))
    .join(":")}::/64`;
}

export function createAttemptLimiter(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const attempts = new Map<string, Attempt>();
  const names = new Map<string, { failures: number; at: number }>();
  let strangers = 0;

  const prune = (at: number) => {
    if (attempts.size >= MAX_KEYS) {
      for (const [key, value] of attempts)
        if (!value.pending && at - value.at > RESET_MS) attempts.delete(key);
      for (const [key, value] of attempts) {
        if (attempts.size < MAX_KEYS) break;
        if (!value.pending) attempts.delete(key);
      }
    }
    // Oldest first: a name's time begins when it is added.
    for (const [name, value] of names) {
      if (names.size < MAX_KEYS && at - value.at < RESET_MS) break;
      names.delete(name);
    }
  };

  return {
    /** A ticket for one check, or undefined: wait and try again. */
    begin({ ip, name, holder }: PasswordCheck): AttemptTicket | undefined {
      const at = now();
      prune(at);
      const stranger = holder === undefined;
      if (stranger && strangers >= MAX_PENDING_LOGINS) return undefined;
      if (stranger && (names.get(name)?.failures ?? 0) >= MAX_NAME_FAILURES) return undefined;
      const keys = [clientNetwork(ip), ...(stranger ? [] : [`holder ${holder}`])];
      for (const key of keys) {
        const previous = attempts.get(key);
        if (previous && (previous.pending || previous.until > at)) return undefined;
      }
      const held = keys.map((key) => {
        const previous = attempts.get(key);
        const attempt: Attempt = {
          failed: (previous?.failed ?? []).filter((failure) => at - failure.at < RESET_MS),
          until: 0,
          at,
          pending: true,
        };
        attempts.set(key, attempt);
        return [key, attempt] as const;
      });
      if (stranger) strangers++;
      let settled = false;
      const settle = (outcome: "succeed" | "fail" | "release") => {
        if (settled) return;
        settled = true;
        if (stranger) strangers--;
        for (const [key, attempt] of held) {
          attempt.pending = false;
          if (outcome === "succeed") {
            attempt.failed = attempt.failed.filter((failure) => failure.name !== name);
            if (!attempt.failed.length) attempts.delete(key);
          } else if (outcome === "fail") {
            attempt.failed = [...attempt.failed, { name, at: now() }].slice(-KEPT_FAILURES);
            attempt.until = now() + Math.min(30_000, 500 * 2 ** (attempt.failed.length - 1));
          }
        }
        if (stranger && outcome === "fail") {
          const counted = names.get(name);
          if (counted) counted.failures++;
          else names.set(name, { failures: 1, at: now() });
        }
      };
      return {
        succeed: () => settle("succeed"),
        fail: () => settle("fail"),
        release: () => settle("release"),
      };
    },
  };
}
