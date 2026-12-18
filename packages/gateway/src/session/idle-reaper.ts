/**
 * Whether Claude is writing a reply into a page, which closing the page would cut short: false,
 * or a fingerprint of the page's DOM (element count and text length) that changes while the reply
 * streams in, so a stop button that stays up over a page that no longer changes can be told
 * apart. Only claude.ai counts: any other site may well have a visible "stop" button forever.
 * Claude Code shows the same button, but its work runs on another machine and goes on without
 * the page.
 */
export const PAGE_GENERATING_EXPRESSION = `(() => /(^|\\.)claude\\.ai$/.test(location.hostname) && !/^\\/code(\\/|$)/.test(location.pathname) && [...document.querySelectorAll('button')].some(e => e.getClientRects().length > 0 && /stop|停止/i.test((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('data-testid') || ''))) && document.getElementsByTagName('*').length + ':' + (document.body ? document.body.textContent.length : 0))()`;

/**
 * A page that reports generating but whose DOM has not changed at all for this long is stuck, not
 * writing: a streaming reply changes the page every few seconds, and even a long tool call or
 * research step updates its progress well within ten minutes.
 */
export const STALLED_GENERATION_MS = 10 * 60_000;
/**
 * However busy a page looks, a session offline this long is released (or after its grace period,
 * when that is longer). Far beyond the longest replies and research runs, it only bounds a page
 * whose busy signal keeps changing without end.
 */
export const MAX_BUSY_OFFLINE_MS = 6 * 60 * 60_000;
/** While in its grace period, an offline page is asked this often whether it is generating. */
export const BUSY_PROBE_INTERVAL_MS = 60_000;
/** Over its user's limit, an offline session is released once offline at least this long. */
export const OVER_LIMIT_MIN_OFFLINE_MS = 60_000;
/** Under memory pressure, an offline session is released once offline at least this long. */
export const PRESSURE_MIN_OFFLINE_MS = 5 * 60_000;

export interface IdleSession {
  sid: string;
  /** Stable record identity, replaced whenever the workspace is assigned to another owner. */
  token: unknown;
  /** The user the session belongs to, whose offline sessions are counted together. */
  user?: string;
}

/** Not generating, generating (cannot tell stuck), or generating with a DOM fingerprint. */
export type BusyState = boolean | { activity: string };

export interface IdleReaperOptions {
  sessions(): readonly IdleSession[];
  isOnline(sid: string): boolean;
  isBusy(sid: string): Promise<BusyState>;
  release(sid: string, token: unknown): Promise<void>;
  /** How many offline sessions a user keeps running; beyond it the longest idle go first. */
  keepOffline?(user: string): number;
  now?: () => number;
  graceMs?: number;
  /** Offline this long, a workspace is released even while a page still reports being busy. */
  maxBusyOfflineMs?: number;
  /** A busy page whose DOM fingerprint stays the same this long counts as not busy. */
  stalledMs?: number;
  onError?: (error: unknown) => void;
  /** A session was put to sleep: why, and how long it had been offline. */
  onReleased?(sid: string, reason: ReleaseReason, offlineMs: number): void;
}

/**
 * Why a session was put to sleep: its grace period ran out, it stayed offline past the limit for
 * a page that keeps looking busy, its user was over their offline limit, or memory ran short.
 */
export type ReleaseReason = "grace" | "max-offline" | "over-limit" | "memory";

interface IdleState {
  token: unknown;
  offlineSince: number | null;
  /** When the idle countdown started: going offline, or the page last seen generating. */
  idleSince: number | null;
  probedAt: number | null;
  /** The busy page's last DOM fingerprint and when it last changed. */
  activity: string | undefined;
  activityAt: number;
  generation: number;
}

interface Entry {
  record: IdleSession;
  state: IdleState;
  generation: number;
}

