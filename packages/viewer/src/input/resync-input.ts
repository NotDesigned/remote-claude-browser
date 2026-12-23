/**
 * Recovery from 「输入未同步」.
 *
 * The gateway reports a tab as failed when the remote page did not take the value of a control (a
 * select, a number, a date). While it is, Enter there is dropped, and nothing but another successful
 * value clears it. Sending the value again is usually all recovery needs: first on its own, a couple
 * of times with backoff, and then whenever the UI asks (「重新同步」).
 */
import type { TabId, Up } from "@mirror/protocol";

type ValueMessage = Extract<Up, { t: "value" }>;

export interface InputResyncOptions {
  /** The value the tab's page was last sent, or null when there is none to send again. */
  valueFor(tab: TabId): ValueMessage | null;
  send(message: ValueMessage): void;
  /** Waits before each automatic try. Two tries: a page still busy gets a second, later one. */
  retryDelaysMs?: readonly number[];
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export interface InputResync {
  /** Feed every `input-status`. A failure starts the automatic tries; success stops them. */
  status(tab: TabId, failed: boolean): void;
  /** Send the value again now. False when there was nothing to send. */
  resync(tab: TabId): boolean;
  dispose(): void;
}

const DEFAULT_RETRY_DELAYS_MS = [400, 1_500];

export function createInputResync(options: InputResyncOptions): InputResync {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  /** Tabs in a failure episode, with the pending automatic try. */
  const episodes = new Map<TabId, { tries: number; timer: ReturnType<typeof setTimeout> | null }>();

  const resync = (tab: TabId): boolean => {
    const message = options.valueFor(tab);
    if (message === null) return false;
    options.send(message);
    return true;
  };

  const arm = (tab: TabId) => {
    const episode = episodes.get(tab);
    if (episode === undefined || episode.timer !== null || episode.tries >= delays.length) return;
    episode.timer = schedule(() => {
      episode.timer = null;
      episode.tries++;
      if (episodes.get(tab) !== episode) return;
      resync(tab);
      // The gateway repeats no unchanged failure, so the next try is armed from here.
      arm(tab);
    }, delays[episode.tries]!);
  };

  return {
    status(tab, failed) {
      const episode = episodes.get(tab);
      if (!failed) {
        if (episode?.timer != null) cancel(episode.timer);
        episodes.delete(tab);
        return;
      }
      if (episode === undefined) episodes.set(tab, { tries: 0, timer: null });
      arm(tab);
    },
    resync,
    dispose() {
      for (const episode of episodes.values()) if (episode.timer !== null) cancel(episode.timer);
      episodes.clear();
    },
  };
}
