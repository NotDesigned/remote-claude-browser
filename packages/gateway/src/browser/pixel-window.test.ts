import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createGrabSlots, createPixelWindow, parseWindows, screenSlots } from "./pixel-window";

const line = (id: string, title: string | null, geometry: string): string =>
  `     ${id} ${title === null ? "(has no name)" : `"${title}"`}: ("c" "C")  ${geometry}  +0+0`;

function setup() {
  const at = (left: number) => ({ left, top: left, width: 1050, height: 980 });
  const bounds: Record<number, ReturnType<typeof at>> = { 7: at(20) };
  const state = { minimized: false };
  const listing = { current: [] as string[] };
  /** The window of each tab but the first, which is in 7. */
  const windows: Record<string, number> = {};
  const sendBrowser = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const windowId = (params.windowId ?? windows[params.targetId as string] ?? 7) as number;
    const own = bounds[windowId]!;
    if (method.startsWith("Browser.set") && state.minimized)
      throw new Error("Restore window to normal state before setting content size");
    if (method === "Browser.getWindowForTarget") return { windowId, bounds: { ...own } };
    if (method === "Browser.setContentsSize") {
      own.width = params.width as number;
      own.height = (params.height as number) + 87;
    }
    if (method === "Browser.getWindowBounds")
      return { bounds: { ...own, windowState: state.minimized ? "minimized" : "normal" } };
    return {};
  });
  const raiseWindow = vi.fn(async () => {});
  const input = vi.fn(async (_args: string[]) => {});
  const windowType = vi.fn(async () => "_NET_WM_WINDOW_TYPE_MENU");
  const listWindows = vi.fn(async () => listing.current.join("\n"));
  const onMenu = vi.fn();
  const tabs = () => ["t", ...Object.keys(windows)];
  const moveOut = vi.fn(async (tab: string, { left }: { left: number }) => {
    windows[tab] = 8;
    bounds[8] = at(left);
    return true;
  });
  const extension = { current: { moveOut } as { moveOut: typeof moveOut } | undefined };
  const windowIds = new Map([["t", 7]]);
  const minimizeWindow = vi.fn(async (_id: string, minimized: boolean) => {
    if (minimized) state.minimized = true;
    // Chromium hears of it a moment later.
    else setTimeout(() => (state.minimized = false), 15);
  });
  const onError = vi.fn();
  const window = createPixelWindow({
    sendBrowser,
    tabs,
    windowIds,
    extension: () => extension.current,
    onError,
    minimizeWindow,
    raiseWindow,
    input,
    windowType,
    listWindows,
    onMenu,
    sleep: (ms) => (state.minimized ? delay(ms) : Promise.resolve()),
  });
  return {
    ...{ sendBrowser, raiseWindow, window, listing, listWindows, input, windowType, onMenu },
    ...{ windows, windowIds, moveOut, extension, minimizeWindow, onError },
  };
}

const OWN = line("0x200006", "Claude - Google Chrome", "1800x1287+1280+-87");

describe("parseWindows", () => {
  it("reads named, unnamed and off-screen windows in order", () => {
    const parsed = parseWindows(
      [line("0x1", 'a "b" - Google Chrome', "10x20+-3+-4"), line("0x2", null, "1x1+0+0")].join(
        "\n",
      ),
    );
    expect(parsed).toEqual([
      { id: "0x1", title: 'a "b" - Google Chrome', x: -3, y: -4, width: 10, height: 20 },
      { id: "0x2", title: null, x: 0, y: 0, width: 1, height: 1 },
    ]);
  });
});

describe("createGrabSlots", () => {
  it("gives each client its own strip of its display until they run out", () => {
    const slots = createGrabSlots(2);
    expect(slots.acquire("a", ":1")).toBe(1280);
    expect(slots.acquire("a", ":1")).toBeNull();
    expect(slots.acquire("b", ":1")).toBe(5120);
    expect(slots.available(":1")).toBe(false);
    expect(slots.acquire("c", ":1")).toBeNull();
    slots.release("a");
    expect(slots.acquire("c", ":1")).toBe(1280);
  });

  it("counts slots per display, and pictures across all of them", () => {
    const slots = createGrabSlots(1, 3);
    expect(slots.acquire("a", ":1")).toBe(1280);
    expect(slots.available(":1")).toBe(false);
    expect(slots.acquire("b", ":1")).toBeNull();
    expect(slots.acquire("b", ":2")).toBe(1280);
    expect(slots.acquire("c", ":3")).toBe(1280);
    expect(slots.available(":4")).toBe(false);
    expect(slots.acquire("d", ":4")).toBeNull();
    slots.release("b");
    expect(slots.acquire("d", ":4")).toBe(1280);
  });
});

