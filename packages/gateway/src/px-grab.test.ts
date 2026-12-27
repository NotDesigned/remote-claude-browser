import type { Down } from "@mirror/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FlatSessionEventMap } from "./browser/launch";
import { TabHub } from "./hub/tabhub";
import { createScreencast } from "./px";
import type { GrabRegion, VideoEncoderEvents, JpegGrabEvents } from "./px-video";
import type { TargetRef } from "./types";

const PX = { t: "mode", tab: "tab-1", mode: "px", quality: "balanced", video: true } as const;
const DOM = { t: "mode", tab: "tab-1", mode: "dom" } as const;
const TICK_MS = 250;

function setup(
  options: {
    slot?: number | null;
    placeFails?: boolean;
    dpr?: number;
    sharesWindow?: () => boolean;
    /** The page fills its window, with no override of its size. */
    fills?: boolean;
  } = {},
) {
  vi.useFakeTimers();
  let attached: ((target: TargetRef) => void) | undefined;
  let detached: ((target: TargetRef) => void) | undefined;
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const hub = new TabHub({ sessionId: "session", tabId: "tab-1" });
  hub.viewport = { w: 1441, h: 900, dpr: options.dpr ?? 1 };
  const newTab = (tab: string) => {
    const made = new TabHub({ sessionId: "session", tabId: tab });
    made.viewport = hub.viewport;
    return made;
  };
  const others: Record<string, TabHub> = {};
  const slots = { next: options.slot === undefined ? 1280 : options.slot, released: 0 };
  const encoders: {
    region: GrabRegion;
    events: VideoEncoderEvents;
    closed: boolean;
    paused: boolean;
  }[] = [];
  const jpegs: {
    region: GrabRegion;
    events: JpegGrabEvents;
    closed: boolean;
    paused: boolean;
  }[] = [];
  let navigation:
    ((session: string, event: FlatSessionEventMap["Page.frameNavigated"]) => void) | undefined;
  let screencastFrame:
    ((session: string, event: FlatSessionEventMap["Page.screencastFrame"]) => void) | undefined;
  const videoWrites: Buffer[] = [];
  const window = {
    pointer: vi.fn(async () => false),
    settle: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    place: vi.fn(async (_target: string, _left: number, _w: number, _h: number) => {
      calls.push({ method: "place window" });
      if (options.placeFails) throw new Error("no such window");
    }),
    keepOnTop: vi.fn(async () => {}),
    stepAside: vi.fn(
      async (_tab: string, _drawn?: boolean) => void calls.push({ method: "window aside" }),
    ),
    wake: vi.fn(async () => void calls.push({ method: "window drawn" })),
    restore: vi.fn(async (_tab: string) => {
      calls.push({ method: "restore window" });
    }),
  };
  const published: Down[] = [];
  const errors: unknown[] = [];
  const backlog = { value: false };
  const behind = { value: false };
  const sight = { seen: true };
  // What the page reports as its density: the browser zoom at a density of 1.
  const page = { density: options.dpr ?? 1, zoomLags: false };
  let documents = 0;
  const noZoom = { value: false };
  const controller = createScreencast({
    browser: {
      send: (async (_session: string, method: string, params?: Record<string, unknown>) => {
        calls.push({ method, ...(params ? { params } : {}) });
        if (method === "Page.captureScreenshot") return { data: "c2hvdA==" };
        return {};
      }) as never,
      onAttached: (callback: (target: TargetRef) => void) => void (attached = callback),
      onDetached: (callback: (target: TargetRef) => void) => void (detached = callback),
      onSessionEvent: ((method: string, callback: typeof navigation) => {
        if (method === "Page.frameNavigated") navigation = callback;
        if (method === "Page.screencastFrame")
          screencastFrame = callback as unknown as typeof screencastFrame;
        return () => {};
      }) as unknown as <K extends keyof FlatSessionEventMap>(
        method: K,
        callback: (sessionId: string, event: FlatSessionEventMap[K]) => void,
      ) => () => void,
    },
    hubFor: (tab) => (tab === "tab-1" ? hub : (others[tab] ??= newTab(tab))),
    ...(options.sharesWindow ? { sharesWindow: options.sharesWindow } : {}),
    ...(options.fills
      ? {
          nativeScreen: true,
          resizeWindow: async () => void calls.push({ method: "resize window" }),
        }
      : {}),
    publish: (message) => {
      published.push(message);
      if (message.t === "mode") calls.push({ method: `mode ${message.mode}` });
    },
    onError: (error) => errors.push(error),
    backlogged: () => backlog.value,
    behind: () => behind.value,
    seen: () => sight.seen,
    browserZoom: {
      set: async (_target, level) => {
        calls.push({ method: `press ${level}` });
        if (noZoom.value) throw new Error("Cannot zoom this page");
        if (!page.zoomLags) page.density = level;
      },
      drawn: async (_target, _frames, level) => {
        for (const own = documents; level !== undefined && page.density !== level;) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (own !== documents) throw new Error("The document is gone");
        }
      },
      notePlace: async () => void calls.push({ method: "note place" }),
      takePlace: async () => void calls.push({ method: "take place" }),
      wheelScale: (level) => level,
    },
    createVideoEncoder: () => ({
      write: (frame: Buffer) => void videoWrites.push(frame),
      close: () => {},
    }),
    grab: {
      window,
      acquire: () => {
        const left = slots.next;
        slots.next = null;
        return left;
      },
      release: () => {
        slots.released++;
        slots.next = 1280;
      },
      available: () => slots.next !== null,
      createJpeg: (region, events) => {
        const jpeg = { region, events, closed: false, paused: false };
        jpegs.push(jpeg);
        return {
          pause: () => void (jpeg.paused = true),
          resume: () => void (jpeg.paused = false),
          close: () => {
            jpeg.closed = true;
          },
        };
      },
      createEncoder: (_crf, region, events) => {
        const encoder = { region, events, closed: false, paused: false };
        encoders.push(encoder);
        return {
          write: () => {},
          pause: () => void (encoder.paused = true),
          resume: () => void (encoder.paused = false),
          close: () => {
            encoder.closed = true;
          },
        };
      },
    },
  });
  attached!({ targetId: "tab-1", sessionId: "cdp-1", type: "page" });
  const started = () => calls.filter(({ method }) => method === "Page.startScreencast").length;
  const metrics = () =>
    calls
      .filter(({ method }) => method === "Emulation.setDeviceMetricsOverride")
      .map((c) => c.params);
  return {
    calls,
    hub,
    others,
    page,
    noZoom,
    slots,
    encoders,
    jpegs,
    attach: (tab: string) => attached!({ targetId: tab, sessionId: `cdp-${tab}`, type: "page" }),
    detach: (tab = "tab-1") =>
      detached!({
        targetId: tab,
        sessionId: tab === "tab-1" ? "cdp-1" : `cdp-${tab}`,
        type: "page",
      }),
    /** A new document, which starts at 100% like every one. */
    navigate: () => {
      documents++;
      if (options.dpr !== undefined) page.density = 1;
      navigation?.("cdp-1", { frame: { id: "tab-1" } } as never);
    },
    cast: (data: string) =>
      screencastFrame?.("cdp-1", {
        sessionId: 1,
        data: Buffer.from(data).toString("base64"),
        metadata: { deviceWidth: 1441, deviceHeight: 900 },
      } as never),
    videoWrites,
    window,
    published,
    errors,
    backlog,
    behind,
    sight,
    controller,
    started,
    metrics,
  };
}

