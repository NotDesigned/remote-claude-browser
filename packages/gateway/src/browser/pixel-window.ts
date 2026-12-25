/**
 * Sizes a client's browser windows, and puts one where the screen grab reads it.
 *
 * Copying frames out of Chromium slows the page down, while reading the X display does not. That
 * needs the page to really be on the display: the window takes the picture's size, with its tab strip
 * and address bar above the screen. One Chromium process uses one display, so the screen is one wide
 * strip: ordinary windows open at its left, and each picture has its own slot to the right of them.
 * The screen's width (XVFB_SCREEN) sets how many slots each display has.
 */
import { execFile } from "node:child_process";
import type { Up } from "@mirror/protocol";
import { DEFAULT_SCREEN, type DisplayEnvironment } from "./display";
import type { Extension } from "./extension";

const LOCATE_TIMEOUT_MS = 1_000;
const LOCATE_POLL_MS = 25;
const WAKE_TIMEOUT_MS = 1_000;
const WAKE_POLL_MS = 5;
/** Moves go by what was seen this recently; a press looks again. */
const MENU_SEEN_MS = 200;
/**
 * A wheel goes by what the regular look for a covered window saw, unless a press came after it:
 * a press is what opens a menu. A look takes a process, and it held up every wheel of a scroll.
 */
const MENU_CHECKED_MS = 1_000;
/** Ordinary windows open in this strip at the screen's left; the picture slots follow it. */
const OPEN_WINDOW_AREA = 1280;
const SLOT_SIDE = 3840;
/**
 * How much wider than a zoomed page its window is. When its zoom changes Chromium shows a bubble
 * ("150%  -  +  Reset") for a second, in the window, under the right end of the address bar: with
 * this it opens beside the picture. It reaches 574 pixels in from the window's right edge.
 */
const ZOOM_BUBBLE_ROOM = 700;
/** Every pixel of the screen takes four bytes whether used or not, so it is no taller than needed. */
export const GRAB_MAX_HEIGHT = 2880;
/** Pictures read off the displays at once, all displays together: each one runs an encoder. */
const GRABS_AT_ONCE = 3;

/**
 * Picture slots a screen of this size (Xvfb's WxHxD) has room for. Xvfb keeps its whole
 * framebuffer resident from the start, and a slot is 3840x2880, about 42 MiB, on every display.
 */
export function screenSlots(screen: string = process.env.XVFB_SCREEN || DEFAULT_SCREEN): number {
  const found = /^(\d+)x(\d+)(?:x\d+)?$/.exec(screen.trim());
  if (!found || Number(found[2]) < GRAB_MAX_HEIGHT) return 0;
  return Math.max(0, Math.floor((Number(found[1]) - OPEN_WINDOW_AREA) / SLOT_SIDE));
}

export interface GrabSlots {
  /** The left edge of a free slot on `display` for this client, or null when none is free. */
  acquire(sid: string, display: string): number | null;
  release(sid: string): void;
  available(display: string): boolean;
}

export function createGrabSlots(perDisplay = screenSlots(), total = GRABS_AT_ONCE): GrabSlots {
  const taken = new Map<string, { display: string; slot: number }>();
  const usedOn = (display: string) =>
    [...taken.values()].filter((entry) => entry.display === display).map((entry) => entry.slot);
  return {
    acquire(sid, display) {
      if (taken.has(sid) || taken.size >= total) return null;
      const used = usedOn(display);
      for (let slot = 0; slot < perDisplay; slot++) {
        if (used.includes(slot)) continue;
        taken.set(sid, { display, slot });
        return OPEN_WINDOW_AREA + slot * SLOT_SIDE;
      }
      return null;
    },
    release(sid) {
      taken.delete(sid);
    },
    available: (display) => taken.size < total && usedOn(display).length < perDisplay,
  };
}

/** Windows that come out of another open 5 pixels off those the gateway opens (client-scope.ts). */
const NEW_WINDOW = { offset: 5, step: 10, steps: 24, width: 1050, height: 980 };

