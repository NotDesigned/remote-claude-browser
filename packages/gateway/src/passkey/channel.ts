/**
 * How a site's passkey requests get from the browser to the gateway and the answers back.
 *
 * Chrome hands every request to the extension as it does to a remote desktop's
 * (chrome.webAuthenticationProxy), and pages see their native functions. The gateway stays attached
 * to the extension's worker and asks it for the next events: a worker that is awake but not
 * attached would take a request without the gateway hearing of it. An attached one is never stopped
 * for being idle; one that does not answer has crashed and is loaded again. What the extension has to
 * tell of tab groups comes the same way (browser/tab-groups.ts).
 */
import type { TabGroup } from "@mirror/protocol";
import type { BrowserHandle } from "../browser/launch";
import type { TabGroups } from "../browser/tab-groups";

/** The longest request the gateway takes from a page, in characters. */
export const MAX_REQUEST_LENGTH = 64 * 1024;
/** The worker answers a quiet poll after this long. */
const QUIET_MS = 10_000;
/** How long the worker gets beyond that, and for everything else, before it counts as crashed. */
const ANSWER_MS = 5_000;
/** How long one that starts may take to say anything, before another is looked for. */
const START_MS = 1_000;
/** Before it is loaded again: at first, and at most when that keeps failing. */
const RETRY_MS = 500;
const MAX_RETRY_MS = 60_000;

/** What a site gets instead of a passkey, in Chrome's words: a page can read them, and tell others. */
export const REFUSALS = {
  /** The person declined, or nobody could be asked. */
  NotAllowedError: {
    name: "NotAllowedError",
    message:
      "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.",
  },
  /** The profile already has a passkey of this account. */
  InvalidStateError: {
    name: "InvalidStateError",
    message:
      "The user attempted to register an authenticator that contains one of the credentials already registered with the relying party.",
  },
};

/**
 * The extension's part. It says itself that there is an authenticator (isUvpaa), and no to a request
 * that is too long: a page could fill the gateway's pipe with it. It tells of a withdrawal only when
 * the page aborts: the gateway watches for navigations and timeouts.
 */
export const PASSKEY_WORKER = `
const proxy = chrome.webAuthenticationProxy;
const events = [];
let wake = () => {};
const tell = (event) => {
  events.push(event);
  wake();
};
proxy.onIsUvpaaRequest.addListener(({ requestId }) =>
  proxy.completeIsUvpaaRequest({ requestId, isUvpaa: true }),
);
const asked = (kind) => ({ requestId, requestDetailsJson }) => {
  if (requestDetailsJson.length > ${MAX_REQUEST_LENGTH})
    answerPasskey(kind, { requestId, error: ${JSON.stringify(REFUSALS.NotAllowedError)} });
  else tell({ request: requestId, kind, options: requestDetailsJson });
};
proxy.onCreateRequest.addListener(asked("create"));
proxy.onGetRequest.addListener(asked("get"));
proxy.onRequestCanceled.addListener((requestId) => tell({ canceled: requestId }));
// Defined once Chrome hands requests over: until then the gateway does not count it as started.
void proxy.attach().then(() => {
  globalThis.nextPasskeyEvents = async () => {
    if (events.length === 0)
      await new Promise((done) => {
        wake = done;
        setTimeout(done, ${QUIET_MS});
      });
    return events.splice(0);
  };
});
globalThis.answerPasskey = (kind, answer) =>
  (kind === "create" ? proxy.completeCreateRequest(answer) : proxy.completeGetRequest(answer)).then(
    () => null,
    (error) => String(error),
  );
`;

/** The gateway's extension in one browser (browser/extension.ts). */
export interface Extension {
  /** Attaches to its worker; undefined while that is not there. */
  attach(): Promise<string | undefined>;
  /** Loads it again in place of one that crashed. */
  reload(): Promise<unknown>;
}

/** A site's request. Chrome numbers them for one browser, until its extension is loaded again. */
export interface SiteAsks {
  request: number;
  kind: "create" | "get";
  options: string;
}
export type PasskeyEvent = SiteAsks | { canceled: number };

export type PasskeyResult = { responseJson: string } | { error: { name: string; message: string } };

export interface PasskeyListener {
  event(event: PasskeyEvent): void;
  /** The extension crashed: what was asked before this has ended for its page too. */
  lost(): void;
}

export interface PasskeyChannel {
  /** Whether it works or not, the first try is over: a page loaded before asks Chrome in vain. */
  ready: Promise<void>;
  /**
   * Null when the page has it, else why not. A response Chrome refuses leaves the request open. Of
   * a request whose page is gone Chrome says nothing.
   */
  answer(kind: "create" | "get", request: number, result: PasskeyResult): Promise<string | null>;
  close(): void;
}

export function openPasskeyChannel(
  browser: Pick<BrowserHandle, "send" | "isAlive">,
  extension: Extension,
  listener: PasskeyListener,
  onTabGroups: (groups: TabGroups) => void = () => {},
): PasskeyChannel {
  let open = true;
  let session: string | undefined;
  let started = () => {};
  const ready = new Promise<void>((resolve) => (started = resolve));
  const evaluate = async (id: string, expression: string): Promise<unknown> => {
    const { result, exceptionDetails } = (await browser.send(id, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result: { value: unknown }; exceptionDetails?: { text: string } };
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  };
  const connect = async (): Promise<string> => {
    let id: string | undefined;
    for (const until = Date.now() + ANSWER_MS; Date.now() < until; await sleep(5)) {
      // The worker may not be there yet, nor, once attached to, have run its script. And the one it
      // takes the place of may still be listed: that says nothing any more.
      id ??= await within(START_MS, extension.attach()).catch(() => undefined);
      if (id === undefined) continue;
      const kind = await within(START_MS, evaluate(id, "typeof nextPasskeyEvents")).catch(
        () => undefined,
      );
      if (kind === "function") return id;
      if (kind === undefined) id = undefined;
    }
    throw new Error("The extension's worker did not start");
  };
  const listen = async (): Promise<void> => {
    let retryMs = RETRY_MS;
    while (open)
      try {
        const id = (session = await connect());
        started();
        retryMs = RETRY_MS;
        while (open) {
          const events = await within(QUIET_MS + ANSWER_MS, evaluate(id, "nextPasskeyEvents()"));
          if (!open) return;
          for (const event of events as (PasskeyEvent | { groups: Iterable<[string, TabGroup]> })[])
            if ("groups" in event) onTabGroups(new Map(event.groups));
            else listener.event(event);
        }
      } catch (error) {
        session = undefined;
        started();
        // A browser that is gone takes its account and this channel with it.
        if (!open || browser.isAlive?.() === false) return;
        console.warn("The passkey extension is loaded again:", (error as Error).message);
        listener.lost();
        // The next worker tells them anew, and only if there are any.
        onTabGroups(new Map());
        await sleep(retryMs);
        retryMs = Math.min(2 * retryMs, MAX_RETRY_MS);
        if (open) await within(ANSWER_MS, extension.reload()).catch(() => undefined);
      }
  };
  void listen();
  return {
    ready,
    async answer(kind, request, result) {
      if (session === undefined) return "The extension is gone";
      const answer = JSON.stringify({ requestId: request, ...result });
      const call = `answerPasskey(${JSON.stringify(kind)}, ${answer})`;
      return within(ANSWER_MS, evaluate(session, call)).catch(String) as Promise<string | null>;
    },
    close() {
      open = false;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The extension does not answer")), ms).unref();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
