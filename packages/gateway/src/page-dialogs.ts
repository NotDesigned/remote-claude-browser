/**
 * A page's dialogs (`alert`, `confirm`, `prompt`, and the question before it is left) and who
 * answers them.
 *
 * Chromium stops a page until somebody does: its scripts, its recorder, the input sent to it, and
 * every other page of the same renderer process. So a dialog waits only for a person who can see
 * it: its tab is in front, and somebody drives the session. It goes on waiting while their
 * connection is away, as a phone drops it whenever they look at another app, and until its tab
 * leaves the front, its page goes or the session ends.
 *
 * Any other is answered at once, as Chrome does for a tab in the background: no to a `confirm`,
 * nothing to a `prompt`, and the page is not left. What an `alert` said is shown once somebody looks
 * at its tab, with the page long gone on.
 */
import type { PageAsk } from "@mirror/protocol";
import type { Protocol } from "puppeteer-core";
import type { BrowserHandle } from "./browser/launch";
import { withDeadline } from "./deadline";
import { plainText, type OpenAsk, type PageAsks } from "./page-asks";
import type { TargetRef } from "./types";

/** One that opens this soon after the last was closed is another in a row (as in a loop). */
const IN_A_ROW_MS = 1_000;
/** From this one in a row on, the person can have this page show no more. */
const ENOUGH_IN_A_ROW = 3;
/** After as many in a row that nobody was asked, the script that opens them is taken for a loop. */
const ENDLESS_IN_A_ROW = 100;
/** How long a page the person is leaving gets to come to the end of such a loop. */
const LOOP_END_MS = 5_000;
const MAX_MESSAGE = 2_000;
const MAX_LINES = 30;

type Opening = Protocol.Page.JavascriptDialogOpeningEvent;

interface PageDialogsDeps {
  sid: string;
  browser: Pick<BrowserHandle, "send" | "onSessionEvent" | "onDetached">;
  targets: ReadonlyMap<string, TargetRef>;
  tabs: { readonly activeTabId: string | undefined; settled(): Promise<void> };
  asks: Pick<PageAsks, "open">;
  /** The tab's page waits for the person from here on, and takes no input. */
  onStop(tab: string): void;
  onResume(tab: string): void;
}

interface Page {
  tab: string;
  session: string;
  /** What Chromium waits with. */
  open?: Opening;
  /** The person was asked, and the page waits for them. */
  asked?: OpenAsk;
  /** It stood still for the person: who else waits for it to go on. */
  stopped?: (() => void)[];
  /** What an alert said that the page did not wait for. */
  said?: OpenAsk;
  /** Its dialogs that came one right after the other, and when the last one closed. */
  inARow: number;
  closedAt: number;
  /** The person had enough of this page's dialogs, or is leaving it. */
  muted: boolean;
}

export type PageDialogs = ReturnType<typeof createPageDialogs>;

