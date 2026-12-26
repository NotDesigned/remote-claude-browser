import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_REQUEST_LENGTH,
  openPasskeyChannel,
  PASSKEY_WORKER,
  REFUSALS,
  type PasskeyEvent,
} from "./channel";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lets everything that is ready run, without letting time pass. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A browser with the extension's own worker script in it, and Chrome's side of the proxy. */
function fakeBrowser(attaching?: Promise<void>) {
  type Listener = (value: unknown) => void;
  const completed: unknown[][] = [];
  let loads = 0;
  let alive = true;
  let hung = false;
  /** What attaching gives after the next load, before it gives the new worker. */
  let replaced: (() => string)[] = [];
  let refusal: string | undefined;
  let proxy: Record<string, Listener> = {};
  let context = vm.createContext({});
  const load = () => {
    loads += 1;
    hung = false;
    const listeners: Record<string, Listener> = {};
    const event = (name: string) => ({
      addListener: (listener: Listener) => (listeners[name] = listener),
    });
    const complete = (name: string) => async (answer: unknown) => {
      if (refusal !== undefined) throw new Error(refusal);
      completed.push([name, JSON.parse(JSON.stringify(answer))]);
    };
    proxy = listeners;
    context = vm.createContext({
      setTimeout,
      chrome: {
        webAuthenticationProxy: {
          onIsUvpaaRequest: event("uvpaa"),
          onCreateRequest: event("create"),
          onGetRequest: event("get"),
          onRequestCanceled: event("cancel"),
          completeIsUvpaaRequest: complete("uvpaa"),
          completeCreateRequest: complete("create"),
          completeGetRequest: complete("get"),
          attach: async () => {
            await attaching;
          },
        },
      },
    });
    vm.runInContext(PASSKEY_WORKER, context);
  };
  load();
  const events: PasskeyEvent[] = [];
  const lost = vi.fn();
  const channel = openPasskeyChannel(
    {
      isAlive: () => alive,
      async send(session, method, params) {
        expect(method).toBe("Runtime.evaluate");
        if (session !== `session-${loads}`) return new Promise(() => {});
        if (!alive) throw new Error("Target closed");
        if (hung) return new Promise(() => {});
        const value = (await vm.runInContext(params!.expression as string, context)) as unknown;
        return { result: { value: value === undefined ? undefined : structuredCloneOf(value) } };
      },
    },
    {
      attach: async () => (loads > 1 && replaced.shift()?.()) || `session-${loads}`,
      reload: async () => load(),
    },
    { event: (event) => events.push(event), lost },
  );
  return {
    channel,
    events,
    completed,
    lost,
    /** Chrome tells the extension something. */
    chrome: (name: string, value: unknown) => proxy[name]!(value),
    crash: () => (hung = true),
    /** The next worker takes the place of one that runs, which is still listed for a moment. */
    lingers() {
      replaced = [
        () => "session-0",
        () => {
          throw new Error("No target with given id found");
        },
      ];
    },
    die: () => (alive = false),
    refuse: (message: string | undefined) => (refusal = message),
    get loads() {
      return loads;
    },
  };
}

