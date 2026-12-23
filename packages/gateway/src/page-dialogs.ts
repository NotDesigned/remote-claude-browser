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
 *
 * Three faults of Chromium, measured in version 149, decide the rest:
 * - It takes no answer once the next page has arrived, and that one waits for the script that asks:
 *   nothing moves again. So nobody is asked while another page is on its way, and one that came to
 *   an open dialog all the same is let in (`letIn`).
 * - A frame of another site has a process of its own, and can open a dialog over an open one.
 *   Chromium then closes the first, and takes no answer to the second (`stayHere`).
 * - If such a frame is removed while its dialog is open, by its page or with its tab, the whole
 *   browser crashes, with every tab of the profile, as soon as that dialog closes, and until then
 *   its tab takes no input. So a tab has none open when it closes, and one waits only for a person
 *   who has just used the page: what a frame asks by itself may stand there for hours.
 */
import type { PageAsk } from "@mirror/protocol";
import type { Protocol } from "puppeteer-core";
import type { BrowserHandle } from "./browser/launch";
import { leavesPage } from "./browser/target-page";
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
/** What a page does this soon after a press or a key may come of it, as in Chromium itself. */
const USED_MS = 5_000;
/** One that took no answer, as its page is going, has closed with it after this long. */
const CLOSING_MS = 500;
const MAX_MESSAGE = 2_000;
const MAX_LINES = 30;

type Opening = Protocol.Page.JavascriptDialogOpeningEvent;

interface PageDialogsDeps {
  sid: string;
  browser: Pick<BrowserHandle, "send" | "onSessionEvent" | "onDetached">;
  targets: ReadonlyMap<string, TargetRef>;
  tabs: { readonly activeTabId: string | undefined; settled(): Promise<void> };
  asks: Pick<PageAsks, "open">;
  /** The address of the tab's page. */
  addressOf(tab: string): string | undefined;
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
  /** What an alert said that the page did not wait for; `leaving`, as another page was coming. */
  said?: { card: OpenAsk; leaving: boolean };
  /** Its dialogs that came one right after the other, and when the last one closed. */
  inARow: number;
  closedAt: number;
  /** The person had enough of this page's dialogs. */
  muted: boolean;
  /** When the person last used it. */
  usedAt: number;
  /**
   * Another page is on its way, from `url` once that is known, as the person `wanted` by the
   * toolbar; `again`: this one has since asked for yet another.
   */
  leaving?: { url?: string; wanted?: true; again?: true } | undefined;
  /** The next page is let in, and asked for a second time by that. */
  lettingIn?: true;
}

/** A document that has just come. */
const NEW = { inARow: 0, closedAt: 0, muted: false, usedAt: 0 };

export type PageDialogs = ReturnType<typeof createPageDialogs>;

