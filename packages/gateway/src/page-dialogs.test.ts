import type { Down } from "@mirror/protocol";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createPageAsks } from "./page-asks";
import { createPageDialogs } from "./page-dialogs";
import type { TargetRef } from "./types";

type Ask = Extract<Down, { t: "page-ask" }>;
type Dialog = { type: "alert" | "confirm" | "prompt" | "beforeunload" } & Partial<{
  message: string;
  defaultPrompt: string;
  url: string;
  frameId: string;
}>;

const settle = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/**
 * A session with the tabs T1, in front, and T2, each at claude.ai, and a viewer who writes down what
 * they are shown.
 */
function session() {
  const listeners = new Map<string, Set<(session: string, event: unknown) => void>>();
  const detached = new Set<(target: TargetRef) => void>();
  const targets = new Map<string, TargetRef>(
    ["T1", "T2"].map((tab) => [tab, { targetId: tab, sessionId: `cdp-${tab}`, type: "page" }]),
  );
  /** Chromium's side: the dialog a page is stopped by, and how each one ended. */
  const open = new Map<string, Dialog>();
  /** The tabs whose dialog takes no answer: the next page has arrived, or it is over another one. */
  const deaf = new Set<string>();
  const wentTo: string[] = [];
  const outcomes: unknown[] = [];
  const terminated: string[] = [];
  /** What the page's script does when it goes on, until it returns false. */
  let script: ((tab: string) => boolean) | undefined;
  const emit = (method: string, cdp: string, event: object = {}) => {
    for (const listener of listeners.get(method) ?? []) listener(cdp, event);
  };
  const close = (tab: string, outcome: unknown) => {
    open.delete(tab);
    outcomes.push(outcome);
    emit("Page.javascriptDialogClosed", `cdp-${tab}`);
    if (script?.(tab) === false) script = undefined;
  };
  const viewers = { connected: true };
  const cards = new Map<string, Ask>();
  let shown = 0;
  const asks = createPageAsks({
    sendDriver(_sid, message) {
      if (!viewers.connected) return false;
      shown += 1;
      cards.set((message as Ask).id, message as Ask);
      return true;
    },
    publish: (_sid, message) =>
      void cards.delete((message as Extract<Down, { t: "page-ask-end" }>).id),
  });
  const tabs = { activeTabId: "T1", settled: async () => undefined as void };
  const told: string[] = [];
  const dialogs = createPageDialogs({
    sid: "s1",
    targets,
    tabs,
    asks,
    addressOf: () => "https://claude.ai/new",
    onStop: (tab) => told.push(`stop ${tab}`),
    onResume: (tab) => told.push(`resume ${tab}`),
    browser: {
      onSessionEvent(method, listener) {
        const all = listeners.get(method) ?? new Set();
        all.add(listener as (session: string, event: unknown) => void);
        listeners.set(method, all);
        return () => all.delete(listener as (session: string, event: unknown) => void);
      },
      onDetached: (listener) => void detached.add(listener),
      async send(cdp, method, params) {
        const tab = cdp.slice("cdp-".length);
        if (method === "Page.handleJavaScriptDialog") {
          if (deaf.has(tab)) throw new Error("Not attached to an active page");
          if (!open.has(tab)) throw new Error("No dialog is showing");
          close(tab, params?.promptText ?? params?.accept);
        } else if (method === "Runtime.terminateExecution") terminated.push(tab);
        else if (method === "Page.navigate") {
          wentTo.push(params!.url as string);
          deaf.delete(tab);
          if (open.has(tab)) close(tab, "closed");
        } else if (method === "Page.getNavigationHistory")
          return { currentIndex: 1, entries: [{ url: "x" }, { url: "https://claude.ai/new" }] };
        // A page answers once its script has ended.
        else while (open.has(tab) || script) await new Promise((done) => setTimeout(done, 10));
        return {};
      },
    },
  });
  const me = {
    dialogs,
    asks,
    tabs,
    targets,
    viewers,
    outcomes,
    terminated,
    wentTo,
    told,
    emit,
    shown: () => shown,
    cards: () => [...cards.values()],
    card(): Ask {
      expect([...cards.values()]).toHaveLength(1);
      return [...cards.values()][0]!;
    },
    /** A page's script opens a dialog. */
    opens(dialog: Dialog, tab = "T1") {
      open.set(tab, dialog);
      emit("Page.javascriptDialogOpening", `cdp-${tab}`, {
        frameId: tab,
        url: "https://claude.ai/new",
        message: "",
        hasBrowserHandler: true,
        ...dialog,
      });
      return settle();
    },
    /** One of another process: Chromium closes the one below it, and takes no answer to it. */
    async opensOver(dialog: Dialog) {
      const opened = me.opens(dialog);
      deaf.add("T1");
      emit("Page.javascriptDialogClosed", "cdp-T1");
      await opened;
    },
    /** Chromium closes it by itself. */
    closes: (tab = "T1") => close(tab, "gone"),
    /** Its script goes on like this from the next dialog on. */
    then: (goesOn: (tab: string) => boolean) => void (script = goesOn),
    stopped: (tab = "T1") => open.has(tab),
    navigate: (tab = "T1", parentId?: string) =>
      emit("Page.frameNavigated", `cdp-${tab}`, { frame: { id: tab, parentId } }),
    /** The page asks for another one; the browser then begins to fetch it. */
    requests: () => emit("Page.frameRequestedNavigation", "cdp-T1", { frameId: "T1" }),
    begins: (navigationType = "differentDocument", frameId = "T1") =>
      emit("Page.frameStartedNavigating", "cdp-T1", {
        frameId,
        navigationType,
        url: "https://claude.ai/next",
      }),
    /** The next page has arrived, and waits for the script of this one. */
    arrives: () => void deaf.add("T1"),
    /** Nothing is on its way any more, as after a download. */
    settles: () => emit("Page.frameStoppedLoading", "cdp-T1", { frameId: "T1" }),
    detach(tab: string) {
      const target = targets.get(tab)!;
      targets.delete(tab);
      for (const listener of detached) listener(target);
    },
    press(answer: unknown, mute = false) {
      asks.answer("s1", me.card().id, answer, mute);
      return settle();
    },
  };
  return me;
}

