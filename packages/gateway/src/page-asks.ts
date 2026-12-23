/**
 * What pages wait for the person with, a passkey (passkey/relay.ts) or a dialog (page-dialogs.ts):
 * a card in the workbench of whoever drives a session that shows the page. A driver who connects
 * while it is open gets it too, and only the first answer counts.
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

/** The first answer to a card, untrusted, once every card of it is gone. */
type Answered = (sid: string, answer: unknown, mute: boolean) => void;

export type PageAsks = ReturnType<typeof createPageAsks>;

/** A line of a site's text on a card, without what could turn the words around it. */
export const plainText = (text: string) =>
  text.replaceAll("\t", " ").replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "");

export function createPageAsks({ sendDriver, publish }: PageAsksDeps) {
  interface Ask {
    /** By session, the tab it is asked in. */
    tabs: Map<string, string>;
    show(sid: string): boolean;
    end(sid?: string): void;
    answered: Answered;
  }
  const asks = new Map<string, Ask>();
  return {
    open(card: PageAsk, answered: Answered): OpenAsk {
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
    answer(sid: string, id: string, answer: unknown, mute = false): void {
      const ask = asks.get(id);
      if (!ask?.tabs.has(sid)) return;
      ask.end();
      ask.answered(sid, answer, mute);
    },
  };
}