/** returnByValue: plain data of this realm. */
const structuredCloneOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("the channel to the browser's extension", () => {
  it("brings requests and withdrawals at once, in order, and none twice", async () => {
    const browser = fakeBrowser();
    await settle();
    browser.chrome("create", { requestId: -7, requestDetailsJson: '{"rp":{}}' });
    browser.chrome("cancel", -7);
    await settle();
    expect(browser.events).toEqual([
      { request: -7, kind: "create", options: '{"rp":{}}' },
      { canceled: -7 },
    ]);
    browser.chrome("get", { requestId: 8, requestDetailsJson: "{}" });
    await settle();
    expect(browser.events.slice(2)).toEqual([{ request: 8, kind: "get", options: "{}" }]);
    // Between two polls nothing is lost either.
    await vi.advanceTimersByTimeAsync(60_000);
    browser.chrome("get", { requestId: 9, requestDetailsJson: "{}" });
    await settle();
    expect(browser.events).toHaveLength(4);
    expect(browser.lost).not.toHaveBeenCalled();
  });

  it("is ready once Chrome hands requests over, or once that failed", async () => {
    let attached = () => {};
    const slow = fakeBrowser(new Promise((resolve) => (attached = resolve)));
    const ready = vi.fn();
    void slow.channel.ready.then(ready);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ready).not.toHaveBeenCalled();
    attached();
    await vi.advanceTimersByTimeAsync(10);
    expect(ready).toHaveBeenCalled();

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = fakeBrowser(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(6_000);
    await broken.channel.ready;
    // It is tried again, ever less often.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(broken.loads).toBeGreaterThan(30);
    expect(broken.loads).toBeLessThan(70);
    broken.channel.close();
    // An hour of timers, on a busy computer.
  }, 30_000);

  it("says that there is an authenticator without asking the gateway", async () => {
    const browser = fakeBrowser();
    browser.chrome("uvpaa", { requestId: 1 });
    await settle();
    expect(browser.completed).toEqual([["uvpaa", { requestId: 1, isUvpaa: true }]]);
    expect(browser.events).toEqual([]);
  });

  it("refuses what is too long, which the gateway never hears of", async () => {
    const browser = fakeBrowser();
    await settle();
    const requestDetailsJson = "x".repeat(MAX_REQUEST_LENGTH);
    browser.chrome("get", { requestId: 1, requestDetailsJson: `${requestDetailsJson}x` });
    browser.chrome("create", { requestId: 2, requestDetailsJson });
    await settle();
    expect(browser.completed).toEqual([["get", { requestId: 1, error: REFUSALS.NotAllowedError }]]);
    expect(browser.events.map((event) => "request" in event && event.request)).toEqual([2]);
  });

  it("answers the page, or says why Chrome did not take the answer", async () => {
    const browser = fakeBrowser();
    await settle();
    const error = { name: "NotAllowedError", message: 'quote " and </script>\u2028' };
    expect(await browser.channel.answer("create", 3, { responseJson: "{}" })).toBeNull();
    expect(await browser.channel.answer("get", 4, { error })).toBeNull();
    expect(browser.completed).toEqual([
      ["create", { requestId: 3, responseJson: "{}" }],
      ["get", { requestId: 4, error }],
    ]);
    browser.refuse("Invalid responseJson");
    expect(await browser.channel.answer("get", 5, { responseJson: "{}" })).toContain(
      "Invalid responseJson",
    );
  });

  it("loads a crashed extension again, saying that its requests are gone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const browser = fakeBrowser();
    await settle();
    browser.crash();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(browser.lost).not.toHaveBeenCalled();
    const answer = browser.channel.answer("get", 5, { responseJson: "{}" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answer).not.toBeNull();
    expect(browser.lost).toHaveBeenCalledTimes(1);
    expect(browser.loads).toBe(2);
    browser.chrome("get", { requestId: 6, requestDetailsJson: "{}" });
    await settle();
    expect(browser.events).toEqual([{ request: 6, kind: "get", options: "{}" }]);
    expect(await browser.channel.answer("get", 6, { responseJson: "{}" })).toBeNull();
  });

  it("finds the new worker where the one it replaces is still listed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const browser = fakeBrowser();
    await settle();
    browser.crash();
    browser.lingers();
    await vi.advanceTimersByTimeAsync(30_000);
    browser.chrome("get", { requestId: 6, requestDetailsJson: "{}" });
    await settle();
    expect(browser.events).toHaveLength(1);
    expect(browser.loads).toBe(2);
    expect(browser.lost).toHaveBeenCalledTimes(1);
  });

  it("ends with the browser, and says nothing more once it is closed", async () => {
    const dead = fakeBrowser();
    await settle();
    dead.die();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dead.lost).not.toHaveBeenCalled();
    expect(dead.loads).toBe(1);

    const closed = fakeBrowser();
    await settle();
    closed.channel.close();
    closed.chrome("get", { requestId: 1, requestDetailsJson: "{}" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closed.events).toEqual([]);
    expect(closed.lost).not.toHaveBeenCalled();
  });
});