describe("a dialog of the page in front", () => {
  it("stops the page until the person who drives it answers", async () => {
    const s = session();
    await s.opens({ type: "alert", message: "Saved" });
    expect(s.card()).toEqual({
      t: "page-ask",
      id: expect.any(String) as string,
      tab: "T1",
      host: "claude.ai",
      kind: "alert",
      message: "Saved",
      stopped: true,
    });
    expect(s.dialogs.waits("T1")).toBe(true);
    expect(s.dialogs.waits("T2")).toBe(false);
    expect(s.outcomes).toEqual([]);
    await s.press(true);
    expect(s.outcomes).toEqual([true]);
    expect(s.cards()).toEqual([]);
    expect(s.dialogs.waits("T1")).toBe(false);
    expect(s.told).toEqual(["stop T1", "resume T1"]);
  });

  // What a viewer says is not trusted: whatever is not on the card is a no.
  it.each<[Dialog, unknown, unknown]>([
    [{ type: "confirm" }, true, true],
    [{ type: "confirm" }, false, false],
    [{ type: "confirm" }, "true", false],
    [{ type: "beforeunload" }, true, true],
    [{ type: "beforeunload" }, false, false],
    [{ type: "prompt", defaultPrompt: "Ada" }, "Grace", "Grace"],
    [{ type: "prompt", defaultPrompt: "Ada" }, "", ""],
    [{ type: "prompt" }, false, false],
    [{ type: "prompt" }, true, false],
    [{ type: "prompt" }, { text: "x" }, false],
  ])("%j answered with %j", async (dialog, answer, outcome) => {
    const s = session();
    await s.opens(dialog);
    expect(s.card()).toMatchObject({
      kind: dialog.type,
      ...(dialog.defaultPrompt === undefined ? {} : { value: dialog.defaultPrompt }),
    });
    await s.press(answer);
    expect(s.outcomes).toEqual([outcome]);
  });

  it.each([
    ["https://pay.example:8443/x?y", "pay.example:8443"],
    ["blob:https://claude.ai/0f", "claude.ai"],
    ["about:blank", ""],
    ["data:text/html,x", ""],
    ["", ""],
  ])("says who asks: %j", async (url, host) => {
    const s = session();
    await s.opens({ type: "confirm", url });
    expect(s.card().host).toBe(host);
    expect(s.card()).not.toHaveProperty("embedded");
  });

  it.each([
    ["https://pay.example/x", { host: "pay.example" }],
    ["about:srcdoc", { host: "claude.ai", embedded: true }],
    ["data:text/html,x", { host: "claude.ai", embedded: true }],
  ])("a frame asks in no other name than its own: %j", async (url, who) => {
    const s = session();
    s.dialogs.used("T1");
    await s.opens({ type: "prompt", url, frameId: "F1" });
    expect(s.card()).toMatchObject(who);
  });

  it.each([
    ["a\r\nb\rc\n\n", "a\nb\nc"],
    ["\u202eevil\u202c\u0000\t\u0007x\u2028", "evil x"],
    ["名".repeat(3_000), `${"名".repeat(2_000)}…`],
    ["x\n".repeat(100), `${Array(30).fill("x").join("\n")}…`],
  ])("bounds the site's words, and lets them turn nothing around", async (message, shown) => {
    const s = session();
    await s.opens({ type: "confirm", message });
    expect(s.card()).toMatchObject({ message: shown });
  });

  it("goes with the page: closed by Chromium, or its tab", async () => {
    const s = session();
    await s.opens({ type: "confirm" });
    s.closes();
    expect(s.cards()).toEqual([]);
    expect(s.dialogs.waits("T1")).toBe(false);
    await s.opens({ type: "confirm" });
    s.detach("T1");
    expect(s.cards()).toEqual([]);
  });
});

