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
}>;

const settle = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A session with the tabs T1, in front, and T2, and a viewer who writes down what they are shown. */
function session() {
  const listeners = new Map<string, Set<(session: string, event: unknown) => void>>();
  const detached = new Set<(target: TargetRef) => void>();
  const targets = new Map<string, TargetRef>(
    ["T1", "T2"].map((tab) => [tab, { targetId: tab, sessionId: `cdp-${tab}`, type: "page" }]),
  );
  /** Chromium's side: the dialog a page is stopped by, and how each one ended. */
  const open = new Map<string, Dialog>();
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
          if (!open.has(tab)) throw new Error("No dialog is showing");
          close(tab, params?.promptText ?? params?.accept);
        } else if (method === "Runtime.terminateExecution") terminated.push(tab);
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
    /** Chromium closes it by itself. */
    closes: (tab = "T1") => close(tab, "gone"),
    /** Its script goes on like this from the next dialog on. */
    then: (goesOn: (tab: string) => boolean) => void (script = goesOn),
    stopped: (tab = "T1") => open.has(tab),
    navigate: (tab = "T1", parentId?: string) =>
      emit("Page.frameNavigated", `cdp-${tab}`, { frame: { id: tab, parentId } }),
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
  ])("says who asks, a frame by its own address: %j", async (url, host) => {
    const s = session();
    await s.opens({ type: "confirm", url });
    expect(s.card().host).toBe(host);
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

  it("the person leaves it: another page comes once the loop has ended", async () => {
    const s = session();
    s.then((tab) => {
      if (s.terminated.length > 0) return false;
      queueMicrotask(() => void s.opens({ type: "alert" }, tab));
      return true;
    });
    await s.opens({ type: "alert" });
    const left = s.dialogs.leave("T1").then(() => "left");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await left).toBe("left");
    expect(s.terminated).toEqual(["T1"]);
    expect(s.shown()).toBe(1);
    expect(s.cards()).toEqual([]);
    // The page stays after all, as for a download: it is heard again.
    await vi.advanceTimersByTimeAsync(5_000);
    await s.opens({ type: "alert" });
    expect(s.dialogs.waits("T1")).toBe(true);
    // Whether to leave is asked once, however often the person tries.
    await s.press(true);
    await s.opens({ type: "beforeunload" });
    await s.dialogs.leave("T1");
    expect(s.dialogs.waits("T1")).toBe(true);
  });
});