/** Timer-free maintenance helper: callers decide when to sweep and signal reconnects via touch. */
export function createIdleReaper(options: IdleReaperOptions): {
  touch(sid: string): void;
  sweep(): Promise<void>;
  /** Memory ran short: the next sweep releases the longest idle offline session it can. */
  pressure(): void;
  dispose(): void;
} {
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? 60_000;
  if (!Number.isSafeInteger(graceMs) || graceMs < 0)
    throw new RangeError("graceMs must be a non-negative safe integer");
  const busyLimit = options.maxBusyOfflineMs ?? MAX_BUSY_OFFLINE_MS;
  if (!Number.isSafeInteger(busyLimit) || busyLimit < 0)
    throw new RangeError("maxBusyOfflineMs must be a non-negative safe integer");
  // A grace period configured longer than the limit is never cut short by it.
  const maxBusyOfflineMs = Math.max(busyLimit, graceMs);
  const stalledMs = options.stalledMs ?? STALLED_GENERATION_MS;
  const states = new Map<string, IdleState>();
  let disposed = false;
  let pressured = false;
  let pending: Promise<void> | undefined;
  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      /* Reporting cannot break later maintenance. */
    }
  };
  const reset = (state: IdleState) => {
    state.offlineSince = null;
    state.idleSince = null;
    state.probedAt = null;
    state.activity = undefined;
    state.generation++;
  };
  /** Whether the entry changed under an await: reconnected, reassigned, gone or disposed. */
  const stale = ({ record, state, generation }: Entry): boolean => {
    if (disposed || states.get(record.sid) !== state || state.generation !== generation)
      return true;
    const current = options.sessions().find((entry) => entry.sid === record.sid);
    if (current === undefined || !Object.is(current.token, record.token)) {
      states.delete(record.sid);
      return true;
    }
    if (options.isOnline(record.sid)) {
      reset(state);
      return true;
    }
    return false;
  };
  /** Asks the page whether it is generating; undefined when the entry went stale meanwhile. */
  const probe = async (entry: Entry): Promise<boolean | undefined> => {
    const { record, state } = entry;
    const at = now();
    state.probedAt = at;
    const result = await options.isBusy(record.sid);
    if (stale(entry)) return undefined;
    if (result === false) {
      state.activity = undefined;
      return false;
    }
    if (result !== true) {
      if (result.activity !== state.activity) {
        state.activity = result.activity;
        state.activityAt = at;
      } else if (at - state.activityAt >= stalledMs) {
        // Stuck rather than writing: its idle time counts from the page's last change.
        state.idleSince = Math.max(state.offlineSince!, state.activityAt);
        return false;
      }
    }
    // The idle countdown starts again once the reply is done.
    state.idleSince = Math.max(state.idleSince!, at);
    return true;
  };
  const release = async (entry: Entry, reason: ReleaseReason): Promise<boolean> => {
    if (stale(entry)) return false;
    const { record, state, generation } = entry;
    const offlineMs = now() - (state.offlineSince ?? now());
    await options.release(record.sid, record.token);
    try {
      options.onReleased?.(record.sid, reason, offlineMs);
    } catch (error) {
      report(error);
    }
    if (states.get(record.sid) === state && state.generation === generation)
      states.delete(record.sid);
    return true;
  };
  const longestIdleFirst = (a: Entry, b: Entry) => a.state.idleSince! - b.state.idleSince!;

  const run = async () => {
    let sessions: readonly IdleSession[];
    try {
      sessions = options.sessions();
    } catch (error) {
      report(error);
      return;
    }
    const present = new Set(sessions.map((record) => record.sid));
    for (const sid of states.keys()) if (!present.has(sid)) states.delete(sid);
    const offline: Entry[] = [];
    for (const record of sessions) {
      try {
        let state = states.get(record.sid);
        if (state === undefined || !Object.is(state.token, record.token)) {
          state = {
            token: record.token,
            offlineSince: null,
            idleSince: null,
            probedAt: null,
            activity: undefined,
            activityAt: 0,
            generation: 0,
          };
          states.set(record.sid, state);
        }
        if (options.isOnline(record.sid)) {
          reset(state);
          continue;
        }
        const at = now();
        if (state.offlineSince === null || at < state.offlineSince) state.offlineSince = at;
        if (state.idleSince === null || at < state.idleSince) state.idleSince = at;
        state.probedAt ??= at;
        offline.push({ record, state, generation: state.generation });
      } catch (error) {
        report(error);
      }
    }
    const released = new Set<Entry>();

    // Grace: released once idle for the grace period and not generating.
    for (const entry of offline) {
      if (disposed) return;
      const { state } = entry;
      try {
        const at = now();
        if (at - state.offlineSince! >= maxBusyOfflineMs) {
          // A page that never stops looking busy must not hold its workspace forever.
          if (await release(entry, "max-offline")) released.add(entry);
          continue;
        }
        const due = at - state.idleSince! >= graceMs;
        if (!due && at - state.probedAt! < BUSY_PROBE_INTERVAL_MS) continue;
        if ((await probe(entry)) !== false || now() - state.idleSince! < graceMs) continue;
        if (await release(entry, "grace")) released.add(entry);
      } catch (error) {
        // Failed busy checks/releases retain the original grace window for the next sweep.
        report(error);
      }
    }

    // Each user keeps a limited number of offline sessions; the longest idle go first.
    if (options.keepOffline) {
      const byUser = new Map<string, Entry[]>();
      for (const entry of offline) {
        const user = entry.record.user;
        // Sessions that reconnected or went away meanwhile no longer count.
        try {
          if (user === undefined || released.has(entry) || stale(entry)) continue;
        } catch (error) {
          report(error);
          continue;
        }
        byUser.set(user, [...(byUser.get(user) ?? []), entry]);
      }
      for (const [user, entries] of byUser) {
        let excess: number;
        try {
          excess = entries.length - options.keepOffline(user);
        } catch (error) {
          report(error);
          continue;
        }
        const candidates = entries
          .filter((entry) => now() - entry.state.offlineSince! >= OVER_LIMIT_MIN_OFFLINE_MS)
          .sort(longestIdleFirst);
        for (const entry of candidates) {
          if (disposed) return;
          if (excess <= 0) break;
          try {
            if (stale(entry)) {
              excess--;
              continue;
            }
            // Never a page still writing a reply: the next longest idle goes instead.
            const busy = await probe(entry);
            if (busy === true) continue;
            if (busy === false && (await release(entry, "over-limit"))) released.add(entry);
            excess--;
          } catch (error) {
            report(error);
          }
        }
      }
    }

    // Memory pressure: one longest idle offline session per refused start.
    if (pressured) {
      pressured = false;
      const candidates = offline
        .filter(
          (entry) =>
            !released.has(entry) && now() - entry.state.offlineSince! >= PRESSURE_MIN_OFFLINE_MS,
        )
        .sort(longestIdleFirst);
      for (const entry of candidates) {
        if (disposed) return;
        try {
          if (stale(entry) || (await probe(entry)) !== false) continue;
          if (await release(entry, "memory")) break;
        } catch (error) {
          report(error);
        }
      }
    }
  };

  return {
    touch(sid) {
      if (disposed) return;
      const state = states.get(sid);
      if (state !== undefined) reset(state);
    },
    sweep() {
      if (disposed) return Promise.resolve();
      pending ??= run().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    pressure() {
      pressured = true;
    },
    dispose() {
      disposed = true;
      states.clear();
    },
  };
}