export interface Bounds {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

type WindowBounds = Required<Bounds> & { windowState?: string };

export interface XWindow {
  id: string;
  title: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The root window's children from `xwininfo -root -children`, topmost first. */
export function parseWindows(listing: string): XWindow[] {
  const windows: XWindow[] = [];
  for (const line of listing.split("\n")) {
    const found =
      /^\s+(0x[0-9a-f]+) (?:"(.*)"|\(has no name\)): .*\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s/.exec(
        line,
      );
    if (!found) continue;
    windows.push({
      id: found[1]!,
      title: found[2] ?? null,
      width: Number(found[3]),
      height: Number(found[4]),
      x: Number(found[5]),
      y: Number(found[6]),
    });
  }
  return windows;
}

/** Other browser windows, which belong to other clients. A page's own popups have no title. */
const isBrowserWindow = (window: XWindow): boolean =>
  / - (?:Google Chrome(?: for Testing)?|Chromium)$/.test(window.title ?? "");

export interface PixelWindowDeps {
  display?: DisplayEnvironment;
  sendBrowser(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The session's tabs. */
  tabs(): string[];
  /** The window of each tab that has settled in one, of every session on the browser. */
  windowIds: Map<string, number>;
  /** What can part this tab from others in its window; without it, it stays with them. */
  extension(targetId: string): Pick<Extension, "moveOut"> | undefined;
  onError(error: unknown): void;
  listWindows?(): Promise<string>;
  raiseWindow?(id: string): Promise<void>;
  minimizeWindow?(id: string, minimized: boolean): Promise<void>;
  windowType?(id: string): Promise<string>;
  input?(args: string[]): Promise<void>;
  /** One of the browser's own menus has opened over a tab's page, or closed. */
  onMenu?(targetId: string, open: boolean): void;
  sleep?(ms: number): Promise<void>;
}

export interface PixelWindow {
  /**
   * To be told of each new tab. The gateway opens each in a window of its own, but Chromium puts one
   * that a page opens into that page's window, or, out of a window without tabs, into any. There
   * whatever sizes the one sizes the other, and it hides what it finds.
   */
  settle(targetId: string): Promise<void>;
  /** Sizes a tab's window for page mode, once the tab has settled in it. */
  resize(targetId: string, width: number, height: number): Promise<void>;
  /** Shows exactly this many device pixels of the page from the top of the screen at `left`. */
  place(
    targetId: string,
    left: number,
    width: number,
    height: number,
    zoomed?: boolean,
  ): Promise<void>;
  /** Raises the window again if another browser window has opened over the picture. */
  keepOnTop(targetId: string): Promise<void>;
  /** Out of the way of the pictures, as it is, until it is placed again; if not `drawn`, it rests. */
  stepAside(targetId: string, drawn?: boolean): Promise<void>;
  /** Has a window that rests drawn again. Its page answers nothing that takes a frame before. */
  wake(targetId: string): Promise<void>;
  /** Back to where page mode has it, at the size it had there. */
  restore(targetId: string): Promise<void>;
  /** Native select menus live outside the page and do not receive CDP pointer events. */
  pointer(message: Extract<Up, { t: "ptr" }>): Promise<boolean>;
}

const run = (
  display: DisplayEnvironment | undefined,
  command: string,
  ...args: string[]
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: 4_000, ...(display ? { env: { ...process.env, ...display } } : {}) },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export function createPixelWindow(deps: PixelWindowDeps): PixelWindow {
  const listWindows =
    deps.listWindows ?? (() => run(deps.display, "xwininfo", "-root", "-children"));
  const raiseWindow =
    deps.raiseWindow ??
    (async (id: string) => {
      await run(deps.display, "xdotool", "windowraise", String(Number(id)));
    });
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const windowType =
    deps.windowType ?? ((id) => run(deps.display, "xprop", "-id", id, "_NET_WM_WINDOW_TYPE"));
  const input = deps.input ?? (async (args) => void (await run(deps.display, "xdotool", ...args)));
  /**
   * This is how a window manager says that a window is minimised. There is none here, so nothing else
   * does. Its page is told nothing: to it, it stays visible. Chromium no longer draws one from which a
   * tab has come, whose page is then as if that tab were still over it; any other it goes on drawing.
   */
  const minimizeWindow =
    deps.minimizeWindow ??
    (async (id, minimized) => {
      const set = ["-f", "_NET_WM_STATE", "32a", "-set", "_NET_WM_STATE", "_NET_WM_STATE_HIDDEN"];
      const change = minimized ? set : ["-remove", "_NET_WM_STATE"];
      await run(deps.display, "xprop", "-id", id, ...change);
    });
  const nativePresses = new Set<string>();
  const wheelRemainders = new Map<string, number>();

  interface Placed {
    windowId: number;
    /** Where page mode has it, and once it has the size of a picture, its size there. */
    home: Bounds;
    /** Its X window, from its first picture on. */
    id?: string;
    /** Below the screen, and not in a picture's place. */
    aside: boolean;
    left: number;
    width: number;
    height: number;
  }
  /** The windows that are not where page mode has them: a picture's, and those kept out of its way. */
  const placed = new Map<string, Placed>();
  /** Those of them that draw nothing: the X window of each. */
  const minimized = new Map<number, string>();

  const overlaps = (window: XWindow, entry: Placed) =>
    window.x < entry.left + entry.width &&
    window.x + window.width > entry.left &&
    window.y < entry.height &&
    window.y + window.height > 0;
  /** What may be one of the browser's own menus over the window: it opens above it, untitled. */
  const popupOver = (windows: XWindow[], entry: Placed): XWindow | undefined =>
    windows
      .slice(
        0,
        Math.max(
          0,
          windows.findIndex(({ id }) => id === entry.id),
        ),
      )
      .find(
        (window) =>
          window.title === null && window.width > 1 && window.height > 1 && overlaps(window, entry),
      );
  /** Looks whether one is open over a tab's page now. */
  const look = async (targetId: string, entry: Placed, windows: XWindow[]): Promise<boolean> => {
    const popup = popupOver(windows, entry);
    // One that closed since it was listed is no menu.
    const type = popup && (await windowType(popup.id).catch(() => ""));
    const menu = type?.includes("_NET_WM_WINDOW_TYPE_MENU") ?? false;
    const before = menuSeen.get(targetId)?.menu ?? false;
    if (!placed.has(targetId)) return false;
    menuSeen.set(targetId, { at: Date.now(), menu });
    if (menu !== before) deps.onMenu?.(targetId, menu);
    return menu;
  };
  /** The last answer for each tab. Each takes a process, and a hand's way is sixty moves a second. */
  const menuSeen = new Map<string, { at: number; menu: boolean }>();
  /** When a tab's page was last pressed, or a press let go. */
  const pressedAt = new Map<string, number>();
  const menuKnown = (message: Extract<Up, { t: "ptr" }>): boolean | undefined => {
    const seen = menuSeen.get(message.tab);
    if (!seen || (message.kind !== "move" && message.kind !== "wheel")) return undefined;
    const age = Date.now() - seen.at;
    if (message.kind === "move" && age < MENU_SEEN_MS) return seen.menu;
    // A menu takes a moment to open.
    const checked = seen.at - (pressedAt.get(message.tab) ?? 0) > MENU_CHECKED_MS / 2;
    return checked && !seen.menu && age < MENU_CHECKED_MS ? false : undefined;
  };

  /** Each window's last placing or restoring: one that ends a picture waits for its start. */
  const turns = new Map<string, Promise<unknown>>();
  const inTurn = (targetId: string, move: () => Promise<void>): Promise<void> => {
    const moved = (turns.get(targetId) ?? Promise.resolve()).then(move);
    const turn = moved
      .catch(() => undefined)
      .then(() => {
        if (turns.get(targetId) === turn) turns.delete(targetId);
      });
    turns.set(targetId, turn);
    return moved;
  };

  const windowOf = async (targetId: string) =>
    (await deps.sendBrowser("Browser.getWindowForTarget", { targetId })) as {
      windowId: number;
      bounds: Bounds;
    };
  const boundsOf = async (windowId: number) =>
    ((await deps.sendBrowser("Browser.getWindowBounds", { windowId })) as { bounds: WindowBounds })
      .bounds;
  const placedIn = (windowId: number) =>
    [...placed.values()].find((entry) => entry.windowId === windowId);
  const { windowIds } = deps;
  /** The other tabs in a window, of whichever session. */
  const beside = (targetId: string, windowId: number): string[] =>
    [...windowIds].flatMap(([tab, id]) => (id === windowId && tab !== targetId ? [tab] : []));
  const move = (windowId: number, bounds: Bounds) =>
    deps.sendBrowser("Browser.setWindowBounds", { windowId, bounds });
  let parted = 0;
  /** Gives a tab a window of its own, where that is possible, and says where it belongs. */
  const part = async (targetId: string): Promise<Bounds | undefined> => {
    const extension = deps.extension(targetId);
    if (!extension) return undefined;
    const { offset, step, steps, width, height } = NEW_WINDOW;
    const corner = offset + (parted++ % steps) * step;
    // It opens lower than any but the tallest pictures, as it may be wider than asked for. Chromium
    // refuses a place with less than half of it on the screen.
    const top = GRAB_MAX_HEIGHT - height / 2;
    try {
      const moved = await extension.moveOut(targetId, { left: corner, top, width, height });
      return moved ? { left: corner, top: corner } : undefined;
    } catch (error) {
      deps.onError(error);
      return undefined;
    }
  };
  /** Takes a window below the screen, where it covers nobody's picture. */
  const setAside = async (targetId: string, home?: Bounds): Promise<Placed> => {
    let entry = placed.get(targetId);
    if (!entry) {
      const { windowId, bounds } = await windowOf(targetId);
      // One it still shares has been moved for the other tab.
      home ??= placedIn(windowId)?.home ?? { left: bounds.left, top: bounds.top };
      entry = { windowId, home, aside: true, left: 0, width: 0, height: 0 };
      placed.set(targetId, entry);
      windowIds.set(targetId, windowId);
    }
    await move(entry.windowId, { left: 0, top: GRAB_MAX_HEIGHT });
    entry.aside = true;
    return entry;
  };
  const rest = async (targetId: string): Promise<void> => {
    const { windowId, id, aside } = placed.get(targetId) ?? {};
    if (!aside || windowId === undefined || id === undefined || minimized.has(windowId)) return;
    // One that cannot be parted from it may be in front.
    if (beside(targetId, windowId).length > 0) return;
    await minimizeWindow(id, true);
    minimized.set(windowId, id);
  };
  const wake = async (windowId: number): Promise<void> => {
    const id = minimized.get(windowId);
    if (id === undefined) return;
    await minimizeWindow(id, false);
    minimized.delete(windowId);
    // Chromium hears of it a moment later. Until then it neither moves nor sizes the window.
    for (let waited = 0; waited <= WAKE_TIMEOUT_MS; waited += WAKE_POLL_MS) {
      if ((await boundsOf(windowId)).windowState !== "minimized") return;
      await sleep(WAKE_POLL_MS);
    }
  };

  /** X applies a move a moment after the browser reports it. */
  const locate = async (
    left: number,
    width: number,
    height: number,
    top: number,
  ): Promise<string> => {
    for (let waited = 0; waited <= LOCATE_TIMEOUT_MS; waited += LOCATE_POLL_MS) {
      const found = parseWindows(await listWindows()).find(
        (window) =>
          isBrowserWindow(window) &&
          window.width === width &&
          window.height === height &&
          window.x === left &&
          window.y === top,
      );
      if (found) return found.id;
      await sleep(LOCATE_POLL_MS);
    }
    throw new Error(`The ${width}x${height} browser window was not found on the display`);
  };

  return {
    settle: (targetId) =>
      inTurn(targetId, async () => {
        const { windowId } = await windowOf(targetId);
        const mine = deps.tabs();
        const apart = beside(targetId, windowId).some(
          (tab) => placed.has(tab) || !mine.includes(tab),
        );
        const home = apart ? await part(targetId) : undefined;
        if (!home) return void windowIds.set(targetId, windowId);
        // It follows the picture of the page that opened it.
        if (placedIn(windowId)) return void (await setAside(targetId, home));
        const own = (await windowOf(targetId)).windowId;
        windowIds.set(targetId, own);
        await move(own, home);
      }),
    async resize(targetId, width, height) {
      if (!windowIds.has(targetId)) await turns.get(targetId);
      // An extension may have taken it to another one, as Claude takes a tab to its group.
      const { windowId } = await windowOf(targetId);
      windowIds.set(targetId, windowId);
      // Behind the picture of another tab it has that size, until somebody looks at it.
      if (
        [...placed].some(
          ([tab, entry]) => entry.windowId === windowId && !entry.aside && tab !== targetId,
        )
      )
        return;
      await deps.sendBrowser("Browser.setContentsSize", { windowId, width, height });
    },
    async pointer(message) {
      const entry = placed.get(message.tab);
      if (!entry?.id) return false;
      // The release opening a menu belongs to the original CDP press. Subsequent menu presses
      // use X11 for both halves, including the release if selecting an item already closed it.
      if (message.kind === "up") pressedAt.set(message.tab, Date.now());
      if (message.kind === "up" && !nativePresses.has(message.tab)) return false;
      if (!nativePresses.has(message.tab)) {
        const menu =
          menuKnown(message) ?? (await look(message.tab, entry, parseWindows(await listWindows())));
        if (message.kind === "down") pressedAt.set(message.tab, Date.now());
        if (!menu) {
          wheelRemainders.delete(message.tab);
          return false;
        }
      }
      const args = [
        "mousemove",
        String(Math.round(entry.left + message.vx)),
        String(Math.round(message.vy)),
      ];
      if (message.kind === "wheel") {
        // X11 wheels have discrete steps; retain small trackpad/finger deltas between events.
        const distance = (wheelRemainders.get(message.tab) ?? 0) + (message.dy ?? 0);
        const steps = Math.trunc(distance / 40);
        wheelRemainders.set(message.tab, distance - steps * 40);
        if (steps !== 0)
          args.push(
            "click",
            "--repeat",
            String(Math.abs(steps)),
            "--delay",
            "0",
            steps < 0 ? "4" : "5",
          );
      } else if (message.kind === "down") {
        nativePresses.add(message.tab);
        args.push("mousedown", String((message.button ?? 0) + 1));
      } else if (message.kind === "up") {
        nativePresses.delete(message.tab);
        args.push("mouseup", String((message.button ?? 0) + 1));
      }
      await input(args);
      return true;
    },
    place: (targetId, left, width, height, zoomed) =>
      inTurn(targetId, async () => {
        let entry = placed.get(targetId);
        const now = await windowOf(targetId);
        if (entry && entry.windowId !== now.windowId) {
          placed.delete(targetId);
          entry = undefined;
        }
        if (entry?.home.width === undefined) {
          // The size that page mode gave it, which a new window does not have.
          if (!entry) {
            const shared = beside(targetId, now.windowId).length > 0;
            // It takes its size there, as it may be larger than the part of the screen for windows.
            entry = await setAside(targetId, shared ? await part(targetId) : undefined);
          }
          entry.home = { width: now.bounds.width, height: now.bounds.height, ...entry.home };
        }
        const { windowId } = entry;
        entry.aside = false;
        await wake(windowId);
        await deps.sendBrowser("Browser.setContentsSize", {
          windowId,
          width: zoomed ? width + ZOOM_BUBBLE_ROOM : width,
          height,
        });
        const bounds = await boundsOf(windowId);
        const top = -(bounds.height - height);
        await move(windowId, { left, top });
        entry.id = await locate(left, bounds.width, bounds.height, top);
        entry.left = left;
        entry.width = width;
        entry.height = height;
        await raiseWindow(entry.id);
      }),
    async keepOnTop(targetId) {
      const entry = placed.get(targetId);
      if (!entry?.id) return;
      const windows = parseWindows(await listWindows());
      const own = windows.findIndex((window) => window.id === entry.id);
      if (own < 0) return;
      await look(targetId, entry, windows);
      const covered = windows
        .slice(0, own)
        .some((window) => isBrowserWindow(window) && overlaps(window, entry));
      if (covered) await raiseWindow(entry.id);
    },
    async stepAside(targetId, drawn = false) {
      const others = [...turns].flatMap(([tab, turn]) => (tab === targetId ? [] : [turn]));
      await inTurn(targetId, async () => {
        if (placed.get(targetId)?.aside === false) await setAside(targetId);
      });
      if (drawn) return;
      // First the tab that it opened has left its window: Chromium then shows this one there again,
      // and draws it. The next picture does not wait for that. One that fails goes on being drawn.
      void Promise.all(others)
        .then(() => inTurn(targetId, () => rest(targetId)))
        .catch(() => undefined);
    },
    wake: (targetId) =>
      inTurn(targetId, async () => {
        const entry = placed.get(targetId);
        if (entry) await wake(entry.windowId);
      }),
    restore: (targetId) =>
      inTurn(targetId, async () => {
        const entry = placed.get(targetId);
        if (!entry) return;
        placed.delete(targetId);
        nativePresses.delete(targetId);
        menuSeen.delete(targetId);
        pressedAt.delete(targetId);
        wheelRemainders.delete(targetId);
        // One that closes with its tab would pass over another client's picture on its way back.
        if (!deps.tabs().includes(targetId) && beside(targetId, entry.windowId).length === 0)
          return void minimized.delete(entry.windowId);
        await wake(entry.windowId);
        // A tab of its group shares it, and may be in the picture again by now.
        const inPicture = [...placed.values()].some(
          ({ windowId, aside }) => windowId === entry.windowId && !aside,
        );
        if (!inPicture) await move(entry.windowId, entry.home);
      }),
  };
}
