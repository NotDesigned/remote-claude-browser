/**
 * Which sessions have a running browser, and the rules for starting and ending one. Every start
 * begins, and every end runs, inside the account lifecycle lock; a session being ended is marked
 * closing first, so input, page sync and new connections stop reaching it before its windows close.
 *
 * A browser takes seconds to start, and longer to fail when its exit does not answer. The lock is
 * free meanwhile, so that others start theirs and nobody waits to come back to a running one.
 * Whatever ends a session or changes its profile holds the lock, so it has the start give up rather
 * than wait for it (stopRuntime).
 */
import { isDeepStrictEqual } from "node:util";
import { ClientSessionError, type ClientRecord, type createClientSessions } from "./clients";
import type { createLifecycleLock } from "./lifecycle-lock";

/** A session asleep this long is released: its record goes, and its tabs with it. */
export const SESSION_SLEEP_LIMIT_MS = 24 * 60 * 60 * 1000;

/** What the registry needs to know of a running session's browser. */
export interface RegisteredRuntime {
  readonly account: { readonly id: string };
  readonly tabs: {
    /** The tabs as they are, or were when the browser died. */
    list(): readonly {
      url: string;
      title: string;
      active: boolean;
      temp?: boolean;
      panel?: boolean;
    }[];
  };
  stop(): Promise<void>;
}

/** What starting a runtime is given besides the record, whose `windows` it opens again. */
export interface RuntimeStart<R> {
  /** Aborted when nobody wants this start any more; it fails at once if it still waits for Chrome. */
  signal: AbortSignal;
  /** The runtime is reachable from here on (its first pages publish while they open). */
  attach(runtime: R): void;
  /** Starting failed after attach: it is not reachable any more. */
  detach(): void;
}

interface Start<R> {
  started: Promise<R>;
  cancel: AbortController;
  /** Its tabs are open, so what it lists is all of them. */
  open?: boolean;
}

export type ClientSessions = Awaited<ReturnType<typeof createClientSessions>>;

export interface RuntimeRegistryDeps<R extends RegisteredRuntime> {
  lock: ReturnType<typeof createLifecycleLock>;
  sessions: Pick<
    ClientSessions,
    "get" | "all" | "owns" | "profileOf" | "release" | "setSleeping" | "setProfile" | "setWindows"
  >;
  isStopping(): boolean;
  /** Whether a viewer is connected to the session; such a session is never put to sleep. */
  isOnline(sid: string): boolean;
  /** Whether the record's owner may still run it: an enabled user who owns its profile. */
  mayRun(record: ClientRecord): boolean;
  now(): number;
  start(record: ClientRecord, start: RuntimeStart<R>): Promise<R>;
  /** Cut the session's viewers and fetches off before its windows close. */
  disconnect(sid: string, ended: boolean): Promise<void>;
  /** Close the session's windows (its runtime's, when it got that far) and wait until they are. */
  closeWindows(sid: string, runtime: R | undefined): Promise<void>;
  /** The session record is gone for good: forget its connection ordering. */
  forget(sid: string): void;
  /** Which sessions run, or how, changed. */
  onChange(): void;
}

export interface TeardownOptions {
  /** The session is over for good: its viewers get the terminal close code. */
  ended?: boolean;
  /** Also release the session record, which this owner holds. */
  release?: string;
  /** None of its tabs opens by itself when it starts next (SavedWindows.unopened). */
  unopened?: boolean;
  /** Runs after the windows closed (and the record was released), still marked closing. */
  afterStop?: () => Promise<void>;
  /** Reports a failure to close the windows and goes on instead of failing the teardown. */
  onStopError?: (error: unknown) => void;
}

export type SessionRuntimeRegistry<R extends RegisteredRuntime> = ReturnType<
  typeof createSessionRuntimeRegistry<R>
>;

