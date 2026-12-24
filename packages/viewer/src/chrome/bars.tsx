/**
 * The bars, and the ball they are behind while put away (app/use-bars.ts). They are the same
 * elements either way, with whatever is typed in them: over the page, or a panel at the ball.
 */
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { BARS_KEY, CURRENT_TAB, restingPlace, type BarsControl } from "../app/use-bars";
import type { ConnectionStatus } from "../connection-status";
import { visibleArea } from "../input/keyboard-reveal";
import { Icon } from "../ui";

/** A press that moves less than this is a press, and no drag. */
const DRAG_PX = 6;
/** A connection that is back sooner, as after a look at another app, was never away. */
const LASTING_MS = 900;
/** A page or a file that is here sooner was not on its way. */
const BUSY_MS = 250;
/** With less of the window in sight, a ball in its middle has no room for a tab and a half over it. */
const SHORT_PX = 616;
const NOTE_MS = 5_000;
/** A question of the page, and files: the height of their cards. */
const CARDS: Record<string, string> = {
  "page-asks": "--asks-height",
  "transfer-panels": "--files-height",
};
/** How far an arrow key moves the ball, of the stretch it may rest on. */
const STEP = 0.1;

interface Offset {
  x: number;
  y: number;
}
type Opener = "finger" | "mouse" | "keys";

export interface BarsProps {
  bars: BarsControl;
  status: ConnectionStatus;
  /** What the page is waiting for, in words; null when it waits for nothing. */
  busy: string | null;
  children: ComponentChildren;
}

export function Bars({ bars, status, busy, children }: BarsProps) {
  const { away, open, side, down } = bars;
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const ball = useRef<HTMLButtonElement>(null);
  const visible = useVisibleArea();
  const opener = useRef<Opener>("keys");

  useLayoutEffect(() => {
    if (!open) return;
    const surface = panel.current!;
    const current = surface.querySelector<HTMLElement>(CURRENT_TAB);
    current?.parentElement!.scrollIntoView({ block: "nearest" });
    // Put out of sight as it was typed in, the address is still scrolled to its end, past what it shows.
    surface.querySelector("input")!.scrollLeft = 0;
    // A finger leaves the focus where it is, and with it the soft keyboard.
    if (opener.current !== "finger")
      ((opener.current === "keys" && current) || surface).focus({ preventScroll: true });
  }, [open]);
  // Someone who goes by the keyboard is not left on a button that is out of sight now.
  useLayoutEffect(() => {
    const held = document.activeElement;
    if (away && !open && panel.current!.contains(held) && held!.matches("button:focus-visible"))
      ball.current!.focus();
  }, [away, open]);

  const height = visible.bottom - visible.top;
  // The address, as the soft keyboard it opens takes the window's lower part.
  useLayoutEffect(() => {
    const held = document.activeElement;
    if (open && panel.current!.contains(held)) held!.scrollIntoView({ block: "nearest" });
  }, [height]);
  // Cards at the ends of the window, which the ball keeps off.
  useEffect(() => {
    if (!away) return;
    const { style } = root.current!;
    const observer = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries)
        style.setProperty(CARDS[target.id]!, `${contentRect.height}px`);
    });
    for (const id in CARDS) observer.observe(document.getElementById(id)!);
    return () => observer.disconnect();
  }, [away]);

  return (
    <div
      id="bars"
      ref={root}
      data-open={open || undefined}
      data-short={(away && height < SHORT_PX) || undefined}
      // Where the ball is; the bars in their place have no side for their menus to go by.
      data-side={away ? side : undefined}
      data-half={away ? (down < 0.5 ? "upper" : "lower") : undefined}
      style={{
        "--ball-down": down,
        "--visible-top": `${visible.top}px`,
        "--visible-height": `${height}px`,
      }}
    >
      {away && (
        <Ball
          bars={bars}
          button={ball}
          rail={root}
          status={status}
          busy={busy}
          onPress={(by) => {
            opener.current = by;
            bars.setOpen(!open);
          }}
        />
      )}
      <div
        id="bars-panel"
        ref={panel}
        class={away ? "floating" : undefined}
        role={away ? "dialog" : undefined}
        aria-label={away ? "顶栏" : undefined}
        tabIndex={away ? -1 : undefined}
        hidden={away && !open}
      >
        {children}
      </div>
    </div>
  );
}

/** The part of the window in sight: a phone's soft keyboard covers the rest. */
function useVisibleArea() {
  const [area, setArea] = useState(() => visibleArea(window));
  useEffect(() => {
    const update = () => setArea(visibleArea(window));
    const visual = window.visualViewport ?? window;
    visual.addEventListener("resize", update);
    visual.addEventListener("scroll", update);
    return () => {
      visual.removeEventListener("resize", update);
      visual.removeEventListener("scroll", update);
    };
  }, []);
  return area;
}