export function createPageDialogs(deps: PageDialogsDeps) {
  const { browser, tabs } = deps;
  const pages = new Map<string, Page>();
  /** The tab that is being left for another one. */
  let left: string | undefined;
  let over = false;

  const pageOf = (session: string): Page | undefined => {
    const known = pages.get(session);
    if (known) return known;
    for (const { targetId, sessionId, type } of deps.targets.values())
      if (sessionId === session && type === "page") {
        const page = { tab: targetId, session, ...NEW };
        pages.set(session, page);
        return page;
      }
    return undefined;
  };
  const onTab = (tab: string) => {
    const session = deps.targets.get(tab)?.sessionId;
    return session === undefined ? undefined : pageOf(session);
  };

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
      .catch(() => letIn(page, open))
      .catch(() => undefined);
  };
  /**
   * The answer was not taken, as the next page has arrived. Chromium closes the dialog when it is
   * told to go anywhere else, and then lets that page in, however it was asked for.
   */
  async function letIn(page: Page, open: Opening): Promise<void> {
    // Where it need not wait for the script that asks, it is in by now.
    await new Promise((resolve) => setTimeout(resolve, CLOSING_MS));
    const url = page.leaving?.url;
    if (page.open !== open || url === undefined) return;
    page.lettingIn = true;
    await browser.send(page.session, "Page.navigate", { url });
  }
  /**
   * Goes to a place in the page that is there: its address may get a `#`. That closes any dialog,
   * whatever the page has under way, and nothing else is on its way after it.
   */
  async function stayHere({ session }: Page): Promise<void> {
    const { currentIndex, entries } = (await browser.send(
      session,
      "Page.getNavigationHistory",
    )) as Protocol.Page.GetNavigationHistoryResponse;
    const { url } = entries[currentIndex]!;
    await browser.send(session, "Page.navigate", { url: url.includes("#") ? url : `${url}#` });
  }
  /** Nobody is asked, but what an alert says stays to be seen. */
  const note = (page: Page, open: Opening): void => {
    if (open.type !== "alert" || over || page.muted || page.said || page.leaving?.wanted) return;
    const card = deps.asks.open(cardOf(page, open), () => delete page.said);
    page.said = { card, leaving: page.leaving !== undefined };
    card.show(deps.sid, page.tab);
  };
  /** Nobody is asked: the page goes on. */
  const pass = (page: Page): void => {
    const { open } = page;
    if (!open) return;
    note(page, open);
    answer(page, false);
    // Chromium takes in this command only where the script runs on, so the dialogs go on meanwhile.
    if (page.inARow % ENDLESS_IN_A_ROW === 0)
      browser
        .send(
          deps.targets.get(open.frameId)?.sessionId ?? page.session,
          "Runtime.terminateExecution",
        )
        .catch(() => undefined);
  };

  browser.onSessionEvent("Page.javascriptDialogOpening", (session, open) => {
    const page = pageOf(session);
    if (!page) return;
    const second = page.open !== undefined;
    if (second) goOn(page);
    page.inARow = justAsked(page) ? page.inARow + 1 : 1;
    page.open = open;
    if (!second) return void ask(page, open);
    note(page, open);
    stayHere(page).catch(() => undefined);
  });
  const justAsked = ({ closedAt }: Page) => Date.now() - closedAt < IN_A_ROW_MS;
  /** Whether nobody is asked, wherever the tab is. */
  const silent = (page: Page, open: Opening): boolean => {
    if (over || open.type === "beforeunload") return over;
    if (page.muted || page.leaving) return true;
    const foreign = open.frameId !== page.tab && hostOf(open.url) !== hostOfPage(page);
    return foreign && Date.now() - page.usedAt > USED_MS;
  };
  async function ask(page: Page, open: Opening): Promise<void> {
    // It is going already, and nobody is asked twice.
    if (open.type === "beforeunload" && page.leaving?.again && !over) return answer(page, true);
    // A window that a page has just opened is on its way to the front.
    if (!silent(page, open) && tabs.activeTabId !== page.tab) await tabs.settled();
    if (page.open !== open) return;
    if (silent(page, open) || tabs.activeTabId !== page.tab || left === page.tab) return pass(page);
    const card = cardOf(page, open, page.inARow >= ENOUGH_IN_A_ROW);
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

  browser.onSessionEvent("Page.frameRequestedNavigation", (session) => {
    const leaving = pages.get(session)?.leaving;
    if (leaving) leaving.again = true;
  });
  browser.onSessionEvent("Page.frameStartedNavigating", (session, event) => {
    const page = pageOf(session);
    if (!page || !leavesPage(deps.targets.get(page.tab), event)) return;
    page.leaving = { url: event.url, ...(page.leaving?.wanted ? { wanted: true } : {}) };
    // Also whether to leave it for an earlier address: this one brings a question of its own.
    if (page.asked) pass(page);
  });
  browser.onSessionEvent("Page.frameStoppedLoading", (session, { frameId }) => {
    const page = pages.get(session);
    // Nothing came, as with a download, or the page is there.
    if (page?.tab === frameId) delete page.leaving;
  });
  browser.onSessionEvent("Page.frameNavigated", (session, { frame }) => {
    const page = pages.get(session);
    if (!page || frame.parentId !== undefined) return;
    goOn(page);
    Object.assign(page, NEW);
    delete page.leaving;
    // What the last page said is over with it, unless it said so on its way out.
    if (page.said?.leaving) page.said.leaving = false;
    else endSaid(page);
    if (page.lettingIn) stayHere(page).catch(() => undefined);
    delete page.lettingIn;
  });
  browser.onDetached(({ sessionId }) => {
    const page = pages.get(sessionId);
    if (!page) return;
    pages.delete(sessionId);
    endSaid(page);
    goOn(page);
  });
  const endSaid = (page: Page): void => {
    page.said?.card.end();
    delete page.said;
  };

  return {
    /** The tab's page waits for the person's answer, and takes no input. */
    waits: (tab: string): boolean => onTab(tab)?.asked !== undefined,
    /** Resolves once the tab's page does not stand still. */
    async answered(tab: string): Promise<void> {
      const stopped = onTab(tab)?.stopped;
      if (stopped) await new Promise<void>((resolve) => stopped.push(resolve));
    },
    /** The person pressed, typed or scrolled in the tab. */
    used(tab: string): void {
      const page = onTab(tab);
      if (page) page.usedAt = Date.now();
    },
    /** The person looks at this tab, or a new one, from now on: no other page waits for them. */
    onFront(tab: string | undefined): void {
      left = tabs.activeTabId === tab ? undefined : tabs.activeTabId;
      for (const page of pages.values()) if (page.asked && page.tab !== tab) pass(page);
    },
    /**
     * The person leaves the page by the toolbar, with `go`, and is asked nothing more but whether to
     * leave it.
     */
    async leave(tab: string, go: () => Promise<void>): Promise<void> {
      const page = onTab(tab);
      if (!page) return go();
      const before = page.leaving;
      const leaving = (page.leaving = { wanted: true });
      // What it asks ends first. Chromium cannot bring another page while the script of this one
      // only opens dialogs, and takes a no to an earlier address for the new one if it comes later.
      if (page.open?.type === "beforeunload" || (!before && (page.open || justAsked(page)))) {
        answer(page, false);
        const free = browser.send(page.session, "Runtime.evaluate", { expression: "0" });
        await withDeadline(free, LOOP_END_MS, "the page is busy").catch(() => undefined);
      }
      try {
        await go();
      } finally {
        // No other page came of it.
        if (page.leaving === leaving) page.leaving = before;
      }
    },
    /** The person closes the tab: with a dialog open it could take the browser with it. */
    onClose(tab: string): void {
      const page = onTab(tab);
      if (!page) return;
      page.leaving = { wanted: true };
      answer(page, false);
    },
    /** The session is over, and its windows close, which a question before leaving would keep. */
    dispose(): void {
      over = true;
      for (const page of pages.values()) {
        endSaid(page);
        pass(page);
      }
    },
  };

  function hostOfPage({ tab }: Page): string {
    return hostOf(deps.addressOf(tab) ?? "");
  }
  /** What its card says, `again` if it is one of several in a row. */
  function cardOf(page: Page, open: Opening, again = false): PageAsk {
    const { type, url, frameId, message, defaultPrompt } = open;
    const host = hostOf(url);
    if (type === "beforeunload") return { host, kind: type };
    const lines = message.split(/\r\n?|\n/).map(plainText);
    const shown = [...lines.slice(0, MAX_LINES).join("\n").trim()];
    const text = shown.slice(0, MAX_MESSAGE).join("");
    const card = {
      // A frame that a page writes itself has no address, and must not pass for the page.
      ...(host || frameId === page.tab
        ? { host }
        : { host: hostOfPage(page), embedded: true as const }),
      message: shown.length > MAX_MESSAGE || lines.length > MAX_LINES ? `${text}…` : text,
      ...(again ? { again } : {}),
    };
    if (type !== "prompt") return { ...card, kind: type };
    return { ...card, kind: type, value: plainText(defaultPrompt ?? "").slice(0, MAX_MESSAGE) };
  }
}

/** Empty where there is none. */
function hostOf(url: string): string {
  try {
    return new URL(new URL(url).origin).host;
  } catch {
    return "";
  }
}
