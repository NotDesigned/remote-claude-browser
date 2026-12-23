/**
 * Decides who answers a site's passkey request: the person who drives a session whose tab in front
 * shows the asking origin, with a passkey the gateway keeps for the profile. Chrome names only the
 * origin, never the tab, so with several such sessions on one browser each is asked and the first
 * answer counts. With none, the site hears no at once.
 *
 * Chrome keeps a request until it is completed, even after its page left; whatever ends an ask here
 * other than the page's own withdrawal completes it, in the words Chrome itself uses.
 */
import type { PageAsk } from "@mirror/protocol";
import type { BrowserHandle } from "../browser/launch";
import type { OpenAsk, PageAsks } from "../page-asks";
import type { CdpSend, TargetRef } from "../types";
import { createPasskey, readRequest, signIn, type PasskeyRequest } from "./authenticator";
import {
  REFUSALS,
  type PasskeyChannel,
  type PasskeyListener,
  type PasskeyResult,
  type SiteAsks,
} from "./channel";
import type { PasskeyStore } from "./store";

/** A session's windows, as far as asking needs them. */
interface Workspace {
  sid: string;
  tabs: { readonly activeTabId: string | undefined };
  targets: ReadonlyMap<string, TargetRef>;
  browser: { send: CdpSend; isTemporary(tab: string): boolean };
}

export interface PasskeyRelayDeps {
  store: PasskeyStore;
  /** The running workspaces on a profile's browser. */
  workspacesOn(profile: string): Iterable<Workspace>;
  asks: Pick<PageAsks, "open">;
  report(message: string, error: unknown): void;
}

/** A frame that shows the asking origin; it goes when it, or its target's whole page, navigates. */
interface AskingFrame {
  target: string;
  frame: string;
}

/** The tab in front of a session where a site may be asking from. */
interface Place {
  tab: string;
  /** The page's own origin, once the page has said it. */
  topOrigin?: string;
  frames: AskingFrame[];
}

interface Ask {
  profile: string;
  /** Chrome's number for it. */
  number: number;
  request: PasskeyRequest;
  card: OpenAsk;
  /** By session. */
  places: Map<string, Place>;
  timer: NodeJS.Timeout;
  complete(result: PasskeyResult): Promise<string | null>;
}

export type PasskeyRelay = ReturnType<typeof createPasskeyRelay>;

