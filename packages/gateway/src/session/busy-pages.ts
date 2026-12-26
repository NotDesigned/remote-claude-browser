import { evaluateInPage } from "../browser/evaluate";
import type { ClientRuntime } from "./client-runtime";
import type { BusyState } from "./idle-reaper";

/**
 * Whether Claude is writing a reply into a page, which closing the page would cut short: false,
 * or a fingerprint of the page's DOM (element count and text length) that changes while the reply
 * streams in, so a stop button that stays up over a page that no longer changes can be told
 * apart. Only claude.ai counts: any other site may well have a visible "stop" button forever.
 * Claude Code shows the same button, but its work runs on another machine and goes on without
 * the page.
 */
export const PAGE_GENERATING_EXPRESSION = `(() => /(^|\\.)claude\\.ai$/.test(location.hostname) && !/^\\/code(\\/|$)/.test(location.pathname) && [...document.querySelectorAll('button')].some(e => e.getClientRects().length > 0 && /stop|停止/i.test((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('data-testid') || ''))) && document.getElementsByTagName('*').length + ':' + (document.body ? document.body.textContent.length : 0))()`;

type BusyRuntime = Pick<
  ClientRuntime,
  "account" | "browser" | "dialogs" | "metadata" | "recovery" | "sid" | "targets" | "uploads"
>;

/**
 * What a page that does not answer is at. It may be too busy with its reply to say so, but as long
 * as it says nothing it is like one that writes without a change: after a while it counts as stuck.
 */
const NO_ANSWER = "no answer";

/** What closing a page or a session would cut short; the idle reaper and the tab rester ask. */
export function createBusyPages(deps: {
  /** Whether a page at this address is authorizing CPA through the profile. */
  authorizing(profileId: string, address: string): boolean;
}) {
  /**
   * True, or what tells a stuck page apart: how much of a file has come while one is on its way into
   * it, its DOM fingerprint while it writes a reply, or NO_ANSWER.
   */
  const page = async (runtime: BusyRuntime, tab: string): Promise<boolean | string> => {
    const received = runtime.uploads.receiving(tab);
    if (received !== undefined) return `received ${received}`;
    const address = runtime.metadata.get(tab)?.url;
    if (address && deps.authorizing(runtime.account.id, address)) return true;
    const target = runtime.targets.get(tab);
    if (!target || runtime.recovery.isBlocked(tab) || runtime.dialogs.waits(tab)) return false;
    const generating = await evaluateInPage(
      runtime.browser.send,
      target.sessionId,
      PAGE_GENERATING_EXPRESSION,
      "Idle page inspection timed out",
    ).catch(() => NO_ANSWER);
    return generating === true || typeof generating === "string" ? generating : false;
  };
  return {
    page,
    async session(runtime: BusyRuntime): Promise<BusyState> {
      // The files on their way out and the busy pages, each with what tells a stuck one apart.
      const working = runtime.account.downloads
        .list(runtime.sid)
        .flatMap(({ id, recv, state }) => (state === "active" ? [`${id}:${recv}`] : []));
      for (const target of [...runtime.targets.values()]) {
        if (target.type !== "page") continue;
        const busy = await page(runtime, target.targetId);
        if (busy === true) return true;
        if (typeof busy === "string") working.push(busy);
      }
      return working.length > 0 && { activity: working.join("|") };
    },
  };
}