describe("who answers when the person cannot", () => {
  it.each<[string, (s: ReturnType<typeof session>) => void]>([
    ["nobody drives the session", (s) => (s.viewers.connected = false)],
    ["the tab is in the background", (s) => (s.tabs.activeTabId = "T2")],
  ])("no to a question at once when %s", async (_, prepare) => {
    const s = session();
    prepare(s);
    for (const type of ["confirm", "prompt", "beforeunload"] as const) await s.opens({ type });
    expect(s.outcomes).toEqual([false, false, false]);
    expect(s.told).toEqual([]);
    s.viewers.connected = true;
    s.asks.resend("s1");
    expect(s.shown()).toBe(0);
  });

  it("an alert is read later, and the page goes on at once", async () => {
    const s = session();
    s.viewers.connected = false;
    await s.opens({ type: "alert", message: "Done" });
    await s.opens({ type: "alert", message: "Done again" });
    expect(s.outcomes).toEqual([false, false]);
    s.viewers.connected = true;
    s.asks.resend("s1");
    expect(s.card()).toMatchObject({ tab: "T1", kind: "alert", message: "Done" });
    expect(s.card()).not.toHaveProperty("stopped");
    expect(s.dialogs.waits("T1")).toBe(false);
    await s.press(true);
    expect(s.outcomes).toHaveLength(2);
    // Another document has said nothing yet.
    s.tabs.activeTabId = "T2";
    await s.opens({ type: "alert" });
    s.navigate("T1", "T1");
    expect(s.cards()).toHaveLength(1);
    s.navigate("T1");
    expect(s.cards()).toEqual([]);
  });

  it("a window that a page has just opened is asked in once it is in front", async () => {
    const s = session();
    let front!: () => void;
    s.tabs.settled = () =>
      new Promise((resolve) => {
        front = () => {
          s.tabs.activeTabId = "T2";
          resolve();
        };
      });
    await s.opens({ type: "confirm" }, "T2");
    expect(s.outcomes).toEqual([]);
    front();
    await settle();
    expect(s.card()).toMatchObject({ tab: "T2", stopped: true });
  });

  it("a question waits while the connection is away, and comes back with it", async () => {
    const s = session();
    await s.opens({ type: "prompt" });
    const { id } = s.card();
    s.viewers.connected = false;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.stopped()).toBe(true);
    s.viewers.connected = true;
    s.asks.resend("s1");
    expect(s.shown()).toBe(2);
    expect(s.card().id).toBe(id);
    await s.press("back");
    expect(s.outcomes).toEqual(["back"]);
  });

  it("nobody waits for a tab the person leaves; what its alert said stays there", async () => {
    const s = session();
    await s.opens({ type: "confirm" });
    s.dialogs.onFront("T1");
    expect(s.stopped()).toBe(true);
    s.dialogs.onFront("T2");
    await settle();
    expect(s.outcomes).toEqual([false]);
    expect(s.cards()).toEqual([]);
    await s.opens({ type: "alert", message: "Saved" });
    s.dialogs.onFront(undefined);
    await settle();
    expect(s.stopped()).toBe(false);
    expect(s.card()).toMatchObject({ tab: "T1", message: "Saved" });
    expect(s.card()).not.toHaveProperty("stopped");
  });

  it("nobody is asked in a tab that is being left, however often it asks meanwhile", async () => {
    const s = session();
    s.dialogs.onFront("T2");
    await s.opens({ type: "confirm" });
    expect(s.outcomes).toEqual([false]);
    // It stays in front after all.
    s.dialogs.onFront("T1");
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });

  it("the session's end: a question before leaving would keep its windows open", async () => {
    const s = session();
    await s.opens({ type: "beforeunload" });
    s.dialogs.dispose();
    await settle();
    expect(s.outcomes).toEqual([false]);
    expect(s.cards()).toEqual([]);
    await s.opens({ type: "alert" });
    expect(s.outcomes).toEqual([false, false]);
    expect(s.cards()).toEqual([]);
  });
});

