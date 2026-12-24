import type { ScrollArea } from "@mirror/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAreaReader, createAreaWatch } from "./px-areas";

const area = (top: number): ScrollArea => ({ x: 0, y: 0, w: 10, h: 10, top, max: 100, still: [] });

describe("what scrolls, for a picture", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const setup = (takes = 1) => {
    let answer: unknown = [area(0)];
    const read = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, takes));
      if (answer === undefined) throw new Error("gone");
      return answer;
    });
    const publish = vi.fn();
    const watch = createAreaWatch({ read, publish });
    return { watch, read, publish, answers: (next: unknown) => (answer = next) };
  };

  it("is asked for once the picture rests, and sent when it is another", async () => {
    const { watch, read, publish, answers } = setup();
    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).not.toHaveBeenCalled();

    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledWith("tab", [area(0)]);

    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);

    answers([area(50)]);
    for (let frame = 0; frame < 10; frame++) {
      watch.changed("tab");
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenLastCalledWith("tab", [area(50)]);

    // Another viewer has none yet.
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("is asked for less often of a page that takes long to say", async () => {
    const changing = async (takes: number) => {
      const { watch, read } = setup(takes);
      watch.begin("tab");
      for (let frame = 0; frame < 250; frame++) {
        watch.changed("tab");
        await vi.advanceTimersByTimeAsync(40);
      }
      watch.stop("tab");
      return read.mock.calls.length;
    };
    expect(await changing(5)).toBeGreaterThan(7);
    expect(await changing(100)).toBeLessThan(6);
  });

  it("is asked for soon after each wheel, however long the picture goes on changing", async () => {
    const { watch, read } = setup();
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    const scrolling = async (frames: number) => {
      read.mockClear();
      for (let frame = 0; frame < frames; frame++) {
        watch.scrolled("tab");
        watch.changed("tab");
        await vi.advanceTimersByTimeAsync(16);
      }
      return read.mock.calls.length;
    };
    // The page draws what comes with its scroll first.
    expect(await scrolling(2)).toBe(0);
    expect(await scrolling(2)).toBe(1);
    expect(await scrolling(60)).toBeGreaterThan(10);
    watch.stop("tab");
  });

  it("is nothing while one of the browser's own menus lies over the page", async () => {
    const { watch, publish, read } = setup();
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    watch.covered("tab", true);
    expect(publish).toHaveBeenLastCalledWith("tab", []);
    read.mockClear();
    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).not.toHaveBeenCalled();
    watch.covered("tab", false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenLastCalledWith("tab", [area(0)]);
  });

  it("is asked for again when the page could not answer, until the picture ends", async () => {
    const { watch, read, publish, answers } = setup();
    answers(undefined);
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    answers([area(0)]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publish).toHaveBeenCalledTimes(1);
    answers(undefined);
    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(300);
    watch.stop("tab");
    const asked = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.mock.calls.length).toBe(asked);
  });
});

describe("what scrolls inside another document", () => {
  const box = { top: 0, max: 0, still: [] };
  const page: ScrollArea[] = [
    { ...box, x: 100, y: 50, w: 300, h: 400, blind: { x: 100.5, y: 40, hit: [150, 90] } },
    { ...box, x: 0, y: 0, w: 800, h: 600, max: 900 },
  ];

  /** Sessions and frames by name, and what each says. */
  const setup = (documents: Record<string, ScrollArea[] | Error>, sessions: string[] = []) => {
    const asked: string[] = [];
    const read = createAreaReader({
      async call(session, _source, { frameId, returnByValue }) {
        const name = `${session}/${frameId ?? ""}`;
        // The element at a point stands for the frame that is there: one in each document.
        if (returnByValue === false) return { objectId: name };
        asked.push(name);
        const answer = documents[name];
        if (answer instanceof Error) throw answer;
        return { value: answer };
      },
      send: async (_session, method, params) =>
        method === "DOM.describeNode"
          ? { node: { frameId: params.objectId === "page/" ? "artifact" : "deeper" } }
          : {},
      sessionFor: (target) => (sessions.includes(target) ? `${target}-session` : undefined),
    });
    return { read: () => read("page"), asked };
  };

  it("is told in the page's place, before the frame it is in", async () => {
    const inner = {
      ...box,
      x: 0,
      y: 20,
      w: 300,
      h: 1_000,
      top: 7,
      max: 70,
      still: [{ x: 0, y: 20, w: 300, h: 30 }],
    };
    const { read, asked } = setup({ "page/": page, "artifact-session/artifact": [inner] }, [
      "artifact",
    ]);
    expect(await read()).toEqual([
      // Cut to what of the frame is in view.
      { ...inner, x: 101, y: 60, w: 299, h: 390, still: [{ x: 100, y: 60, w: 300, h: 30 }] },
      ...page,
    ]);
    expect(asked).toEqual(["page/", "artifact-session/artifact"]);
  });

  it("is asked of a frame without a target of its own too, and three documents deep", async () => {
    const nested = [
      { ...box, x: 0, y: 0, w: 300, h: 400, blind: { x: 0, y: 0, hit: [9, 9] } },
    ] satisfies ScrollArea[];
    const deepest = { ...box, x: 0, y: 0, w: 300, h: 400, max: 5 };
    const { read, asked } = setup({
      "page/": page,
      "page/artifact": nested,
      "page/deeper": [deepest],
    });
    expect((await read()).map(({ max }) => max)).toEqual([5, 0, 0, 900]);
    expect(asked).toEqual(["page/", "page/artifact", "page/deeper"]);
  });

  it("stays unknown when the frame does not answer", async () => {
    const { read } = setup({ "page/": page, "page/artifact": new Error("navigated") });
    expect(await read()).toEqual(page);
  });
});
