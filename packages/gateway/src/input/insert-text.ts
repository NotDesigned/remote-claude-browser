/**
 * Inserts text in a page (`Input.insertText`) around a fault of Chromium, measured in version 149.
 *
 * A text that reaches a page in the last milliseconds before its document is replaced is never
 * answered, and nor is any other input of the page that comes: no key, press or text, on no CDP
 * session, whatever its focus, size or visibility. Only loading it once more ends that. Text at a
 * frame of another site that is replaced or removed is not answered either, though the next input
 * is. Keys and the mouse do no such harm.
 *
 * So a text waits while its page is on the way out, as long as that usually takes. The end of a
 * frame ends the wait for an answer. And a page that came to a text all the same is loaded again,
 * unless a form brought it, which would be sent twice.
 */
import type { BrowserHandle } from "../browser/launch";
import { pageOf } from "../browser/target-page";
import type { CdpSend, TargetRef } from "../types";

/** A page that is slower to arrive takes a text in the meantime, as it would in any browser. */
const LEAVING_MS = 2_000;

export interface InsertText {
  /** Resolves when a text can be sent to the page. */
  ready(session: string): Promise<void>;
  /** Sends a command; a text's answer is waited for only while one can come. */
  send: CdpSend;
}

interface Signal {
  given: Promise<void>;
  give(): void;
}
function signal(): Signal {
  let give!: () => void;
  const given = new Promise<void>((resolve) => (give = resolve));
  return { given, give };
}

export function createInsertText({
  browser,
  targets,
}: {
  browser: Pick<BrowserHandle, "send" | "onSessionEvent" | "onDetached">;
  targets: ReadonlyMap<string, TargetRef>;
}): InsertText {
  /** By page session: another document is on its way, until it is there or came to nothing. */
  const leaving = new Map<string, Signal>();
  /** By page session: a text that has no answer. */
  const unanswered = new Map<string, Signal>();
  const targetOf = (session: string) =>
    [...targets.values()].find(({ sessionId }) => sessionId === session);
  const arrived = (session: string): void => {
    leaving.get(session)?.give();
    leaving.delete(session);
  };
  const frameGone = (frame: TargetRef | undefined): void => {
    const session = pageOf(frame, targets)?.sessionId;
    if (session === undefined) return;
    unanswered.get(session)?.give();
    unanswered.delete(session);
  };

  browser.onSessionEvent("Page.frameStartedNavigating", (session, { frameId, navigationType }) => {
    // A page's main frame has its target's id.
    if (/sameDocument/i.test(navigationType) || targetOf(session)?.targetId !== frameId) return;
    if (!leaving.has(session)) leaving.set(session, signal());
  });
  browser.onSessionEvent("Page.frameStoppedLoading", (session, { frameId }) => {
    if (targetOf(session)?.targetId === frameId) arrived(session);
  });
  browser.onSessionEvent("Page.frameNavigated", (session, { frame }) => {
    if (frame.parentId !== undefined) return frameGone(targetOf(session));
    arrived(session);
    const text = unanswered.get(session);
    if (text) void revive(session, text).catch(() => undefined);
  });
  browser.onDetached((target) => {
    arrived(target.sessionId);
    if (target.type === "iframe") frameGone(target);
  });

  async function revive(session: string, text: Signal): Promise<void> {
    // The page answers this once its scripts run, and has answered a text that did no harm by then.
    await browser.send(session, "Runtime.evaluate", { expression: "0" });
    if (unanswered.get(session) !== text) return;
    unanswered.delete(session);
    text.give();
    const { currentIndex, entries } = (await browser.send(
      session,
      "Page.getNavigationHistory",
    )) as { currentIndex: number; entries: { transitionType: string }[] };
    if (entries[currentIndex]?.transitionType !== "form_submit")
      await browser.send(session, "Page.reload");
  }

  return {
    async ready(session) {
      const other = leaving.get(session);
      if (!other) return;
      let timer: NodeJS.Timeout | undefined;
      const longEnough = new Promise((resolve) => (timer = setTimeout(resolve, LEAVING_MS)));
      await Promise.race([other.given, longEnough]);
      clearTimeout(timer);
    },
    async send(session, method, params) {
      const answer = browser.send(session, method, params);
      if (method !== "Input.insertText") return answer;
      const gone = signal();
      unanswered.set(session, gone);
      const answered = () => {
        if (unanswered.get(session) === gone) unanswered.delete(session);
      };
      answer.then(answered, answered);
      return Promise.race([answer, gone.given]);
    },
  };
}