describe("a page that keeps asking", () => {
  it("from the third in a row on the person can have it stop, until it is another page", async () => {
    const s = session();
    for (const again of [undefined, undefined, true]) {
      await s.opens({ type: "confirm" });
      expect((s.card() as { again?: true }).again).toBe(again);
      if (!again) await s.press(true);
    }
    await s.press(false, true);
    await s.opens({ type: "confirm" });
    await s.opens({ type: "alert" });
    expect(s.outcomes).toEqual([true, true, false, false, false]);
    expect(s.cards()).toEqual([]);
    // Whether to leave it is still the person's to say.
    await s.opens({ type: "beforeunload" });
    await s.press(true);
    s.navigate();
    await s.opens({ type: "confirm" });
    expect(s.card()).not.toHaveProperty("again");
  });

  it("one that asks now and then is not told to stop", async () => {
    const s = session();
    for (let n = 0; n < 5; n++) {
      await s.opens({ type: "confirm" });
      expect(s.card()).not.toHaveProperty("again");
      await s.press(true);
      await vi.advanceTimersByTimeAsync(1_000);
    }
  });

  it("an endless loop is ended once nobody is asked any more, and is shown once", async () => {
    const s = session();
    s.tabs.activeTabId = "T2";
    let asked = 0;
    // Chromium ends the script a while after it was told to.
    s.then((tab) => {
      if (s.terminated.length > 0 && asked > 150) return false;
      asked += 1;
      queueMicrotask(() => void s.opens({ type: "alert", message: `${asked}` }, tab));
      return true;
    });
    await s.opens({ type: "alert", message: "first" }, "T1");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.terminated).toEqual(["T1"]);
    expect(s.stopped()).toBe(false);
    expect(s.shown()).toBe(1);
    expect(s.card()).toMatchObject({ message: "first" });
  });

  it("the person leaves it: another page is asked for once the loop has ended", async () => {
    const s = session();
    s.then((tab) => {
      if (s.terminated.length > 0) return false;
      queueMicrotask(() => void s.opens({ type: "alert" }, tab));
      return true;
    });
    await s.opens({ type: "alert" });
    const go = vi.fn(async () => s.begins("reload"));
    const left = s.dialogs.leave("T1", go);
    expect(go).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await left;
    expect(go).toHaveBeenCalledOnce();
    expect(s.terminated).toEqual(["T1"]);
    expect(s.shown()).toBe(1);
    // Its next dialogs, until the other page is there or came to nothing, as a download does.
    await s.opens({ type: "alert" });
    await s.opens({ type: "confirm" });
    expect(s.stopped()).toBe(false);
    expect(s.shown()).toBe(1);
    s.settles();
    await s.opens({ type: "alert" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });

  it("the toolbar goes nowhere: the page is heard again", async () => {
    const s = session();
    await s.dialogs.leave("T1", async () => undefined);
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });
});

describe("a page on its way out", () => {
  it("asks nobody, as nothing would let the next page in; what it says is read on that one", async () => {
    const s = session();
    s.begins();
    for (const type of ["confirm", "prompt", "alert"] as const)
      await s.opens({ type, message: "Sent" });
    expect(s.outcomes).toEqual([false, false, false]);
    expect(s.dialogs.waits("T1")).toBe(false);
    s.navigate();
    expect(s.card()).toMatchObject({ kind: "alert", message: "Sent" });
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
    await s.asks.answer("s1", s.cards()[1]!.id, true);
    expect(s.outcomes.at(-1)).toBe(true);
    s.navigate();
    expect(s.cards()).toEqual([]);
  });

  it.each([
    ["a place in the same page", ["sameDocument", "T1"]],
    ["a frame in it", ["differentDocument", "F1"]],
  ])("not for %s", async (_, [navigationType, frameId]) => {
    const s = session();
    s.begins(navigationType, frameId);
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });

  it("is not asked for twice, however often it goes elsewhere meanwhile", async () => {
    const s = session();
    s.requests();
    await s.opens({ type: "beforeunload" });
    await s.press(true);
    s.begins();
    s.requests();
    await s.opens({ type: "beforeunload" });
    expect(s.shown()).toBe(1);
    expect(s.outcomes).toEqual([true, true]);
  });

  it("another address: the question of the first one is a no, and the new one asks", async () => {
    const s = session();
    s.requests();
    await s.opens({ type: "beforeunload" });
    // Chromium takes that no for the new address too if it comes after it.
    const go = vi.fn(async () => {
      expect(s.outcomes).toEqual([false]);
      s.begins("reload");
      await s.opens({ type: "beforeunload" });
    });
    await s.dialogs.leave("T1", go);
    expect(go).toHaveBeenCalledOnce();
    expect(s.dialogs.waits("T1")).toBe(true);
    await s.press(true);
    expect(s.outcomes).toEqual([false, true]);
  });

  it("a navigation of its own accord ends a question that waits", async () => {
    const s = session();
    await s.opens({ type: "confirm" });
    s.begins();
    await settle();
    expect(s.outcomes).toEqual([false]);
    expect(s.cards()).toEqual([]);
  });

  it("one that came to an open dialog all the same is let in, once", async () => {
    const s = session();
    s.begins();
    s.arrives();
    await s.opens({ type: "confirm" });
    expect(s.stopped()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(s.wentTo).toEqual(["https://claude.ai/next"]);
    expect(s.stopped()).toBe(false);
    // It is in, and need not come a second time.
    s.navigate();
    await settle();
    expect(s.wentTo).toEqual(["https://claude.ai/next", "https://claude.ai/new#"]);
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });
});

describe("a frame of another site", () => {
  const url = "https://pay.example/x";

  it("a dialog over another one takes no answer: both are closed, and the page goes on", async () => {
    const s = session();
    await s.opens({ type: "confirm" });
    await s.opensOver({ type: "alert", message: "Paid", url, frameId: "F1" });
    expect(s.wentTo).toEqual(["https://claude.ai/new#"]);
    expect(s.stopped()).toBe(false);
    expect(s.told).toEqual(["stop T1", "resume T1"]);
    expect(s.card()).toMatchObject({ host: "pay.example", message: "Paid" });
    expect(s.card()).not.toHaveProperty("stopped");
    await s.opens({ type: "confirm" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });

  it("waits only for a person who has just used the page", async () => {
    const s = session();
    await s.opens({ type: "confirm", url, frameId: "F1" });
    expect(s.outcomes).toEqual([false]);
    s.dialogs.used("T1");
    await vi.advanceTimersByTimeAsync(4_000);
    await s.opens({ type: "confirm", url, frameId: "F1" });
    await s.press(true);
    expect(s.outcomes).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(4_000);
    await s.opens({ type: "confirm", url, frameId: "F1" });
    expect(s.outcomes).toEqual([false, true, false]);
    // One of the page's own site cannot go while its dialog is open.
    await s.opens({ type: "confirm", frameId: "F2" });
    expect(s.dialogs.waits("T1")).toBe(true);
  });

  it("is removed while it asks: the page goes on, and nobody answers", async () => {
    const s = session();
    s.targets.set("F1", { targetId: "F1", sessionId: "cdp-F1", type: "iframe" });
    s.dialogs.used("T1");
    await s.opens({ type: "confirm", url, frameId: "F1" });
    s.detach("F1");
    expect(s.cards()).toEqual([]);
    expect(s.dialogs.waits("T1")).toBe(false);
    expect(s.told).toEqual(["stop T1", "resume T1"]);
    expect(s.outcomes).toEqual([]);
  });
});