/** Whether `value` has been true for `ms`. */
function useLasting(value: boolean, ms: number): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!value) return;
    const timer = setTimeout(() => setLasting(true), ms);
    return () => {
      clearTimeout(timer);
      setLasting(false);
    };
  }, [value]);
  return value && lasting;
}

function Ball(props: {
  bars: BarsControl;
  button: RefObject<HTMLButtonElement>;
  /** What it moves along. */
  rail: RefObject<HTMLElement>;
  status: ConnectionStatus;
  busy: string | null;
  onPress(by: Opener): void;
}) {
  const { bars, status, busy, onPress } = props;
  const { open, side, down, move } = bars;
  const holder = useRef<HTMLDivElement>(null);
  /** The press that holds it: where that began, where the ball was, and how far it is from there. */
  const grip = useRef<{ x: number; y: number; ball: DOMRect; by: Offset } | null>(null);
  /** The last press was a drag. */
  const dragged = useRef(false);
  const [drag, setDrag] = useState<Offset | null>(null);
  // Loading a page's content and starting a session show for themselves, over the page.
  const word = useLasting(
    status.tone !== "ok" && status.kind !== "syncing" && status.kind !== "starting",
    LASTING_MS,
  )
    ? status.text
    : null;
  const working = useLasting(busy !== null, BUSY_MS);
  const [note, setNote] = useState(bars.fresh);
  useEffect(() => {
    const timer = setTimeout(() => setNote(false), NOTE_MS);
    return () => clearTimeout(timer);
  }, []);

  const release = () => {
    const held = grip.current;
    grip.current = null;
    setDrag(null);
    if (held === null || !dragged.current) return;
    const { left, top, width, height } = held.ball;
    const at = { left: left + held.by.x, top: top + held.by.y, width, height };
    move(restingPlace(at, props.rail.current!.getBoundingClientRect()));
  };
  const step = (event: KeyboardEvent) => {
    if (event.key === "ArrowLeft") move({ side: "left", down });
    else if (event.key === "ArrowRight") move({ side: "right", down });
    else if (event.key === "ArrowUp") move({ side, down: Math.max(0, down - STEP) });
    else if (event.key === "ArrowDown") move({ side, down: Math.min(1, down + STEP) });
    else return;
    event.preventDefault();
  };

  return (
    <div
      id="ball"
      ref={holder}
      data-awake={open || drag !== null || note || working || word !== null || undefined}
      data-dragging={drag !== null || undefined}
      style={{ translate: drag === null ? "" : `${drag.x}px ${drag.y}px` }}
    >
      <button
        ref={props.button}
        type="button"
        class="floating"
        data-tone={word === null ? undefined : status.tone}
        data-busy={(working && word === null) || undefined}
        aria-label={["顶栏", word, working && busy].filter(Boolean).join("，")}
        title={open ? "关闭" : "打开顶栏，拖动可移动"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="bars-panel"
        onKeyDown={step}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          dragged.current = false;
          const { clientX: x, clientY: y, currentTarget, pointerId } = event;
          const ball = holder.current!.getBoundingClientRect();
          grip.current = { x, y, ball, by: { x: 0, y: 0 } };
          currentTarget.setPointerCapture(pointerId);
        }}
        onPointerMove={(event) => {
          if (grip.current === null) return;
          const by = { x: event.clientX - grip.current.x, y: event.clientY - grip.current.y };
          if (!dragged.current && Math.hypot(by.x, by.y) < DRAG_PX) return;
          dragged.current = true;
          bars.setOpen(false);
          grip.current.by = by;
          setDrag(by);
        }}
        onPointerUp={release}
        onPointerCancel={release}
        // Someone typing in the page goes on typing there while it is dragged.
        onMouseDown={(event) => event.preventDefault()}
        // A finger that comes from the edge would go back a page in Safari. No click follows then:
        // the touch, a screen reader's as well, is answered at its end.
        onTouchStart={(event) => event.preventDefault()}
        onTouchEnd={() => {
          if (!dragged.current) onPress("finger");
        }}
        onClick={(event) => {
          if (event.detail === 0) onPress("keys");
          else if (!dragged.current) onPress("mouse");
        }}
      >
        {word !== null && !open && (
          <>
            <span class="dot" aria-hidden="true" />
            {word}
          </>
        )}
        <Icon name={open ? "close" : "bars"} />
      </button>
      <span class="sr-only" role="status">
        {word}
      </span>
      {note && !open && word === null && (
        <p class="floating" role="status">
          顶栏在这里，拖动可移动
          <kbd class="hint">按 {BARS_KEY} 恢复</kbd>
        </p>
      )}
    </div>
  );
}
