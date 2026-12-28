import type { Box, ScrollArea } from "@mirror/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEXT_FIELDS_FUNCTION } from "@mirror/agent";
import { createAreaReader, createAreaWatch, type PageAreas } from "./px-areas";

const area = (top: number): PageAreas => ({
  areas: [{ x: 0, y: 0, w: 10, h: 10, top, max: 100, still: [] }],
  fields: [],
});

describe("what scrolls, for a picture", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Of the time that the page takes to answer, it is so long busy with something else. */
  const setup = (takes = 1, busy = 0) => {
    let answer: PageAreas | undefined = area(0);
    const read = vi.fn(async (_tab: string, isQuick: boolean) => {
      await new Promise((resolve) => setTimeout(resolve, takes));
      if (answer === undefined) throw new Error("gone");
      return { areas: answer.areas, ...(isQuick ? {} : { fields: [] }), ms: takes - busy };
    });
    const publish = vi.fn();
    const asked = vi.fn();
    const watch = createAreaWatch({ read, publish, asked });
    return { watch, read, publish, asked, answers: (next?: PageAreas) => (answer = next) };
  };

  it("is asked for once the picture rests, and sent when it is another", async () => {
    const { watch, read, publish, answers } = setup();
    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).not.toHaveBeenCalled();

    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledWith("tab", area(0));

    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);

    answers(area(50));
    for (let frame = 0; frame < 10; frame++) {
      watch.changed("tab");
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenLastCalledWith("tab", area(50));

    // Another viewer has none yet.
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("is asked for less often of a page that takes long to say", async () => {
    const changing = async (takes: number, busy?: number) => {
      const { watch, read } = setup(takes, busy);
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
    expect(await changing(100, 95)).toBeGreaterThan(7);
  });

  it("is asked for quickly after each picture of a scroll, and in full once that is over", async () => {
    const { watch, read, publish, answers } = setup();
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    read.mockClear();
    publish.mockClear();
    for (let frame = 0; frame < 50; frame++) {
      answers(area(frame * 10));
      watch.scrolled("tab");
      watch.changed("tab");
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(read.mock.calls).toEqual(Array(50).fill(["tab", true]));
    // Its fields are where they were, as far as that is known, and how far it is the pictures say.
    expect(publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.mock.calls.slice(50)).toEqual([["tab", false]]);
    expect(publish.mock.calls).toEqual([["tab", area(490)]]);
  });

  it("is said to hold for the pictures that were sent before the page was asked", async () => {
    const { watch, publish, asked, answers } = setup(30);
    const sent: string[] = [];
    publish.mockImplementation(() => sent.push("areas"));
    asked.mockImplementation((_tab, answered) => sent.push(answered ? "answered" : "asked"));
    const picture = async (name: string, ms: number) => {
      watch.changed("tab");
      sent.push(name);
      await vi.advanceTimersByTimeAsync(ms);
    };
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.splice(0)).toEqual(["asked", "areas", "answered"]);
    watch.scrolled("tab");
    answers({ ...area(50), areas: area(50).areas.map((one) => ({ ...one, max: 200 })) });
    await picture("first", 10);
    // The page is being asked about the first still.
    await picture("second", 2_000);
    expect(sent.splice(0)).toEqual(
      // Then about the second, and in full once the scroll is over.
      ["first", "asked", "second", "areas", "answered", "asked", "answered", "asked", "answered"],
    );
    answers(undefined);
    await picture("third", 100);
    expect(sent.splice(0)).toEqual(["third"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual(["asked"]);
    watch.stop("tab");
  });

  it("still has what has just gone, which the pictures on their way may show", async () => {
    const { watch, read, publish, answers } = setup();
    const button = (x: number) => ({ x, y: 5, w: 2, h: 2 });
    const over = (still: ScrollArea["still"], max = 100) => ({
      ...area(0),
      areas: area(0).areas.map((one) => ({ ...one, max, still })),
    });
    const said = () => (publish.mock.lastCall![1] as PageAreas).areas[0]!.still;
    const looks = async (next: PageAreas) => {
      answers(next);
      watch.scrolled("tab");
      watch.changed("tab");
      await vi.advanceTimersByTimeAsync(40);
    };
    watch.begin("tab");
    await looks(over([button(1), button(2)]));
    await looks(over([button(1)]));
    expect(said()).toEqual([button(1), { ...button(2), gone: true }]);
    // Of another area for a moment, and back; nothing is told of it twice.
    await looks({ ...area(0), areas: [] });
    await looks(over([button(1), button(2)]));
    expect(said()).toEqual([button(1), button(2)]);
    await looks(over([]));
    await looks({ ...area(0), areas: [] });
    await looks(over([]));
    expect(said()).toEqual([1, 2].map((x) => ({ ...button(x), gone: true })));
    read.mockClear();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(said()).toHaveLength(2);
    // It is looked again once no picture can have it, and that is that.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(said()).toEqual([]);
    expect(read.mock.calls.length).toBeLessThan(4);

    // One that moves is a way of boxes, which are one before they are many.
    for (let x = 0; x < 30; x++) await looks(over([button(x)]));
    expect(said()).toEqual([button(29), { x: 0, y: 5, w: 30, h: 2, gone: true }]);
    watch.stop("tab");
  });

  it("is nothing while one of the browser's own menus lies over the page", async () => {
    const { watch, publish, read } = setup();
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    watch.covered("tab", true);
    expect(publish).toHaveBeenLastCalledWith("tab", { areas: [], fields: [] });
    read.mockClear();
    watch.changed("tab");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).not.toHaveBeenCalled();
    watch.covered("tab", false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenLastCalledWith("tab", area(0));
  });

  it("is asked for again when the page could not answer, until the picture ends", async () => {
    const { watch, read, publish, answers } = setup();
    answers(undefined);
    watch.begin("tab");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    answers(area(0));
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
  const setup = (
    documents: Record<string, ScrollArea[] | Error>,
    sessions: string[] = [],
    fields: Record<string, Box[]> = {},
  ) => {
    const asked: string[] = [];
    const read = createAreaReader({
      async call(session, source, { frameId, returnByValue }) {
        const name = `${session}/${frameId ?? ""}`;
        // The element at a point stands for the frame that is there: one in each document.
        if (returnByValue === false) return { objectId: name };
        if (source === TEXT_FIELDS_FUNCTION)
          return { value: { answer: [...(fields[name] ?? [])], ms: 1 } };
        asked.push(name);
        const answer = documents[name];
        if (answer instanceof Error) throw answer;
        return { value: { answer, ms: 2 } };
      },
      send: async (_session, method, params) =>
        method === "DOM.describeNode"
          ? { node: { frameId: params.objectId === "page/" ? "artifact" : "deeper" } }
          : {},
      sessionFor: (target) => (sessions.includes(target) ? `${target}-session` : undefined),
    });
    return { read: (isQuick = false) => read("page", isQuick), asked };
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
    const composer = { x: 30, y: 500, w: 600, h: 40 };
    const { read, asked } = setup(
      { "page/": page, "artifact-session/artifact": [inner] },
      ["artifact"],
      {
        "page/": [composer],
        "artifact-session/artifact": [
          { x: 10, y: 400, w: 200, h: 24 },
          { x: 10, y: 900, w: 200, h: 24 },
        ],
      },
    );
    expect(await read()).toEqual({
      areas: [
        // Cut to what of the frame is in view.
        { ...inner, x: 101, y: 60, w: 299, h: 390, still: [{ x: 100, y: 60, w: 300, h: 30 }] },
        ...page,
      ],
      // Not its text fields: what is typed in the copy of another origin's page does not reach that.
      fields: [composer],
      ms: 6,
    });
    expect(asked).toEqual(["page/", "artifact-session/artifact"]);
    // Quickly, nothing is said of those.
    expect(await read(true)).not.toHaveProperty("fields");
  });

  it("has the text fields of a frame of the same origin, cut to what is in view", async () => {
    const { read } = setup({ "page/": page, "page/artifact": [] }, [], {
      "page/artifact": [
        { x: 10, y: 400, w: 200, h: 24 },
        { x: 10, y: 900, w: 200, h: 24 },
      ],
    });
    // The second is further down.
    expect((await read()).fields).toEqual([{ x: 111, y: 440, w: 199, h: 10 }]);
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
    expect((await read()).areas.map(({ max }) => max)).toEqual([5, 0, 0, 900]);
    expect(asked).toEqual(["page/", "page/artifact", "page/deeper"]);
  });

  it("stays unknown when the frame does not answer", async () => {
    const { read } = setup({ "page/": page, "page/artifact": new Error("navigated") });
    expect(await read()).toEqual({ areas: page, fields: [], ms: 3 });
  });
});
