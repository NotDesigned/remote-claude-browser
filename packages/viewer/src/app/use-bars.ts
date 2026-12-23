/**
 * The bars (the tab strip and the address bar) put away, so that the website has the whole window.
 * Until they are shown again a floating ball opens them as a panel (chrome/bars.tsx). That they are
 * away, and where the ball rests, is remembered on this device.
 */
import { useEffect, useLayoutEffect, useReducer, useRef } from "preact/hooks";
import { localArea, readJson, writeJson, type StorageArea } from "../storage";

/** Where the ball rests: at a side, and how far down the stretch it may rest on, from 0 to 1. */
export interface BallPlace {
  side: "left" | "right";
  down: number;
}
export interface BarsState extends BallPlace {
  /** The bars are put away. */
  away: boolean;
  /** They were just now, by the person: the ball says where they went. */
  fresh: boolean;
  /** While away: they are open, as a panel at the ball. */
  open: boolean;
}
export type BarsAction =
  | { type: "put-away"; away: boolean }
  | { type: "open"; open: boolean }
  | { type: "move"; place: BallPlace };

export interface BarsControl extends BarsState {
  putAway(away: boolean): void;
  setOpen(open: boolean): void;
  move(place: BallPlace): void;
  /** To see the presses and keys in `target`, a document of the page, before the page has them. */
  watch(target: Document): () => void;
}

const KEY = "mirror.bars";

type Kept = Pick<BarsState, "away" | "side" | "down">;
/** Near a thumb, and beside what a site has to be read. */
const HOME: Kept = { away: false, side: "right", down: 0.75 };

function isKept(value: unknown): value is Kept {
  const { away, side, down } = Object(value) as Partial<Kept>;
  return (
    typeof away === "boolean" &&
    (side === "left" || side === "right") &&
    typeof down === "number" &&
    down >= 0 &&
    down <= 1
  );
}

/** What a page starts with: what this device remembers. */
export function initialBars(area: StorageArea): BarsState {
  return { ...(readJson(area, KEY, isKept) ?? HOME), fresh: false, open: false };
}

export function barsReducer(state: BarsState, action: BarsAction): BarsState {
  switch (action.type) {
    case "put-away":
      return { ...state, away: action.away, fresh: action.away, open: false };
    case "open":
      return state.open === action.open ? state : { ...state, open: action.open && state.away };
    case "move":
      return { ...state, ...action.place };
  }
}

type Box = Pick<DOMRect, "left" | "top" | "width" | "height">;

/** Where a ball let go of at `ball` comes to rest: at the nearer side of `rail`, and inside it. */
export function restingPlace(ball: Box, rail: Box): BallPlace {
  const middle = (box: Box) => box.left + box.width / 2;
  const room = Math.max(1, rail.height - ball.height);
  return {
    side: middle(ball) < middle(rail) ? "left" : "right",
    down: Math.min(1, Math.max(0, (ball.top - rail.top) / room)),
  };
}

/** The tab in view, in #bars. */
export const CURRENT_TAB = "[data-active] > .tab-activate";

export const BARS_KEY = "Ctrl+Shift+\\";
export const isBarsKey = (
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
): boolean =>
  event.code === "Backslash" && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;

const isPlain = (event: KeyboardEvent, key: string): boolean =>
  event.key === key && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;

/**
 * Android's browser gives up its own bars too, if a press asks for it. A page on an iPhone cannot
 * ask: there only a workbench opened from the home screen has none (docs/usage.md).
 */
function browserBars(away: boolean): Promise<unknown> | null {
  if (!/\bAndroid\b/.test(navigator.userAgent) || !document.fullscreenEnabled) return null;
  const root = document.documentElement;
  if (!away && document.fullscreenElement !== root) return null;
  const asked = away ? root.requestFullscreen({ navigationUI: "hide" }) : document.exitFullscreen();
  // Refused, or by a web view that never answers, the bars go without them.
  return Promise.race([asked.catch(() => undefined), new Promise((go) => setTimeout(go, 600))]);
}

export function useBars(options: {
  /** A page has the window, or is about to. Whatever else there is to say, the bars say it. */
  available: boolean;
  /** They went or came: the page has another height. */
  onMoved(): void;
}): BarsControl {
  const [state, dispatch] = useReducer(barsReducer, null, () => initialBars(localArea()));
  const { side, down, open } = state;
  const away = state.away && options.available;
  const setOpen = (open: boolean) => dispatch({ type: "open", open });
  useEffect(
    () => writeJson(localArea(), KEY, { away: state.away, side, down }),
    [state.away, side, down],
  );

  const moved = useRef(false);
  useLayoutEffect(() => {
    if (moved.current) options.onMoved();
    moved.current = true;
  }, [away]);

  const putAway = (next: boolean) => {
    const put = () => dispatch({ type: "put-away", away: next });
    // After the browser's own, so that the page changes its size once.
    const first = browserBars(next);
    if (first === null) put();
    else void first.then(put);
  };

  /** Keys that were the bars' own as they went down: the page is not told of their release either. */
  const taken = useRef(new Set<string>());
  /** True for a key that is the bars' own. */
  const onKeyDown = (key: KeyboardEvent, bars: HTMLElement): boolean => {
    const held = document.activeElement;
    if (options.available && isBarsKey(key)) {
      if (!key.repeat) putAway(!away);
      return true;
    }
    // The key that goes from one part of a program to the next. From the bars on it is the browser's.
    if (options.available && isPlain(key, "F6")) {
      if (held !== document.body && !held?.closest("#mirror-host")) return false;
      if (away && !open) bars.querySelector<HTMLElement>("#ball > button")!.click();
      else (bars.querySelector<HTMLElement>(CURRENT_TAB) ?? bars.querySelector("button"))!.focus();
      return true;
    }
    // What was opened from the panel takes the first Escape itself, and an input method its own.
    if (!open || key.isComposing || !isPlain(key, "Escape")) return false;
    if (bars.querySelector(".popover") !== null) return false;
    if (bars.contains(held)) bars.querySelector("button")!.focus();
    setOpen(false);
    return true;
  };
  const onInput = (event: Event): boolean => {
    const bars = document.getElementById("bars");
    if (bars === null) return false;
    if (event.type === "pointerdown") {
      if (!bars.contains(event.target as Node)) setOpen(false);
      return false;
    }
    const key = event as KeyboardEvent;
    if (key.type === "keyup") return taken.current.delete(key.code);
    const own = onKeyDown(key, bars);
    if (own) taken.current.add(key.code);
    return own;
  };
  const latest = useRef(onInput);
  latest.current = onInput;
  const watch = (target: Document | Window) => {
    const seen = (event: Event) => {
      if (!latest.current(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const types = ["pointerdown", "keydown", "keyup"];
    for (const type of types) target.addEventListener(type, seen, true);
    return () => {
      for (const type of types) target.removeEventListener(type, seen, true);
    };
  };
  useEffect(() => watch(window), []);

  return {
    ...state,
    away,
    open: away && open,
    putAway,
    setOpen,
    move: (place) => dispatch({ type: "move", place }),
    watch,
  };
}
