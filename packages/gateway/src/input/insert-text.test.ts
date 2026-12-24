import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TargetRef } from "../types";
import { createInsertText } from "./insert-text";

const PAGE: TargetRef = { targetId: "T1", sessionId: "page", type: "page" };
const FRAME: TargetRef = {
  targetId: "F1",
  sessionId: "frame",
  type: "iframe",
  parentTargetId: "T1",
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function chromium({ transitionType = "link" } = {}) {
  const listeners = new Map<string, (session: string, event: never) => void>();
  let detached!: (target: TargetRef) => void;
  const sent: string[] = [];
  /** Lets Chromium answer a text; one nobody lets it answer never is. */
  let answer: (() => void) | undefined;
  const texts = createInsertText({
    targets: new Map([
      ["T1", PAGE],
      ["F1", FRAME],
    ]),
    browser: {
      onSessionEvent(method, listener) {
        listeners.set(method, listener as (session: string, event: never) => void);
        return () => {};
      },
      onDetached: (listener) => void (detached = listener),
      async send(session, method) {
        sent.push(`${session} ${method}`);
        if (method === "Input.insertText") await new Promise<void>((done) => (answer = done));
        // The page's script runs a while after it came.
        if (method === "Runtime.evaluate") await new Promise((done) => setTimeout(done, 100));
        if (method === "Page.getNavigationHistory")
          return { currentIndex: 1, entries: [{}, { transitionType }] };
        return {};
      },
    },
  });
  const emit = (method: string, session: string, event: object) =>
    listeners.get(`Page.${method}`)!(session, event as never);
  return {
    sent,
    answer: () => answer!(),
    detach: (target: TargetRef) => detached(target),
    starts: (navigationType = "differentDocument", frameId = "T1") =>
      emit("frameStartedNavigating", "page", { frameId, navigationType }),
    stops: (frameId = "T1") => emit("frameStoppedLoading", "page", { frameId }),
    arrives: () => emit("frameNavigated", "page", { frame: { id: "T1" } }),
    frameArrives: () => emit("frameNavigated", "frame", { frame: { id: "F1", parentId: "T1" } }),
    /** Whether a text could be sent by now. */
    async ready() {
      let ready = false;
      void texts.ready("page").then(() => (ready = true));
      await vi.advanceTimersByTimeAsync(0);
      return ready;
    },
    waiting() {
      const wait = { over: false };
      void texts.ready("page").then(() => (wait.over = true));
      return wait;
    },
    type() {
      const text = { done: false };
      void texts.send("page", "Input.insertText", { text: "字" }).then(() => (text.done = true));
      return text;
    },
  };
}

describe("a text for a page that is being replaced", () => {
  it.each<[string, (c: ReturnType<typeof chromium>) => void]>([
    ["the next one is there", (c) => c.arrives()],
    ["nothing came of it, as for a download", (c) => c.stops()],
    ["the tab closed", (c) => c.detach(PAGE)],
  ])("waits until %s", async (_, end) => {
    const c = chromium();
    c.starts();
    const wait = c.waiting();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.over).toBe(false);
    end(c);
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.over).toBe(true);
    expect(await c.ready()).toBe(true);
  });

  it("goes to the old one when the next is slow", async () => {
    const c = chromium();
    c.starts();
    const wait = c.waiting();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wait.over).toBe(true);
    // And so does all that follows, until the next has come to nothing and another begins.
    expect(await c.ready()).toBe(true);
    c.stops();
    c.starts();
    expect(await c.ready()).toBe(false);
  });

  it("does not wait for a frame's page, or a step within the page", async () => {
    const c = chromium();
    c.starts("sameDocument");
    c.starts("historySameDocument");
    c.starts("differentDocument", "F2");
    expect(await c.ready()).toBe(true);
    c.starts();
    c.stops("F2");
    expect(await c.ready()).toBe(false);
  });
});

describe("a text that Chromium does not answer", () => {
  it.each<[string, (c: ReturnType<typeof chromium>) => void]>([
    ["is replaced", (c) => c.frameArrives()],
    ["is removed", (c) => c.detach(FRAME)],
  ])("is not waited for once a frame of the page %s", async (_, end) => {
    const c = chromium();
    const text = c.type();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(text.done).toBe(false);
    end(c);
    await vi.advanceTimersByTimeAsync(0);
    expect(text.done).toBe(true);
    expect(c.sent).toEqual(["page Input.insertText"]);
  });

  it("has the page that came meanwhile loaded again, as it takes no input", async () => {
    const c = chromium();
    c.type();
    c.arrives();
    await vi.advanceTimersByTimeAsync(100);
    expect(c.sent.at(-1)).toBe("page Page.reload");
    // The one after it is not.
    c.arrives();
    await vi.advanceTimersByTimeAsync(100);
    expect(c.sent.filter((command) => command === "page Page.reload")).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof chromium>[0], (c: ReturnType<typeof chromium>) => void]>([
    [
      "the answer to a form, which would be sent twice",
      { transitionType: "form_submit" },
      () => {},
    ],
    ["when the answer was only on its way", {}, (c) => c.answer()],
  ])("but not %s", async (_, options, then) => {
    const c = chromium(options);
    c.type();
    c.arrives();
    then(c);
    await vi.advanceTimersByTimeAsync(100);
    expect(c.sent).not.toContain("page Page.reload");
  });
});