describe("screen grab", () => {
  afterEach(() => vi.useRealTimers());

  it("captures native menus for JPEG viewers and keeps capturing after navigation", async () => {
    const { controller, encoders, jpegs, started, published, backlog, navigate } = setup();
    await controller.handle({ ...PX, video: false });
    expect(started()).toBe(0);
    expect(encoders).toHaveLength(0);
    const jpeg = jpegs[0]!;
    jpeg.events.onFrame(Buffer.from("first"));
    expect(published.at(-1)).toMatchObject({
      t: "px",
      data: Buffer.from("first").toString("base64"),
    });
    backlog.value = true;
    jpeg.events.onFrame(Buffer.from("drop"));
    expect(published.at(-1)).toMatchObject({ data: Buffer.from("first").toString("base64") });
    backlog.value = false;
    navigate();
    jpeg.events.onFrame(Buffer.from("next page"));
    expect(published.at(-1)).toMatchObject({ data: Buffer.from("next page").toString("base64") });
    await controller.handle(DOM);
    expect(jpeg.closed).toBe(true);
    const count = published.length;
    jpeg.events.onFrame(Buffer.from("late"));
    expect(published).toHaveLength(count);
    controller.dispose();
  });

  it("releases the display and resumes CDP capture when JPEG capture fails", async () => {
    const { controller, jpegs, slots, started } = setup();
    await controller.handle({ ...PX, video: false });
    jpegs[0]!.events.onFailure(new Error("JPEG capture stopped"));
    await vi.advanceTimersByTimeAsync(0);
    expect(started()).toBe(1);
    expect(slots.released).toBe(1);
    controller.dispose();
  });

  it("reads the page off the display, in its slot, with no screencast", async () => {
    const { controller, window, encoders, started, published } = setup();
    await controller.handle(PX);
    expect(started()).toBe(0);
    // An odd side cannot be encoded, so the last column stays out of the picture.
    expect(window.place).toHaveBeenCalledWith("tab-1", 1280, 1440, 900, false);
    expect(encoders[0]!.region).toEqual({ left: 1280, width: 1440, height: 900 });
    expect(published).toContainEqual({ t: "mode", tab: "tab-1", mode: "px" });
    controller.dispose();
  });

  it("draws at a density of 1 so the page fills the window, and gives the real one back", async () => {
    const { controller, metrics, window, slots, jpegs } = setup({ dpr: 2 });
    await controller.handle({ ...PX, video: false });
    expect(metrics().at(-1)).toMatchObject({ width: 1441, height: 900, deviceScaleFactor: 1 });
    await controller.handle(DOM);
    expect(metrics().at(-1)).toMatchObject({ deviceScaleFactor: 2 });
    expect(window.restore).toHaveBeenCalledWith("tab-1");
    expect(slots.released).toBe(1);
    expect(jpegs[0]!.closed).toBe(true);
    controller.dispose();
  });

  it("never lays the page out narrow, and shows it only once it is back in shape", async () => {
    const { controller, calls } = setup({ dpr: 2 });
    await controller.handle({ ...PX, quality: "sharp" });
    const zoomed = calls.findIndex(({ method }) => method === "press 2");
    const widened = calls.findIndex(
      ({ method, params }) =>
        method === "Emulation.setDeviceMetricsOverride" && params?.width === 2882,
    );
    expect(widened).toBeLessThan(zoomed);

    calls.length = 0;
    await controller.handle(DOM);
    const order = calls
      .map(({ method, params }) =>
        method === "Emulation.setDeviceMetricsOverride"
          ? `metrics ${String(params?.width)}`
          : method,
      )
      .filter((step) => /^(press|metrics|mode|restore)/.test(step));
    expect(order.indexOf("press 1")).toBeLessThan(order.indexOf("metrics 1441"));
    expect(order.at(-1)).toBe("mode dom");
    expect(order).toContain("restore window");
    controller.dispose();
  });

  it("keeps a page that fills its window at its size while that is moved about", async () => {
    const { controller, calls } = setup({ dpr: 2, fills: true });
    const steps = () =>
      calls.flatMap(({ method, params }) =>
        method === "Emulation.setDeviceMetricsOverride"
          ? `size ${String(params?.width)}`
          : /^(press|place|restore|resize|note|take)|clear/.test(method)
            ? method
            : [],
      );
    await controller.handle({ ...PX, quality: "sharp" });
    expect(steps()).toEqual([
      ...["size 1441", "place window"],
      ...["note place", "size 2882", "press 2", "take place"],
    ]);
    calls.length = 0;
    await controller.handle(DOM);
    expect(steps()).toEqual([
      ...["note place", "press 1", "size 1441", "take place", "restore window"],
      ...["Emulation.clearDeviceMetricsOverride", "resize window"],
    ]);
    controller.dispose();
  });

  it("uses the screencast while the screen is full and moves over when a slot frees up", async () => {
    const { controller, slots, started, window, encoders } = setup({ slot: null });
    await controller.handle(PX);
    expect(started()).toBe(1);
    expect(window.place).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).not.toHaveBeenCalled();

    slots.next = 5120;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).toHaveBeenCalledWith("tab-1", 5120, 1440, 900, false);
    expect(encoders).toHaveLength(1);
    controller.dispose();
  });

  it("uses the screencast while a side panel takes some of the window", async () => {
    let shares = true;
    const { controller, window, started } = setup({ sharesWindow: () => shares });
    await controller.handle(PX);
    expect(window.place).not.toHaveBeenCalled();
    expect(started()).toBe(1);
    shares = false;
    await controller.handle(DOM);
    await controller.handle(PX);
    expect(window.place).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("falls back to the screencast when the window cannot be placed", async () => {
    const { controller, started, slots, errors } = setup({ placeFails: true });
    await controller.handle(PX);
    expect(started()).toBe(1);
    expect(slots.released).toBe(1);
    expect(errors).toHaveLength(1);
    // That lasts for this session, rather than retrying every check.
    await vi.advanceTimersByTimeAsync(TICK_MS * 4);
    expect(started()).toBe(1);
    controller.dispose();
  });

  it("falls back to the screencast when the grab dies, and leaves the display", async () => {
    const { controller, encoders, started, window, slots } = setup();
    await controller.handle(PX);
    encoders[0]!.events.onFailure(new Error("ffmpeg exited"));
    await vi.advanceTimersByTimeAsync(0);
    expect(started()).toBe(1);
    expect(window.restore).toHaveBeenCalled();
    expect(slots.released).toBe(1);
    controller.dispose();
  });

  it("goes on starting the picture when the page navigates meanwhile", async () => {
    const { controller, encoders, slots, navigate, published, page } = setup({ dpr: 2 });
    page.zoomLags = true;
    page.density = 1;
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(100);
    expect(encoders).toHaveLength(0);
    // The new page is zoomed itself, though the picture of the one before has not begun.
    page.zoomLags = false;
    navigate();
    await vi.advanceTimersByTimeAsync(100);
    await switching;
    expect(published.filter((message) => message.t === "mode")).toEqual([
      { t: "mode", tab: "tab-1", mode: "px" },
    ]);
    // One capture, and it shows the new page back at its zoom.
    expect(page.density).toBe(2);
    expect(encoders.filter((encoder) => !encoder.closed)).toHaveLength(1);
    const before = published.length;
    encoders.at(-1)!.events.onChunk(Buffer.from("key"), true);
    expect(published.slice(before).map((message) => message.t)).toEqual(["vid"]);
    await controller.handle(DOM);
    expect(encoders.filter((encoder) => !encoder.closed)).toEqual([]);
    expect(slots.released).toBe(1);
    controller.dispose();
  });

  it("keeps one capture when a crash reset overtakes a picture still starting", async () => {
    const { controller, jpegs, window, slots } = setup();
    let placed!: () => void;
    window.place.mockImplementationOnce(() => new Promise<void>((done) => (placed = done)));
    const first = controller.handle({ ...PX, video: false });
    await vi.advanceTimersByTimeAsync(0);
    controller.reset("tab-1");
    await vi.advanceTimersByTimeAsync(0);
    await controller.handle({ ...PX, video: false });
    placed();
    await vi.advanceTimersByTimeAsync(0);
    await first;
    expect(jpegs.filter((jpeg) => !jpeg.closed)).toHaveLength(1);
    expect(slots.next).toBeNull();
    await controller.handle(DOM);
    expect(jpegs.filter((jpeg) => !jpeg.closed)).toHaveLength(0);
    expect(slots.next).toBe(1280);
    controller.dispose();
  });

  it("leaves the window restored after a crash reset during the zoom", async () => {
    const { controller, window, page } = setup({ dpr: 2 });
    page.zoomLags = true;
    const order: string[] = [];
    window.place.mockImplementation(async () => void order.push("place"));
    window.restore.mockImplementation(async () => void order.push("restore"));
    void controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(100);
    controller.reset("tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(order.at(-1)).toBe("restore");
    controller.dispose();
  });

  it("still reads the display for other tabs after one closed while it was starting", async () => {
    const { controller, window, encoders, started, attach, detach } = setup();
    attach("tab-2");
    let failed!: (error: Error) => void;
    window.place.mockImplementationOnce(() => new Promise<void>((_, reject) => (failed = reject)));
    const closing = controller.handle(PX);
    await vi.advanceTimersByTimeAsync(0);
    detach();
    failed(new Error("No target with given id"));
    await closing;
    await controller.handle({ ...PX, tab: "tab-2" });
    expect(started()).toBe(0);
    expect(encoders).toHaveLength(1);
    controller.dispose();
  });

  describe("with several tabs", () => {
    const done = Promise.resolve();
    let shares = false;
    /** The first is in front, in a zoomed picture. */
    const pictured = async (options: Parameters<typeof setup>[0] = {}) => {
      shares = false;
      const made = setup({ dpr: 2, ...options });
      made.controller.front("tab-1");
      await made.controller.handle({ ...PX, quality: "sharp" });
      made.calls.length = 0;
      made.published.length = 0;
      made.window.restore.mockClear();
      const settle = () => vi.advanceTimersByTimeAsync(100);
      const modes = () =>
        made.published.flatMap((down) => (down.t === "mode" ? `${down.tab} ${down.mode}` : []));
      const running = () => made.encoders.filter(({ closed }) => !closed).length;
      return { ...made, settle, modes, running };
    };

    it("takes the picture along to the tab that comes to the front, and back", async () => {
      const { controller, window, attach, calls, modes, running, settle, hub } = await pictured();
      // A page opens it.
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      expect(modes()).toEqual(["tab-2 px"]);
      expect(window.place).toHaveBeenLastCalledWith("tab-2", 1280, 2882, 1800, true);
      expect(running()).toBe(1);
      // The first one's page has seen nothing.
      const steps = calls.map(({ method }) => method);
      expect(steps.slice(0, steps.indexOf("place window"))).not.toContain("press 1");
      expect(window.stepAside.mock.calls).toEqual([["tab-1", false]]);
      expect(window.restore).not.toHaveBeenCalled();
      expect(hub).toMatchObject({ mode: "px", pixelZoom: 2 });

      calls.length = 0;
      controller.front("tab-1");
      await settle();
      expect(modes()).toEqual(["tab-2 px", "tab-1 px"]);
      expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 2882, 1800, true);
      expect(calls.map(({ method }) => method)).not.toContain("press 2");
      expect(running()).toBe(1);
      controller.dispose();
    });

    it("goes on in the tab before when the one in the picture closes", async () => {
      const { controller, window, attach, detach, settle, running, slots, errors } =
        await pictured();
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      window.restore.mockRejectedValueOnce(new Error("Browser window not found"));
      detach("tab-2");
      controller.front("tab-1");
      await settle();
      expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 2882, 1800, true);
      expect(running()).toBe(1);
      expect(slots.next).toBeNull();
      expect(errors).toEqual([]);
      controller.dispose();
    });

    it("ends in the last of several tabs that come in a row", async () => {
      const { controller, window, attach, settle, running } = await pictured();
      for (const tab of ["tab-2", "tab-3", "tab-4"]) {
        attach(tab);
        controller.front(tab);
        await vi.advanceTimersByTimeAsync(1);
      }
      await settle();
      expect(window.place).toHaveBeenLastCalledWith("tab-4", 1280, 2882, 1800, true);
      expect(running()).toBe(1);
      controller.dispose();
    });

    it("keeps a window drawn that the side panel in front stands in", async () => {
      const { controller, window, attach, settle } = await pictured({ sharesWindow: () => shares });
      shares = true;
      attach("panel");
      controller.front("panel");
      await settle();
      expect(window.stepAside.mock.calls).toEqual([["tab-1", true]]);
      controller.dispose();
    });

    it("brings back the window of a tab that was left before its picture began", async () => {
      const { controller, window, attach, settle, others } = await pictured();
      attach("tab-2");
      others["tab-2"]!.viewport = null;
      controller.front("tab-2");
      await vi.advanceTimersByTimeAsync(1);
      controller.front("tab-1");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(window.place.mock.calls.every(([tab]) => tab === "tab-1")).toBe(true);
      expect(window.restore).not.toHaveBeenCalled();
      await controller.handle(DOM);
      await settle();
      expect(window.restore.mock.calls).toEqual([["tab-1"], ["tab-2"]]);
      controller.dispose();
    });

    it("has the tab in front wait for none behind it that does not get its size back", async () => {
      const { controller, window, attach, settle, modes } = await pictured();
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      window.restore.mockImplementation((tab) => (tab === "tab-1" ? new Promise(() => {}) : done));
      await controller.handle({ ...DOM, tab: "tab-2" });
      void controller.handle({ ...PX, tab: "tab-2", quality: "sharp" });
      await settle();
      expect(modes()).toEqual(["tab-2 px", "tab-2 dom", "tab-2 px"]);
      expect(window.place).toHaveBeenLastCalledWith("tab-2", 1280, 2882, 1800, true);
      controller.dispose();
    });

    it("says nothing of a picture that page mode was chosen over before it began", async () => {
      const { controller, attach, settle, modes, page } = await pictured();
      attach("tab-2");
      Object.assign(page, { zoomLags: true, density: 1 });
      controller.front("tab-2");
      await settle();
      const chosen = controller.handle({ ...DOM, tab: "tab-2" });
      page.density = 2;
      await settle();
      await chosen;
      expect(modes().sort()).toEqual(["tab-1 dom", "tab-2 dom"]);
      controller.dispose();
    });

    it("gives every tab its page's size back once page mode is chosen in one", async () => {
      const { controller, window, attach, settle, hub, modes, published, calls } = await pictured({
        fills: true,
      });
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      await controller.handle({ ...DOM, tab: "tab-2" });
      await settle();
      expect(modes()).toEqual(["tab-2 px", "tab-2 dom", "tab-1 dom"]);
      expect(window.restore.mock.calls).toEqual([["tab-2"], ["tab-1"]]);
      // One that draws nothing does not answer before.
      const steps = calls.map(({ method }) => method);
      expect(steps.lastIndexOf("window drawn")).toBeLessThan(steps.lastIndexOf("note place"));
      expect(hub).toMatchObject({ mode: "dom", pixelZoom: 1, pixelGrabbing: false });
      // Nobody looks at that one.
      expect(published.filter((down) => down.t === "resync" && down.tab === "tab-1")).toEqual([]);

      controller.front("tab-1");
      await settle();
      expect(modes()).toHaveLength(3);
      controller.dispose();
    });

    it("zooms a page that came while another tab was in front once its own is back", async () => {
      const { controller, attach, settle, navigate, page, calls, encoders } = await pictured();
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      navigate();
      calls.length = 0;
      await settle();
      expect(calls).toEqual([]);
      page.zoomLags = true;
      controller.front("tab-1");
      await settle();
      expect(calls.map(({ method }) => method)).toContain("press 2");
      expect(encoders.at(-1)!.paused).toBe(true);
      page.density = 2;
      await settle();
      expect(encoders.at(-1)!.paused).toBe(false);
      controller.dispose();
    });

    it("waits for a new tab's size, which would otherwise be set over the picture's", async () => {
      const { controller, attach, settle, window, others } = await pictured();
      attach("tab-2");
      const own = others["tab-2"]!;
      own.viewport = null;
      controller.front("tab-2");
      await settle();
      expect(window.place).toHaveBeenCalledTimes(1);
      own.viewport = { w: 1441, h: 900, dpr: 2 };
      controller.resized("tab-2");
      await settle();
      expect(window.place).toHaveBeenLastCalledWith("tab-2", 1280, 2882, 1800, true);
      controller.dispose();
    });

    it("casts the tab that is back at once where the display is not read", async () => {
      const { controller, attach, settle, published, calls, cast } = await pictured({ slot: null });
      cast("first");
      attach("tab-2");
      controller.front("tab-2");
      await settle();
      calls.length = 0;
      published.length = 0;
      controller.front("tab-1");
      await settle();
      expect(calls.map(({ method }) => method)).not.toContain("press 2");
      const shot = calls.find(({ method }) => method === "Page.captureScreenshot");
      // All of the zoomed page.
      expect(shot?.params).not.toHaveProperty("clip");
      expect(published).toContainEqual(expect.objectContaining({ t: "px", tab: "tab-1" }));
      controller.dispose();
    });
  });

  it("follows the viewer's size and keeps other windows off the picture", async () => {
    const { controller, hub, window, encoders } = setup();
    await controller.handle(PX);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.keepOnTop).toHaveBeenCalledWith("tab-1");
    expect(window.place).toHaveBeenCalledTimes(1);

    hub.viewport = { w: 1000, h: 700, dpr: 1 };
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 1000, 700, false);
    expect(encoders[0]!.closed).toBe(true);
    expect(encoders[1]!.region).toEqual({ left: 1280, width: 1000, height: 700 });
    controller.dispose();
  });

  it("reads the display no further while frames wait on their way to the viewer", async () => {
    const { controller, encoders, published, behind } = setup();
    await controller.handle(PX);
    const [encoder] = encoders;
    const chunk = Buffer.from([1]);
    encoder!.events.onChunk(chunk, true);
    expect(encoder!.paused).toBe(false);
    behind.value = true;
    encoder!.events.onChunk(chunk, false);
    expect(encoder!.paused).toBe(true);
    // One that was already on its way out still belongs to the stream.
    encoder!.events.onChunk(chunk, false);
    expect(published.filter((message) => message.t === "vid")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(encoder!.paused).toBe(true);
    behind.value = false;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(encoder!.paused).toBe(false);
    expect(encoders).toHaveLength(1);
    controller.dispose();
  });

  it("starts a new stream once a viewer that fell behind has caught up", async () => {
    const { controller, encoders, published, backlog } = setup();
    await controller.handle(PX);
    const sent = () => published.filter((message) => message.t === "vid").length;
    const chunk = Buffer.from([1]);

    encoders[0]!.events.onChunk(chunk, true);
    expect(sent()).toBe(1);
    backlog.value = true;
    encoders[0]!.events.onChunk(chunk, false);
    backlog.value = false;
    // Everything up to a new keyframe would decode wrongly, so none of it is sent.
    encoders[0]!.events.onChunk(chunk, false);
    expect(sent()).toBe(1);

    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(encoders[0]!.closed).toBe(true);
    encoders[1]!.events.onChunk(chunk, true);
    expect(sent()).toBe(2);
    controller.dispose();
  });

  it.each([
    ["video", true],
    ["JPEG", false],
  ] as const)("encodes no %s while nobody sees it, and keeps its place", async (_kind, video) => {
    const h = setup();
    await h.controller.handle({ ...PX, video });
    const encoders = () => (video ? h.encoders : h.jpegs);
    expect(encoders()).toHaveLength(1);
    const placed = h.window.place.mock.calls.length;

    h.sight.seen = false;
    h.controller.seenChanged();
    expect(encoders()[0]!.closed).toBe(true);
    // Neither the watch over the display nor a decoder asking for a keyframe starts it again.
    h.controller.requestKeyframe("tab-1");
    await vi.advanceTimersByTimeAsync(20 * TICK_MS);
    expect(encoders()).toHaveLength(1);
    expect(h.slots.released).toBe(0);
    expect(h.controller.modeFor("tab-1")).toBe("px");

    h.sight.seen = true;
    h.controller.seenChanged();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(encoders()).toHaveLength(2);
    expect(encoders()[1]!.closed).toBe(false);
    if (video) expect(h.window.place).toHaveBeenCalledTimes(placed);
    expect(h.slots.released).toBe(0);
  });

  it("starts a new stream for a viewer that joins a still page", async () => {
    const { controller, encoders } = setup();
    await controller.handle(PX);
    controller.requestKeyframe("tab-1");
    expect(encoders).toHaveLength(2);
    expect(encoders[0]!.closed).toBe(true);
    controller.dispose();
  });
  it("starts the picture only once the page shows its zoom", async () => {
    const { controller, encoders, published, page, window } = setup({ dpr: 2 });
    page.density = 1;
    page.zoomLags = true;
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(300);
    expect(window.place).toHaveBeenCalledWith("tab-1", 1280, 2882, 1800, true);
    expect(encoders).toHaveLength(0);
    expect(published.some((message) => message.t === "mode")).toBe(false);
    page.density = 2;
    await vi.advanceTimersByTimeAsync(20);
    await switching;
    expect(encoders).toHaveLength(1);
    expect(published).toContainEqual({ t: "mode", tab: "tab-1", mode: "px" });
    controller.dispose();
  });

  it("gives each pixel its own colour where the viewer decodes that and there are few", async () => {
    for (const [dpr, colourful] of [
      [1, true],
      [2, false],
    ] as const) {
      const { controller, encoders } = setup({ dpr });
      await controller.handle({ ...PX, fullColour: true });
      expect(encoders.at(-1)!.region.fullColour ?? false).toBe(colourful);
      // Its decoder failed on it after all.
      await controller.handle(PX);
      expect(encoders.at(-1)!.region).not.toHaveProperty("fullColour");
      controller.dispose();
    }
  });

  it.each([true, false])(
    "stops reading the display while a new page is at 100%, and goes on in the same stream (video: %s)",
    async (video) => {
      const { controller, encoders, jpegs, calls, navigate, page } = setup({ dpr: 2 });
      await controller.handle({ ...PX, quality: "sharp", video });
      // Only video is worth a zoom, so the other never waits.
      const [reader] = video ? encoders : jpegs;
      expect(reader!.paused).toBe(false);

      page.zoomLags = true;
      calls.length = 0;
      navigate();
      expect(reader!.paused).toBe(video);
      await vi.advanceTimersByTimeAsync(300);
      expect(reader!.paused).toBe(video);
      expect(calls.map(({ method }) => method).includes("press 2")).toBe(video);
      page.density = 2;
      await vi.advanceTimersByTimeAsync(20);
      expect(reader!.paused).toBe(false);
      expect(reader!.closed).toBe(false);
      expect([...encoders, ...jpegs]).toHaveLength(1);
      controller.dispose();
    },
  );

  it("zooms a new page again when the browser had not yet come to it", async () => {
    const { controller, encoders, navigate, page } = setup({ dpr: 2 });
    await controller.handle(PX);
    page.zoomLags = true;
    navigate();
    await vi.advanceTimersByTimeAsync(100);
    page.zoomLags = false;
    expect(encoders[0]!.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(page.density).toBe(2);
    expect(encoders).toMatchObject([{ paused: false, closed: false }]);
    controller.dispose();
  });

  it("starts over at 100% when a new page never shows its zoom", async () => {
    const { controller, encoders, navigate, page, hub, errors } = setup({ dpr: 2 });
    await controller.handle(PX);
    page.zoomLags = true;
    navigate();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(hub.pixelZoom).toBe(1);
    expect(encoders.at(-1)).toMatchObject({ paused: false, closed: false });
    expect(String(errors[0])).toContain("did not take effect");
    controller.dispose();
  });

  it("gives a page its size back even when the extension is gone", async () => {
    const { controller, metrics, noZoom } = setup({ dpr: 2 });
    await controller.handle(PX);
    expect(metrics().at(-1)).toMatchObject({ width: 2882, height: 1800 });
    noZoom.value = true;
    await controller.handle(DOM);
    expect(metrics().at(-1)).toMatchObject({ width: 1441, height: 900 });
    controller.dispose();
  });

  it("does not wait for a new page's old zoom once the person has chosen another quality", async () => {
    const { controller, encoders, navigate, page } = setup({ dpr: 3 });
    await controller.handle({ ...PX, quality: "sharp" });
    page.zoomLags = true;
    navigate();
    await vi.advanceTimersByTimeAsync(20);
    page.zoomLags = false;
    await controller.handle({ ...PX, quality: "balanced" });
    await vi.advanceTimersByTimeAsync(20);
    expect(page.density).toBe(2);
    expect(encoders.filter((encoder) => !encoder.closed && !encoder.paused)).toHaveLength(1);
    controller.dispose();
  });

  it("goes on at 100% where a page takes no zoom, and zooms the next one", async () => {
    const { controller, encoders, window, navigate, hub, noZoom } = setup({ dpr: 2 });
    await controller.handle({ ...PX, quality: "sharp" });
    noZoom.value = true;
    navigate();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(hub.pixelZoom).toBe(1);
    expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 1440, 900, false);
    expect(encoders.filter((encoder) => !encoder.closed && !encoder.paused)).toHaveLength(1);

    noZoom.value = false;
    navigate();
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(hub.pixelZoom).toBe(2);
    expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 2882, 1800, true);
    controller.dispose();
  });

  it("shows the new page once the zoom is back, even when the page stops changing", async () => {
    const { controller, published, navigate, page, cast } = setup({ slot: null, dpr: 2 });
    await controller.handle({ ...PX, quality: "sharp" });
    cast("old page");
    const pictures = () => published.filter((message) => message.t === "px").length;

    // The new page is at 100% and its zoom takes a while to come back.
    page.zoomLags = true;
    navigate();
    // Its only frame arrives while the picture is held, and is dropped.
    cast("new page at 100%");
    const before = pictures();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pictures()).toBe(before);
    page.density = 2;
    await vi.advanceTimersByTimeAsync(50);
    expect(pictures()).toBe(before + 1);
    controller.dispose();
  });

  it("keeps holding the picture for a second navigation while the first one's page goes", async () => {
    const { controller, navigate, page, cast, videoWrites } = setup({ slot: null, dpr: 2 });
    await controller.handle({ ...PX, quality: "sharp" });

    page.zoomLags = true;
    navigate();
    await vi.advanceTimersByTimeAsync(500);
    // Another page, while the first one still waits for its zoom.
    navigate();
    await vi.advanceTimersByTimeAsync(1_200);
    const written = videoWrites.length;
    cast("second page at 100%");
    await vi.advanceTimersByTimeAsync(100);
    expect(videoWrites.length).toBe(written);

    page.density = 2;
    await vi.advanceTimersByTimeAsync(500);
    cast("second page zoomed");
    await vi.advanceTimersByTimeAsync(500);
    expect(videoWrites.length).toBeGreaterThan(written);
    controller.dispose();
  });
});
