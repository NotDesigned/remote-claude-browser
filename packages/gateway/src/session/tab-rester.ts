import type { TabLifecycle } from "./tabs";

/** What a sweep needs of one running session. */
export interface RestingSession {
  tabs: Pick<TabLifecycle, "restCandidates" | "keepAwake" | "rest">;
  /**
   * Whether closing this tab's page would cut something short: true, or what the page is at, which
   * tells one that is stuck. A throw counts as busy.
   */
  isBusy(tab: string): Promise<boolean | string>;
}

export interface TabResterOptions {
  /** How long a tab stays out of sight before it sleeps; 0 turns this off. */
  afterMs: number;
  sids(): Iterable<string>;
  /** The session while it is running, looked up again after each wait. */
  session(sid: string): RestingSession | undefined;
  isStopping(): boolean;
  onRested(sid: string): void;
  onError(error: unknown): void;
}

/** Puts background tabs nobody has looked at for a while to sleep (tabs.ts keeps their place). */
export function createTabRester(options: TabResterOptions) {
  return {
    /** One pass over every session. */
    async sweep(): Promise<void> {
      if (options.afterMs === 0 || options.isStopping()) return;
      for (const sid of [...options.sids()]) {
        const session = options.session(sid);
        if (!session) continue;
        for (const tab of session.tabs.restCandidates(options.afterMs)) {
          // The session may have ended while a page answered.
          const current = () => !options.isStopping() && options.session(sid) !== undefined;
          if (!current()) break;
          try {
            const doing = await session.isBusy(tab).catch(() => true as const);
            if (doing !== false && session.tabs.keepAwake(tab, doing)) continue;
            if (current() && (await session.tabs.rest(tab))) options.onRested(sid);
          } catch (error) {
            options.onError(error);
          }
        }
      }
    },
  };
}