export function createSessionRuntimeRegistry<R extends RegisteredRuntime>(
  deps: RuntimeRegistryDeps<R>,
) {
  const runtimes = new Map<string, R>();
  /** Each session's start, under way or done. */
  const pending = new Map<string, Start<R>>();
  const closing = new Set<string>();
  /** Stopped, but with windows that would not close. */
  const stuck = new Set<string>();

  /**
   * Notes a session's tabs on its record, to open them again when it starts next: before its browser
   * goes, whyever it does, and now and then, as nothing can be saved once the gateway was killed.
   */
  async function saveWindows(sid: string, unopened = false): Promise<void> {
    const record = deps.sessions.get(sid);
    if (!record || stuck.has(sid) || !pending.get(sid)?.open) return;
    const all = runtimes.get(sid)!.tabs.list();
    // There is always one, unless its browser is going.
    if (all.length === 0) return;
    // A temporary tab is not opened again: its context, and the login it held, are gone, and its
    // address (an email sign-in link, say) must not land in the profile's own context. Nor is a
    // side panel, which works only beside its page.
    const tabs = all.filter((tab) => tab.url && !tab.temp && !tab.panel);
    const windows = tabs.length > 0 && {
      urls: tabs.map((tab) => tab.url),
      titles: tabs.map((tab) => tab.title),
      active: tabs.findIndex((tab) => tab.active),
      ...(unopened ? { unopened } : {}),
    };
    if (!isDeepStrictEqual(record.windows ?? false, windows))
      await deps.sessions.setWindows(record, windows || undefined);
  }

  /**
   * Closes a session's windows. Only teardown calls it, with the session marked closing and its
   * start given up: that ends by itself while it waits for Chrome, and with its windows after that.
   */
  async function stopRuntime(sid: string, ended: boolean): Promise<void> {
    await deps.disconnect(sid, ended);
    const started = pending.get(sid)?.started.catch(() => undefined);
    await deps.closeWindows(sid, runtimes.get(sid) ?? (await started));
    await started;
  }

  /**
   * The one way a session's browser goes away: mark it closing (so nothing new reaches it), close
   * its windows, do what the caller needs while it is still closing, then forget its runtime and
   * tell every other session the new totals. Unless the record is released, its tabs wait on it.
   *
   * Its viewers are cut off and its windows closed even when the tabs cannot be saved (that failure
   * is rethrown afterwards). When closing the windows fails and the caller does not take
   * the failure (`onStopError`), the runtime stays registered as stuck: its parts are stopped but
   * its windows may still be open, so the next start closes them before it opens a second set on
   * the same scope, and the idle reaper or shutdown tries to close it again.
   */
  async function teardown(sid: string, options: TeardownOptions = {}): Promise<void> {
    closing.add(sid);
    pending.get(sid)?.cancel.abort(new ClientSessionError(409, "CLIENT_CLOSING", "会话正在结束"));
    let stopped = false;
    try {
      let unsaved: { error: unknown } | undefined;
      try {
        if (options.release === undefined) await saveWindows(sid, options.unopened);
      } catch (error) {
        unsaved = { error };
      }
      try {
        await stopRuntime(sid, options.ended === true);
      } catch (error) {
        if (!options.onStopError) throw error;
        options.onStopError(error);
      }
      stopped = true;
      if (unsaved) throw unsaved.error;
      if (options.release !== undefined) {
        await deps.sessions.release(options.release, sid);
        deps.forget(sid);
      }
      await options.afterStop?.();
    } finally {
      if (stopped) {
        runtimes.delete(sid);
        pending.delete(sid);
        stuck.delete(sid);
      } else stuck.add(sid);
      closing.delete(sid);
      deps.onChange();
    }
  }

  async function releaseLocked(owner: string, sid: string): Promise<void> {
    if (!deps.sessions.owns(owner, sid))
      throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个会话已结束");
    if (closing.has(sid)) throw new ClientSessionError(409, "CLIENT_CLOSING", "会话正在结束");
    await teardown(sid, { ended: true, release: owner });
  }

  /** Releases a session asleep for too long. Whether it did. */
  async function expireSleepingLocked(record: ClientRecord): Promise<boolean> {
    if (
      record.sleepingSince === undefined ||
      deps.now() - record.sleepingSince < SESSION_SLEEP_LIMIT_MS
    )
      return false;
    await releaseLocked(record.owner, record.sid);
    return true;
  }

  /**
   * Starts the sleep clock of sessions without a browser (one is also without after its start
   * failed or its Chrome died), and releases those asleep for too long. Saves the others' tabs.
   */
  async function settleSleepingLocked(onError: (error: unknown) => void): Promise<void> {
    for (const record of deps.sessions.all()) {
      try {
        if (pending.has(record.sid)) await saveWindows(record.sid);
        else if (record.sleepingSince === undefined) await deps.sessions.setSleeping(record, true);
        else await expireSleepingLocked(record);
      } catch (error) {
        onError(error);
      }
    }
  }

  /** Begins a session's start, or finds the one under way: wait for `started` outside the lock. */
  async function beginLocked(sid: string): Promise<{ started: Promise<R> }> {
    if (deps.isStopping()) throw new ClientSessionError(503, "SERVICE_STOPPING", "服务正在重启");
    if (closing.has(sid))
      throw new ClientSessionError(503, "CLIENT_CLOSING", "会话正在结束，请稍后重试");
    const record = deps.sessions.get(sid);
    if (!record || !deps.mayRun(record) || (await expireSleepingLocked(record)))
      throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个会话不属于当前用户");
    if (stuck.has(sid)) await teardown(sid);
    let start = pending.get(sid);
    if (!start) {
      const cancel = new AbortController();
      const started = deps.start(record, {
        signal: cancel.signal,
        attach: (runtime) => runtimes.set(sid, runtime),
        detach: () => runtimes.delete(sid),
      });
      const current: Start<R> = (start = { started, cancel });
      pending.set(sid, current);
      void started.then(
        () => (current.open = true),
        () => pending.get(sid) === current && pending.delete(sid),
      );
    }
    return { started: outcome(record, start) };
  }

  /**
   * The session's browser, once it runs. A start given up because the session changed is followed by
   * the next one; it failed only if the session is over.
   */
  const outcome = (record: ClientRecord, { started, cancel }: Start<R>): Promise<R> =>
    started.catch(async (error: unknown) => {
      if (!cancel.signal.aborted) throw error;
      const next = await deps.lock.run(() => {
        if (deps.sessions.get(record.sid) !== record) throw cancel.signal.reason;
        return beginLocked(record.sid);
      });
      return next.started;
    });

  async function ensure(sid: string): Promise<R> {
    const record = deps.sessions.get(sid);
    const running = isLive(sid) && record && deps.mayRun(record) ? pending.get(sid) : undefined;
    if (running && !deps.isStopping()) return outcome(record!, running);
    return (await deps.lock.run(() => beginLocked(sid))).started;
  }

  const isLive = (sid: string) => runtimes.has(sid) && !closing.has(sid) && !stuck.has(sid);
  return {
    get: (sid: string) => runtimes.get(sid),
    has: (sid: string) => runtimes.has(sid),
    isClosing: (sid: string) => closing.has(sid),
    /** Running and not being ended. */
    isLive,
    /** Started or starting: the idle reaper watches these. */
    isStarted: (sid: string) => pending.has(sid),
    get size() {
      return runtimes.size;
    },
    sids: () => runtimes.keys(),
    values: () => runtimes.values(),
    /** The profile's live browsers, by session. */
    liveForProfile(profileId: string): [string, R][] {
      return [...runtimes].filter(
        ([sid, runtime]) => runtime.account.id === profileId && isLive(sid),
      );
    },
    /** Whether any session is using the profile's browser, or about to. */
    profileInUse(profileId: string): boolean {
      return (
        [...runtimes.values()].some((runtime) => runtime.account.id === profileId) ||
        [...pending.keys()].some((sid) => deps.sessions.profileOf(sid) === profileId)
      );
    },
    ensure,
    beginLocked,
    teardown,
    releaseLocked,
    /**
     * Ends every session whose owner (`<user>/<device>`) is on the device, whoever the user. One that
     * cannot be ended is reported and the rest go on.
     */
    releaseDevice: (device: string, onError: (error: unknown) => void) =>
      deps.lock.run(async () => {
        for (const { owner, sid } of deps.sessions.all())
          if (owner.endsWith(`/${device}`)) await releaseLocked(owner, sid).catch(onError);
      }),
    expireSleepingLocked,
    settleSleepingLocked,
    /** Moves a session to another profile. Its windows close; its viewers reconnect to new ones. */
    async switchProfileLocked(owner: string, sid: string, profileId: string): Promise<void> {
      if (closing.has(sid)) throw new ClientSessionError(409, "CLIENT_CLOSING", "会话正在结束");
      if (deps.sessions.profileOf(sid) === profileId) return;
      await teardown(sid, { afterStop: () => deps.sessions.setProfile(owner, sid, profileId) });
    },
    /** The idle reaper's release of an offline session, until its viewer comes back. */
    sleep: (sid: string, token: unknown) =>
      deps.lock.run(async () => {
        const current = deps.sessions.get(sid);
        if (!current || current !== token || deps.isOnline(sid)) return;
        await teardown(sid, { afterStop: () => deps.sessions.setSleeping(current, true) });
      }),
    /**
     * Shutdown: gives up the starts and closes the browsers, which is what closes their windows; to
     * wait for each window first could take longer than the service is given.
     */
    async stopAll(
      closeBrowsers: () => Promise<void>,
      report: (error: unknown) => void,
    ): Promise<void> {
      // First of all: whatever cuts the rest short, the next gateway opens the same tabs.
      for (const sid of runtimes.keys()) await saveWindows(sid).catch(report);
      const starts = [...pending.values()];
      for (const { cancel } of starts)
        cancel.abort(new ClientSessionError(503, "SERVICE_STOPPING", "服务正在重启"));
      // A window that its browser takes along may say so; it is gone either way.
      const ended = Promise.allSettled([
        ...[...runtimes.values()].map((runtime) => runtime.stop()),
        ...starts.map(({ started }) => started),
      ]);
      await closeBrowsers();
      await ended;
      runtimes.clear();
      pending.clear();
      stuck.clear();
    },
  };
}
