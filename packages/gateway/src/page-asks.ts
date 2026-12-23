/**
 * What pages wait for the person with, such as a passkey (passkey/relay.ts): a card in the
 * workbench of whoever drives a session that shows the page. A driver who connects while it is open
 * gets it too, and only the first answer counts.
 */
import type { Down, PageAsk } from "@mirror/protocol";
import { randomUUID } from "node:crypto";

export interface PageAsksDeps {
  /** Sends to the viewer that drives the session; false when there is none. */
  sendDriver(sid: string, message: Down): boolean;
  publish(sid: string, message: Down): void;
}

/** One card. */
export interface OpenAsk {
  /** Puts it before whoever drives the session, as asked in `tab`; false when nobody does. */
  show(sid: string, tab: string): boolean;
  /** Takes it back from a session, or from all: nobody answers it there any more. */
  end(sid?: string): void;
}

export type PageAsks = ReturnType<typeof createPageAsks>;

export function createPageAsks({ sendDriver, publish }: PageAsksDeps) {
  interface Ask {
    /** By session, the tab it is asked in. */
    tabs: Map<string, string>;
    show(sid: string): boolean;
    end(sid?: string): void;
    answered(sid: string, answer: unknown): void;
  }
  const asks = new Map<string, Ask>();
  return {
    /** `answered` hears of the first answer, untrusted, once every card of it is gone. */
    open(card: PageAsk, answered: (sid: string, answer: unknown) => void): OpenAsk {
      const id = randomUUID();
      const tabs = new Map<string, string>();
      const show = (sid: string) =>
        sendDriver(sid, { t: "page-ask", tab: tabs.get(sid)!, id, ...card });
      const end = (from?: string): void => {
        for (const sid of from === undefined ? [...tabs.keys()] : [from])
          if (tabs.delete(sid)) publish(sid, { t: "page-ask-end", id });
        if (tabs.size === 0) asks.delete(id);
      };
      return {
        show(sid, tab) {
          tabs.set(sid, tab);
          asks.set(id, { tabs, show, end, answered });
          return show(sid);
        },
        end,
      };
    },
    /** The session has a new driver, who gets the cards that are still open. */
    resend(sid: string): void {
      for (const ask of asks.values()) if (ask.tabs.has(sid)) ask.show(sid);
    },
    /** The answer of the session's driver, untrusted. */
    answer(sid: string, id: string, answer: unknown): void {
      const ask = asks.get(id);
      if (!ask?.tabs.has(sid)) return;
      ask.end();
      ask.answered(sid, answer);
    },
  };
}