export function createPasskeyRelay(deps: PasskeyRelayDeps) {
  const { store } = deps;
  const asks = new Set<Ask>();
  const asksOf = (profile: string) => [...asks].filter((ask) => ask.profile === profile);

  /** From here on nobody can answer it; its cards go away. */
  const end = (ask: Ask): void => {
    asks.delete(ask);
    clearTimeout(ask.timer);
    ask.card.end();
  };
  const refuse = async (
    ask: Pick<Ask, "complete">,
    name: keyof typeof REFUSALS = "NotAllowedError",
  ): Promise<void> => {
    await ask.complete({ error: REFUSALS[name] });
  };
  const giveUp = (ask: Ask): void => {
    end(ask);
    void refuse(ask);
  };
  const give = async (ask: Ask, responseJson: string): Promise<void> => {
    const refusal = await ask.complete({ responseJson });
    if (refusal !== null) throw new Error(refusal);
  };
  /** The profile's passkeys that the site takes. */
  const fitting = (profile: string, { site, credentials }: PasskeyRequest) =>
    store
      .usable(profile, site)
      .filter(({ id }) => credentials.length === 0 || credentials.includes(id));

  /** `answer` is untrusted: whatever is not on the card is a no. */
  async function respond(ask: Ask, { topOrigin }: Place, answer: unknown): Promise<void> {
    const { profile } = ask;
    const request = { ...ask.request, topOrigin };
    if (request.kind === "get") {
      const passkey = fitting(profile, request).find(({ id }) => id === answer);
      return passkey ? give(ask, signIn(request, passkey)) : refuse(ask);
    }
    if (answer !== true || !request.savable) return refuse(ask);
    if (store.usable(profile, request.site).some(({ id }) => request.credentials.includes(id)))
      return refuse(ask, "InvalidStateError");
    // Kept before the site hears of it: a site must not hold a passkey nobody has.
    const { passkey, response } = createPasskey(request);
    store.add(profile, passkey);
    try {
      await give(ask, response);
    } catch (error) {
      store.remove(profile, passkey.id);
      throw error;
    }
    store.replaceOlder(profile, passkey);
  }

  function cardFor(profile: string, request: PasskeyRequest): PageAsk {
    const { host } = new URL(request.origin);
    if (request.kind === "create")
      return { host, kind: "passkey-create", name: request.user.name, savable: request.savable };
    const saved = fitting(profile, request).map(({ id, name }) => ({ id, name }));
    return { host, kind: "passkey-get", saved };
  }

  function begin(
    profile: string,
    { request: number, kind, options }: SiteAsks,
    complete: Ask["complete"],
  ): void {
    let request: PasskeyRequest;
    let card: PageAsk;
    try {
      request = readRequest(kind, options);
      card = cardFor(profile, request);
    } catch {
      void refuse({ complete });
      return;
    }
    const ask: Ask = {
      profile,
      number,
      request,
      card: deps.asks.open(card, (sid, answer) => {
        end(ask);
        respond(ask, ask.places.get(sid)!, answer).catch((error: unknown) => {
          deps.report("passkey answer failed", error);
          void refuse(ask);
        });
      }),
      places: new Map(),
      timer: setTimeout(() => giveUp(ask), request.timeoutMs).unref(),
      complete,
    };
    asks.add(ask);
    void start(ask);
  }

  /** Asks everybody who may be the one, as soon as their page answers. */
  async function start(ask: Ask): Promise<void> {
    let shown = false;
    const look = async (
      { sid, browser }: Workspace,
      place: Place,
      { sessionId, targetId }: TargetRef,
    ) => {
      const { frameTree } = (await browser.send(sessionId, "Page.getFrameTree")) as {
        frameTree: FrameTree;
      };
      if (targetId === place.tab) place.topOrigin = frameTree.frame.securityOrigin;
      const frames = framesOf(frameTree)
        .filter(({ securityOrigin }) => securityOrigin === ask.request.origin)
        .map(({ id }) => ({ target: targetId, frame: id }));
      if (frames.length === 0 || !asks.has(ask)) return;
      place.frames.push(...frames);
      if (ask.places.has(sid)) return;
      ask.places.set(sid, place);
      if (ask.card.show(sid, place.tab)) shown = true;
    };
    await Promise.allSettled(
      [...deps.workspacesOn(ask.profile)].flatMap((workspace) => {
        const tab = workspace.tabs.activeTabId;
        // Requests of a temporary tab do not reach the extension, so this one is another page's.
        if (tab === undefined || workspace.browser.isTemporary(tab)) return [];
        const place: Place = { tab, frames: [] };
        return [...workspace.targets.values()]
          .filter((target) => pageOf(target, workspace.targets) === tab)
          .map((target) => look(workspace, place, target));
      }),
    );
    if (!shown && asks.has(ask)) giveUp(ask);
  }

  return {
    /** Takes the passkey requests of a profile's browser, from now until it closes. */
    open(
      profile: string,
      browser: Pick<BrowserHandle, "onSessionEvent" | "onDetached">,
      connect: (listener: PasskeyListener) => PasskeyChannel,
    ): Pick<PasskeyChannel, "ready" | "close"> {
      const drop = () => {
        for (const ask of asksOf(profile)) end(ask);
      };
      const channel = connect({
        lost: drop,
        event(event) {
          if ("canceled" in event) {
            for (const ask of asksOf(profile)) if (ask.number === event.canceled) end(ask);
            return;
          }
          begin(profile, event, (result) => channel.answer(event.kind, event.request, result));
        },
      });
      /** Pages went away: an ask ends in the sessions that no longer show who asks. */
      const left = (gone: (frame: AskingFrame) => boolean): void => {
        for (const ask of asksOf(profile)) {
          for (const [sid, place] of ask.places) {
            place.frames = place.frames.filter((frame) => !gone(frame));
            if (place.frames.length > 0) continue;
            if (ask.places.size === 1) giveUp(ask);
            else {
              ask.places.delete(sid);
              ask.card.end(sid);
            }
          }
        }
      };
      // A page's main frame has its target's id, and takes the page's other frames with it.
      const forget = browser.onSessionEvent("Page.frameNavigated", (_session, { frame: { id } }) =>
        left(({ target, frame }) => target === id || frame === id),
      );
      browser.onDetached(({ targetId }) => left(({ target }) => target === targetId));
      return {
        ready: channel.ready,
        close() {
          channel.close();
          forget();
          drop();
        },
      };
    },
  };
}

interface FrameTree {
  frame: { id: string; securityOrigin: string };
  childFrames?: FrameTree[];
}

const framesOf = ({ frame, childFrames = [] }: FrameTree): FrameTree["frame"][] => [
  frame,
  ...childFrames.flatMap(framesOf),
];

/** The page a target belongs to: itself, or the one its frame is in. */
function pageOf(target: TargetRef, targets: ReadonlyMap<string, TargetRef>): string | undefined {
  let page: TargetRef | undefined = target;
  while (page?.type === "iframe")
    page = page.parentTargetId === undefined ? undefined : targets.get(page.parentTargetId);
  return page?.targetId;
}