export function createPageDialogs(deps: PageDialogsDeps) {
  const { browser, tabs } = deps;
  const pages = new Map<string, Page>();
  let over = false;

  const pageOf = (session: string): Page | undefined => {
    const known = pages.get(session);
    if (known) return known;
    for (const { targetId, sessionId, type } of deps.targets.values())
      if (sessionId === session && type === "page") {
        const page = { tab: targetId, session, inARow: 0, closedAt: 0, muted: false };
        pages.set(session, page);
        return page;
      }
    return undefined;
  };
  const onTab = (tab: string) => [...pages.values()].find((page) => page.tab === tab);

  /** Lets the page go on. */
  const answer = (page: Page, value: unknown): void => {
    const { open } = page;
    if (!open) return;
    page.asked?.end();
    delete page.asked;
    const text = open.type === "prompt" && typeof value === "string" ? value : undefined;
    browser
      .send(page.session, "Page.handleJavaScriptDialog", {
        accept: open.type === "prompt" ? text !== undefined : value === true,
        ...(text === undefined ? {} : { promptText: text }),
      })
      // Chromium closes it itself when the page goes.
      .catch(() => undefined);
  };
  /** Nobody is asked: the page goes on, and what an alert said stays to be seen. */
  const pass = (page: Page): void => {
    const { open } = page;
    if (!open) return;
    if (open.type === "alert" && !over && !page.muted && !page.said) {
      page.said = deps.asks.open(cardOf(open), () => delete page.said);
      page.said.show(deps.sid, page.tab);
    }
    answer(page, false);
    // Chromium takes in this command only where the script runs on, so the dialogs go on meanwhile.
    if (page.inARow % ENDLESS_IN_A_ROW === 0)
      browser.send(page.session, "Runtime.terminateExecution").catch(() => undefined);
  };

  browser.onSessionEvent("Page.javascriptDialogOpening", (session, open) => {
    const page = pageOf(session);
    if (!page) return;
    page.open = open;
    page.inARow = Date.now() - page.closedAt < IN_A_ROW_MS ? page.inARow + 1 : 1;
    void ask(page, open);
  });
  async function ask(page: Page, open: Opening): Promise<void> {
    const silent = () => over || (page.muted && open.type !== "beforeunload");
    // A window that a page has just opened is on its way to the front.
    if (!silent() && tabs.activeTabId !== page.tab) await tabs.settled();
    if (page.open !== open) return;
    if (silent() || tabs.activeTabId !== page.tab) return pass(page);
    const card = cardOf(open, page.inARow >= ENOUGH_IN_A_ROW);
    const asked = deps.asks.open({ ...card, stopped: true }, (_sid, value, mute) => {
      page.muted ||= mute;
      answer(page, value);
    });
    if (!asked.show(deps.sid, page.tab)) {
      asked.end();
      return pass(page);
    }
    page.asked = asked;
    page.stopped = [];
    deps.onStop(page.tab);
  }

  const goOn = (page: Page): void => {
    const { stopped } = page;
    page.asked?.end();
    delete page.asked;
    delete page.open;
    delete page.stopped;
    if (!stopped) return;
    deps.onResume(page.tab);
    for (const resume of stopped) resume();
  };
  browser.onSessionEvent("Page.javascriptDialogClosed", (session) => {
    const page = pages.get(session);
    if (!page) return;
    page.closedAt = Date.now();
    goOn(page);
  });
  const forget = (session: string): void => {
    const page = pages.get(session);
    if (!page) return;
    pages.delete(session);
    page.said?.end();
    goOn(page);
  };
  browser.onSessionEvent("Page.frameNavigated", (session, { frame }) => {
    // Another document, which has shown nothing yet.
    if (frame.parentId === undefined) forget(session);
  });
  browser.onDetached(({ sessionId }) => forget(sessionId));

  return {
    /** The tab's page waits for the person's answer, and takes no input. */
    waits: (tab: string): boolean => onTab(tab)?.asked !== undefined,
    /** Resolves once the tab's page does not stand still. */
    async answered(tab: string): Promise<void> {
      const stopped = onTab(tab)?.stopped;
      if (stopped) await new Promise<void>((resolve) => stopped.push(resolve));
    },
    /** The person looks at this tab, or a new one, from now on: no other page waits for them. */
    onFront(tab: string | undefined): void {
      for (const page of pages.values()) if (page.asked && page.tab !== tab) pass(page);
    },
    /**
     * The person is leaving the page: it goes on, but for the question whether to leave it. Chromium
     * cannot bring another page while the script of this one only opens dialogs, so that ends first.
     */
    async leave(tab: string): Promise<void> {
      const page = onTab(tab);
      if (!page?.asked || page.open?.type === "beforeunload") return;
      const { muted } = page;
      page.muted = true;
      answer(page, false);
      const free = browser.send(page.session, "Runtime.evaluate", { expression: "0" });
      await withDeadline(free, LOOP_END_MS, "the page is busy").catch(() => undefined);
      page.muted = muted;
    },
    /** The session is over, and its windows close, which a question before leaving would keep. */
    dispose(): void {
      over = true;
      for (const page of pages.values()) {
        page.said?.end();
        pass(page);
      }
    },
  };
}

/** What its card says, `again` if it is one of several in a row. */
function cardOf({ type, url, message, defaultPrompt }: Opening, again = false): PageAsk {
  const host = hostOf(url);
  if (type === "beforeunload") return { host, kind: type };
  const lines = message.split(/\r\n?|\n/).map(plainText);
  const shown = [...lines.slice(0, MAX_LINES).join("\n").trim()];
  const text = shown.slice(0, MAX_MESSAGE).join("");
  const card = {
    host,
    message: shown.length > MAX_MESSAGE || lines.length > MAX_LINES ? `${text}…` : text,
    ...(again ? { again } : {}),
  };
  if (type !== "prompt") return { ...card, kind: type };
  return { ...card, kind: type, value: plainText(defaultPrompt ?? "").slice(0, MAX_MESSAGE) };
}

/** A frame that a page writes itself has no address of its own. */
function hostOf(url: string): string {
  try {
    return new URL(new URL(url).origin).host;
  } catch {
    return "";
  }
}