describe("screenSlots", () => {
  it("fits 3840-pixel slots after the 1280-pixel window strip", () => {
    expect(screenSlots("5120x2880x24")).toBe(1);
    expect(screenSlots("8960x2880x24")).toBe(2);
    expect(screenSlots("12800x2880x24")).toBe(3);
    expect(screenSlots("5119x2880x24")).toBe(0);
    expect(screenSlots("12800x1440x24")).toBe(0);
    expect(screenSlots("not a size")).toBe(0);
  });
});

describe("createPixelWindow", () => {
  const pointer = (kind: "move" | "down" | "up" | "wheel", dy = 0) =>
    ({
      t: "ptr",
      tab: "t",
      kind,
      nodeId: -1,
      rx: 0,
      ry: 0,
      vx: 100,
      vy: 200,
      buttons: kind === "down" ? 1 : 0,
      mods: 0,
      dy,
    }) as const;

  it("scrolls and selects a native menu, retaining small touch deltas", async () => {
    const { window, listing, input } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
    expect(await window.pointer(pointer("up"))).toBe(false);
    await window.pointer(pointer("wheel", 20));
    await window.pointer(pointer("wheel", 25));
    expect(input.mock.calls.at(-1)?.[0]).toEqual([
      "mousemove",
      "1380",
      "200",
      "click",
      "--repeat",
      "1",
      "--delay",
      "0",
      "5",
    ]);
    await window.pointer(pointer("down"));
    listing.current = [OWN];
    expect(await window.pointer(pointer("up"))).toBe(true);
    expect(input.mock.calls.at(-1)?.[0]).toEqual(["mousemove", "1380", "200", "mouseup", "1"]);
    expect(await window.pointer(pointer("wheel", 40))).toBe(false);
    await window.restore("t");
    expect(await window.pointer(pointer("down"))).toBe(false);
  });

  it("leaves other sessions' menus and native tooltips outside its input path", async () => {
    const { window, listing, input, windowType } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    listing.current = [line("0x9", null, "300x600+5120+80"), OWN];
    expect(await window.pointer(pointer("wheel", 40))).toBe(false);
    listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
    windowType.mockResolvedValue("_NET_WM_WINDOW_TYPE_TOOLTIP");
    expect(await window.pointer(pointer("down"))).toBe(false);
    expect(input).not.toHaveBeenCalled();
  });
  it("takes a menu that closed while it was looked at for none", async () => {
    const { window, listing, windowType } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
    windowType.mockRejectedValue(new Error("BadWindow"));
    expect(await window.pointer(pointer("down"))).toBe(false);
  });

  it("looks for a menu before each press, and not for each move of a hand", async () => {
    const { window, listing, listWindows } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    listWindows.mockClear();
    for (let move = 0; move < 10; move++) expect(await window.pointer(pointer("move"))).toBe(false);
    expect(listWindows).toHaveBeenCalledTimes(1);
    listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
    expect(await window.pointer(pointer("down"))).toBe(true);
    expect(await window.pointer(pointer("up"))).toBe(true);
    // The menu is known from the press on: the pointer moves over it.
    expect(await window.pointer(pointer("move"))).toBe(true);
    expect(listWindows).toHaveBeenCalledTimes(2);
  });

  it("does not look for a menu before a wheel when the regular look has just found none", async () => {
    vi.useFakeTimers({ now: 10_000 });
    try {
      const { window, listing, listWindows } = setup();
      listing.current = [OWN];
      await window.place("t", 1280, 1800, 1200);
      await window.keepOnTop("t");
      listWindows.mockClear();
      for (let wheel = 0; wheel < 10; wheel++)
        expect(await window.pointer(pointer("wheel", 40))).toBe(false);
      expect(listWindows).not.toHaveBeenCalled();

      // A press may open one, and the regular look has not come round yet.
      expect(await window.pointer(pointer("down"))).toBe(false);
      expect(await window.pointer(pointer("up"))).toBe(false);
      listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
      expect(await window.pointer(pointer("wheel", 40))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when a menu opens over the page and when it closes", async () => {
    const { window, listing, onMenu, windowType } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    await window.keepOnTop("t");
    expect(onMenu).not.toHaveBeenCalled();
    listing.current = [line("0x9", null, "300x600+1350+80"), OWN];
    windowType.mockResolvedValue("_NET_WM_WINDOW_TYPE_TOOLTIP");
    await window.keepOnTop("t");
    expect(onMenu).not.toHaveBeenCalled();
    windowType.mockResolvedValue("_NET_WM_WINDOW_TYPE_MENU");
    await window.keepOnTop("t");
    await window.keepOnTop("t");
    listing.current = [OWN];
    await window.keepOnTop("t");
    expect(onMenu.mock.calls).toEqual([
      ["t", true],
      ["t", false],
    ]);
  });

  it("hides the browser's own bars above the screen and raises the window", async () => {
    const { window, sendBrowser, raiseWindow, listing } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    expect(sendBrowser).toHaveBeenCalledWith("Browser.setContentsSize", {
      windowId: 7,
      width: 1800,
      height: 1200,
    });
    expect(sendBrowser).toHaveBeenCalledWith("Browser.setWindowBounds", {
      windowId: 7,
      bounds: { left: 1280, top: -87 },
    });
    expect(raiseWindow).toHaveBeenCalledWith("0x200006");
  });

  it("leaves Chromium's zoom bubble room beside a zoomed page", async () => {
    const { window, sendBrowser, raiseWindow, listing } = setup();
    listing.current = [line("0x200006", "Claude - Google Chrome", "2500x1287+1280+-87")];
    await window.place("t", 1280, 1800, 1200, true);
    expect(sendBrowser).toHaveBeenCalledWith("Browser.setContentsSize", {
      windowId: 7,
      width: 2500,
      height: 1200,
    });
    raiseWindow.mockClear();
    // That room is no part of the picture, and another window may lie over it.
    listing.current = [
      line("0x9", "Other - Google Chrome", "1500x1287+3100+-87"),
      ...listing.current,
    ];
    await window.keepOnTop("t");
    expect(raiseWindow).not.toHaveBeenCalled();
  });

  it("fails when the window never reaches the corner, so the caller can fall back", async () => {
    const { window, listing } = setup();
    listing.current = [line("0x200006", "Claude - Google Chrome", "1800x1287+20+20")];
    await expect(window.place("t", 1280, 1800, 1200)).rejects.toThrow("not found on the display");
  });

  it("raises over another client's window but leaves its own popups alone", async () => {
    const { window, raiseWindow, listing } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    raiseWindow.mockClear();

    listing.current = [line("0x9", null, "300x200+50+50"), OWN];
    await window.keepOnTop("t");
    expect(raiseWindow).not.toHaveBeenCalled();

    listing.current = [line("0x9", "Other - Google Chrome", "3000x200+3200+0"), OWN];
    await window.keepOnTop("t");
    expect(raiseWindow).not.toHaveBeenCalled();

    listing.current = [line("0x9", "Other - Google Chrome", "1050x980+1000+30"), OWN];
    await window.keepOnTop("t");
    expect(raiseWindow).toHaveBeenCalledWith("0x200006");
  });

  it("returns a window whose picture ended while it was still being placed", async () => {
    const { window, sendBrowser, listing } = setup();
    listing.current = [OWN];
    const placing = window.place("t", 1280, 1800, 1200);
    const restoring = window.restore("t");
    await Promise.all([placing, restoring]);
    expect(sendBrowser).toHaveBeenLastCalledWith("Browser.setWindowBounds", {
      windowId: 7,
      bounds: { left: 20, top: 20, width: 1050, height: 980 },
    });
  });

  describe("a tab that a page opened, in that page's window", () => {
    type Calls = { mock: { calls: [string, Record<string, unknown>][] } };
    /** What was done to a window, in this order. */
    const done = ({ mock }: Calls, windowId: number) =>
      mock.calls.flatMap(([method, params]) =>
        params.windowId !== windowId || method === "Browser.getWindowBounds"
          ? []
          : [params.bounds ?? [params.width, params.height]],
      );
    const ASIDE = { left: 0, top: 2880 };

    it("gets a window of its own before it is sized, when the other one's picture is there", async () => {
      const { window, sendBrowser, listing, windows, moveOut } = setup();
      listing.current = [OWN];
      await window.place("t", 1280, 1800, 1200);
      windows.popup = 7;
      sendBrowser.mockClear();
      void window.settle("popup");
      await window.resize("popup", 900, 600);
      expect(moveOut.mock.calls).toEqual([
        ["popup", { left: 5, top: 2390, width: 1050, height: 980 }],
      ]);
      // Nor does it cover another client's picture at that size.
      expect(done(sendBrowser, 8)).toEqual([ASIDE, [900, 600]]);
      expect(done(sendBrowser, 7)).toEqual([]);
      // Left before its picture began, it goes where windows are in page mode.
      await window.restore("popup");
      expect(done(sendBrowser, 8).at(-1)).toEqual({ left: 5, top: 5 });
    });

    it("stays there in page mode, until its own picture is wanted", async () => {
      const { window, sendBrowser, listing, windows, moveOut } = setup();
      windows.popup = 7;
      await window.settle("popup");
      await window.resize("popup", 900, 600);
      expect(moveOut).not.toHaveBeenCalled();
      listing.current = [OWN];
      await window.place("popup", 1280, 1800, 1200);
      expect(moveOut).toHaveBeenCalledTimes(1);
      expect(done(sendBrowser, 7)).toEqual([[900, 600]]);
      await window.restore("popup");
      expect(done(sendBrowser, 8)).toEqual([
        ASIDE,
        [1800, 1200],
        { left: 1280, top: -87 },
        { left: 5, top: 5, width: 900, height: 687 },
      ]);
    });

    it("leaves another session's window before it is sized, in page mode too", async () => {
      const { window, sendBrowser, windows, windowIds } = setup();
      windowIds.set("theirs", 7);
      windows.popup = 7;
      await window.settle("popup");
      await window.resize("popup", 900, 600);
      await window.resize("popup", 800, 600);
      expect(done(sendBrowser, 7)).toEqual([]);
      expect(done(sendBrowser, 8)).toEqual([{ left: 5, top: 5 }, [900, 600], [800, 600]]);
    });

    it("is sized where it is if it cannot be moved", async () => {
      const { window, sendBrowser, windowIds, moveOut, onError } = setup();
      windowIds.set("theirs", 7);
      moveOut.mockRejectedValue(new Error("no answer"));
      await window.settle("t");
      await window.resize("t", 900, 600);
      expect(done(sendBrowser, 7)).toEqual([[900, 600]]);
      expect(onError).toHaveBeenCalledOnce();
    });

    it("stays with its tab group, whose window keeps the size of the picture before it", async () => {
      const { window, sendBrowser, listing, windows, moveOut, onError } = setup();
      moveOut.mockResolvedValue(false);
      listing.current = [OWN];
      await window.place("t", 1280, 1800, 1200);
      windows.work = 7;
      sendBrowser.mockClear();
      await window.settle("work");
      await window.resize("work", 900, 600);
      expect(done(sendBrowser, 7)).toEqual([]);
      await window.resize("t", 900, 600);
      await window.stepAside("t");
      await window.resize("work", 800, 600);
      expect(done(sendBrowser, 7)).toEqual([[900, 600], ASIDE, [800, 600]]);
      expect(onError).not.toHaveBeenCalled();
    });

    it("keeps the window of its group in the picture as the tab before leaves it late", async () => {
      const { window, sendBrowser, listing, windows, moveOut } = setup();
      moveOut.mockResolvedValue(false);
      listing.current = [OWN];
      await window.place("t", 1280, 1800, 1200);
      windows.work = 7;
      await window.settle("work");
      await window.stepAside("t");
      await window.place("work", 1280, 1800, 1200);
      await window.restore("work");
      await window.place("work", 1280, 1800, 1200);
      await window.restore("t");
      expect(done(sendBrowser, 7).at(-1)).toEqual({ left: 1280, top: -87 });
    });

    it("is found where Claude has taken it, to the window of its group", async () => {
      const { window, sendBrowser, listing, windows, moveOut, minimizeWindow } = setup();
      listing.current = [OWN];
      await window.place("t", 1280, 1800, 1200);
      windows.work = 7;
      await window.settle("work");
      expect(windows.work).toBe(8);
      windows.work = 7;
      moveOut.mockResolvedValue(false);
      sendBrowser.mockClear();
      await window.resize("work", 900, 600);
      expect(done(sendBrowser, 7)).toEqual([]);
      await window.stepAside("t");
      await window.place("work", 1280, 1800, 1200);
      expect(done(sendBrowser, 7).at(-1)).toEqual({ left: 1280, top: -87 });
      expect(done(sendBrowser, 8)).toEqual([]);
      expect(minimizeWindow).not.toHaveBeenCalled();
    });

    it("takes its window along when it closes", async () => {
      const { window, sendBrowser, listing, windows } = setup();
      listing.current = [OWN];
      windows.popup = 7;
      await window.place("popup", 1280, 1800, 1200);
      delete windows.popup;
      sendBrowser.mockClear();
      await window.restore("popup");
      expect(sendBrowser).not.toHaveBeenCalled();
    });

    it("brings the window back to its first place where they cannot be parted", async () => {
      const { window, sendBrowser, listing, windows, extension, minimizeWindow } = setup();
      extension.current = undefined;
      listing.current = [OWN];
      await window.settle("t");
      await window.place("t", 1280, 1800, 1200);
      windows.popup = 7;
      await window.settle("popup");
      await window.stepAside("t");
      expect(done(sendBrowser, 7).at(-1)).toEqual(ASIDE);
      await window.place("popup", 1280, 1800, 1200);
      expect(minimizeWindow).not.toHaveBeenCalled();
      delete windows.popup;
      await window.restore("popup");
      expect(done(sendBrowser, 7).at(-1)).toEqual({ left: 20, top: 20, width: 1050, height: 980 });
    });
  });

  it("takes the size of a picture where it covers no other", async () => {
    const { window, sendBrowser, listing } = setup();
    listing.current = [OWN];
    await window.place("t", 1280, 1800, 1200);
    const steps = sendBrowser.mock.calls.map(([, params]) =>
      JSON.stringify(params.bounds ?? params),
    );
    const aside = steps.indexOf('{"left":0,"top":2880}');
    expect(aside).toBeGreaterThanOrEqual(0);
    expect(aside).toBeLessThan(steps.findIndex((step) => step.includes('"width":1800')));
    // Another size of it is seen by the one who looks, and by nobody else.
    sendBrowser.mockClear();
    listing.current = [line("0x200006", "Claude - Google Chrome", "900x687+1280+-87")];
    await window.place("t", 1280, 900, 600);
    expect(sendBrowser.mock.calls.map(([, { bounds }]) => bounds)).not.toContainEqual({
      left: 0,
      top: 2880,
    });
  });

  it("is not drawn while it stands aside, unless something in it is looked at", async () => {
    const { window, listing, minimizeWindow } = setup();
    const { calls } = minimizeWindow.mock;
    listing.current = [OWN];
    await window.stepAside("t");
    await window.place("t", 1280, 1800, 1200);
    await window.stepAside("t", true);
    await window.wake("t");
    expect(calls).toEqual([]);
    await window.stepAside("t");
    await window.stepAside("t");
    expect(calls.splice(0)).toEqual([["0x200006", true]]);
    await window.place("t", 1280, 1800, 1200);
    expect(calls.splice(0)).toEqual([["0x200006", false]]);
    await window.stepAside("t");
    await window.wake("t");
    await window.restore("t");
    expect(calls.splice(0)).toEqual([
      ["0x200006", true],
      ["0x200006", false],
    ]);
    await window.place("t", 1280, 1800, 1200);
    await window.stepAside("t");
    await window.restore("t");
    expect(calls).toHaveLength(2);
  });

  it("returns the window to where it was, keeping the first position across resizes", async () => {
    const { window, sendBrowser, listing } = setup();
    listing.current = [OWN, line("0x200006", "Claude - Google Chrome", "900x687+1280+-87")];
    await window.place("t", 1280, 1800, 1200);
    await window.place("t", 1280, 900, 600);
    await window.restore("t");
    expect(sendBrowser).toHaveBeenLastCalledWith("Browser.setWindowBounds", {
      windowId: 7,
      bounds: { left: 20, top: 20, width: 1050, height: 980 },
    });
  });
});
