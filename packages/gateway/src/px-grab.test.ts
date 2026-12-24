import type { Down } from "@mirror/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FlatSessionEventMap } from "./browser/launch";
import { TabHub } from "./hub/tabhub";
import { ZOOM_BUBBLE_MS, createScreencast } from "./px";
import type { GrabRegion, VideoEncoderEvents, JpegGrabEvents } from "./px-video";
import type { TargetRef } from "./types";

const PX = { t: "mode", tab: "tab-1", mode: "px", quality: "smooth", video: true } as const;
const DOM = { t: "mode", tab: "tab-1", mode: "dom" } as const;
const TICK_MS = 250;

function setup(
  options: {
    slot?: number | null;
    placeFails?: boolean;
    dpr?: number;
    firstFrameTimeoutMs?: number;
    sharesWindow?: () => boolean;
  } = {},
) {
  vi.useFakeTimers();
  let attached: ((target: TargetRef) => void) | undefined;
  let detached: ((target: TargetRef) => void) | undefined;
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const hub = new TabHub({ sessionId: "session", tabId: "tab-1" });
  hub.viewport = { w: 1441, h: 900, dpr: options.dpr ?? 1 };
  const slots = { next: options.slot === undefined ? 1280 : options.slot, released: 0 };
  const encoders: {
    region: GrabRegion;
    events: VideoEncoderEvents;
    closed: boolean;
    paused: boolean;
  }[] = [];
  const jpegs: { region: GrabRegion; events: JpegGrabEvents; closed: boolean }[] = [];
  let navigation:
    ((session: string, event: FlatSessionEventMap["Page.frameNavigated"]) => void) | undefined;
  let screencastFrame:
    ((session: string, event: FlatSessionEventMap["Page.screencastFrame"]) => void) | undefined;
  const videoWrites: Buffer[] = [];
  const window = {
    pointer: vi.fn(async () => false),
    place: vi.fn(async (_target: string, _left: number, _w: number, _h: number) => {
      if (options.placeFails) throw new Error("no such window");
    }),
    keepOnTop: vi.fn(async () => {}),
    restore: vi.fn(async () => {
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
  const controller = createScreencast({
    browser: {
      send: (async (_session: string, method: string, params?: Record<string, unknown>) => {
        calls.push({ method, ...(params ? { params } : {}) });
        if (method === "Runtime.evaluate") return { result: { value: page.density } };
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
    hubFor: () => hub,
    ...(options.sharesWindow ? { sharesWindow: options.sharesWindow } : {}),
    ...(options.firstFrameTimeoutMs === undefined
      ? {}
      : { firstFrameTimeoutMs: options.firstFrameTimeoutMs }),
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
        if (!page.zoomLags) page.density = level;
      },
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
        const jpeg = { region, events, closed: false };
        jpegs.push(jpeg);
        return {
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
    page,
    slots,
    encoders,
    jpegs,
    attach: (tab: string) => attached!({ targetId: tab, sessionId: `cdp-${tab}`, type: "page" }),
    detach: () => detached!({ targetId: "tab-1", sessionId: "cdp-1", type: "page" }),
    navigate: () => navigation?.("cdp-1", { frame: { id: "tab-1" } } as never),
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
    expect(window.place).toHaveBeenCalledWith("tab-1", 1280, 1440, 900);
    expect(encoders[0]!.region).toEqual({ left: 1280, width: 1440, height: 900 });
    expect(published).toContainEqual({ t: "mode", tab: "tab-1", mode: "px" });
    controller.dispose();
  });

  it("draws at a density of 1 so the page fills the window, and gives the real one back", async () => {
    const { controller, metrics, window, slots, encoders } = setup({ dpr: 2 });
    await controller.handle(PX);
    expect(metrics().at(-1)).toMatchObject({ width: 1441, height: 900, deviceScaleFactor: 1 });
    await controller.handle(DOM);
    expect(metrics().at(-1)).toMatchObject({ deviceScaleFactor: 2 });
    expect(window.restore).toHaveBeenCalledWith("tab-1");
    expect(slots.released).toBe(1);
    expect(encoders[0]!.closed).toBe(true);
    controller.dispose();
  });

  it("never lays the page out narrow, and shows it only once it is back in shape", async () => {
    const { controller, calls } = setup({ dpr: 2 });
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS);
    await switching;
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

  it("uses the screencast while the screen is full and moves over when a slot frees up", async () => {
    const { controller, slots, started, window, encoders } = setup({ slot: null });
    await controller.handle(PX);
    expect(started()).toBe(1);
    expect(window.place).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).not.toHaveBeenCalled();

    slots.next = 5120;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).toHaveBeenCalledWith("tab-1", 5120, 1440, 900);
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
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS - 100);
    page.density = 1;
    navigate();
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS * 3);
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

  it("follows the viewer's size and keeps other windows off the picture", async () => {
    const { controller, hub, window, encoders } = setup();
    await controller.handle(PX);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.keepOnTop).toHaveBeenCalledWith("tab-1");
    expect(window.place).toHaveBeenCalledTimes(1);

    hub.viewport = { w: 1000, h: 700, dpr: 1 };
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(window.place).toHaveBeenLastCalledWith("tab-1", 1280, 1000, 700);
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
  it("starts the picture only once Chromium's zoom bubble has gone", async () => {
    const { controller, encoders, published } = setup({ dpr: 2 });
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS - 100);
    expect(encoders).toHaveLength(0);
    expect(published.some((message) => message.t === "mode")).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await switching;
    expect(encoders).toHaveLength(1);
    expect(published).toContainEqual({ t: "mode", tab: "tab-1", mode: "px" });
    controller.dispose();
  });

  it("starts at once when the zoom does not change", async () => {
    const { controller, encoders } = setup({ dpr: 1 });
    await controller.handle(PX);
    expect(encoders).toHaveLength(1);
    controller.dispose();
  });

  it("holds the picture while a new page is at 100% and the bubble is up, then starts again", async () => {
    const { controller, encoders, published, calls, navigate, page } = setup({ dpr: 2 });
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS);
    await switching;
    const first = encoders[0]!;
    const chunks = () => published.filter((message) => message.t === "vid").length;
    first.events.onChunk(Buffer.from("key"), true);
    expect(chunks()).toBe(1);

    // A new document starts at 100%, and stays so until the zoom is set again.
    page.density = 1;
    navigate();
    first.events.onChunk(Buffer.from("at 100%"), false);
    expect(chunks()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map(({ method }) => method)).toContain("press 2");
    first.events.onChunk(Buffer.from("bubble"), false);
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS - TICK_MS);
    expect(chunks()).toBe(1);
    expect(encoders).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    // A new stream, which begins with a keyframe.
    expect(encoders.length).toBeGreaterThan(1);
    expect(first.closed).toBe(true);
    encoders.at(-1)!.events.onChunk(Buffer.from("key"), true);
    expect(chunks()).toBe(2);
    controller.dispose();
  });

  it("shows the new page once the zoom is back, even when the page stops changing", async () => {
    const { controller, published, navigate, page, cast, calls } = setup({
      slot: null,
      dpr: 2,
      firstFrameTimeoutMs: 500,
    });
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS);
    await switching;
    cast("old page");
    const captures = () => calls.filter(({ method }) => method === "Page.captureScreenshot").length;
    const pictures = () => published.filter((message) => message.t === "px").length;

    // The new page is at 100% and its zoom takes a while to come back.
    page.density = 1;
    page.zoomLags = true;
    navigate();
    // Its only frame arrives while the picture is held, and is dropped.
    cast("new page at 100%");
    const before = pictures();
    const capturedBefore = captures();
    // The first-frame capture comes while the picture is held.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(captures()).toBeGreaterThan(capturedBefore);
    expect(pictures()).toBe(before);
    page.density = 2;
    // Held then, it tries again rather than giving up, and the new page shows.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pictures()).toBeGreaterThan(before);
    controller.dispose();
  });

  it("keeps holding the picture for a second navigation while the first one's zoom check ends", async () => {
    const { controller, navigate, page, cast, videoWrites } = setup({ slot: null, dpr: 2 });
    const switching = controller.handle({ ...PX, quality: "sharp" });
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS);
    await switching;

    page.density = 1;
    page.zoomLags = true;
    navigate();
    await vi.advanceTimersByTimeAsync(500);
    // Another page, while the first one's check is still waiting for the zoom.
    navigate();
    // The first check gives up; the second has not put the zoom back yet.
    await vi.advanceTimersByTimeAsync(1_200);
    const written = videoWrites.length;
    cast("second page at 100%");
    await vi.advanceTimersByTimeAsync(100);
    expect(videoWrites.length).toBe(written);

    page.density = 2;
    await vi.advanceTimersByTimeAsync(ZOOM_BUBBLE_MS + 500);
    cast("second page zoomed");
    await vi.advanceTimersByTimeAsync(500);
    expect(videoWrites.length).toBeGreaterThan(written);
    controller.dispose();
  });
});
