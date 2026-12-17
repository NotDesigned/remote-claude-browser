/**
 * The phone view of claude.ai's Code (and later chat) page: the page's transcript copied into a
 * list laid out for a phone, with a composer that is a real textarea here, so the phone's own
 * keyboard, selection, autocorrect and dictation work on it. What it sends and taps reaches the
 * remote page as trusted input; the page itself is unchanged underneath.
 */
import { useEffect, useLayoutEffect, useRef, useState, type MutableRef } from "preact/hooks";
import type { NativeBridge } from "./bridge";
import { readClaudePage, type ClaudePage, type ClaudePageKind } from "./claude-page";
import { createTranscriptList, type TranscriptList } from "./transcript-list";
import "./native-view.css";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Input waits while the viewer has a new snapshot to confirm (a viewport change, a resync). */
const INPUT_WAIT_MS = 2_500;
const INPUT_RETRY_MS = 150;

/**
 * Taps the element once input is open, finding it again by node id in a replay that replaced it.
 * Whether the tap went out.
 */
async function tapWhenReady(
  bridge: NativeBridge,
  source: Element,
  nodeId: number,
): Promise<boolean> {
  for (const deadline = Date.now() + INPUT_WAIT_MS; ;) {
    const current = source.ownerDocument === bridge.doc() ? source : bridge.element(nodeId);
    if (current !== null && bridge.tap(current)) return true;
    if (Date.now() > deadline) return false;
    await sleep(INPUT_RETRY_MS);
  }
}
/** After a send, the page's copy of the composer is not taken back for this long. */
const SENT_HOLD_MS = 4_000;

export interface NativeViewProps {
  bridge: NativeBridge;
  kind: ClaudePageKind;
  /** The tab's title, as the remote page has it. */
  title: string;
  /** Where the mirror is drawn: the view covers exactly that. */
  hostRef: MutableRef<HTMLElement | null>;
  onLeave(): void;
}

interface PageState {
  ready: boolean;
  working: boolean;
  status: string;
  canStop: boolean;
  blocked: boolean;
  composerText: string;
}

const EMPTY: PageState = {
  ready: false,
  working: false,
  status: "",
  canStop: false,
  blocked: false,
  composerText: "",
};

/** The box over the mirror, above the phone keyboard when it is up. */
function useCover(hostRef: MutableRef<HTMLElement | null>) {
  const [box, setBox] = useState<{ top: number; left: number; width: number; height: number }>();
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const measure = () => {
      const rect = host.getBoundingClientRect();
      const viewport = window.visualViewport;
      const visibleBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
      setBox({
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: Math.max(120, Math.min(rect.bottom, visibleBottom) - rect.top),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [hostRef]);
  return box;
}

export function NativeView({ bridge, kind, title, hostRef, onLeave }: NativeViewProps) {
  const box = useCover(hostRef);
  const listHost = useRef<HTMLDivElement>(null);
  const pageRef = useRef<ClaudePage | null>(null);
  const listRef = useRef<TranscriptList | null>(null);
  const [state, setState] = useState<PageState>(EMPTY);
  const [text, setText] = useState("");
  const [following, setFollowing] = useState(true);
  const [sendError, setSendError] = useState(false);
  const touched = useRef(false);
  const sentAt = useRef(0);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const container = listHost.current;
    if (container === null) return;
    const list = createTranscriptList(document, {
      nodeId: bridge.nodeId,
      tap: (source, nodeId) => void tapWhenReady(bridge, source, nodeId),
    });
    listRef.current = list;
    container.append(list.element);
    const onListScroll = () => setFollowing(list.following());
    list.element.addEventListener("scroll", onListScroll, { passive: true });
    let observed: Element | null = null;
    const observer = new MutationObserver((records) => {
      const rows = new Set<Element>();
      for (const record of records) {
        const node =
          record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
        const row = node?.closest('[data-testid="transcript-row"]');
        if (row) rows.add(row);
      }
      list.markChanged(rows);
    });
    const refresh = () => {
      const doc = bridge.doc();
      const page = doc === null ? null : readClaudePage(doc, kind);
      pageRef.current = page;
      if (page === null) {
        setState(EMPTY);
        return;
      }
      if (page.scroller !== observed) {
        observer.disconnect();
        observed = page.scroller;
        if (observed !== null)
          observer.observe(observed, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          });
      }
      list.update(page);
      setFollowing(list.following());
      setState({
        ready: true,
        working: page.working,
        status: page.status,
        canStop: page.stop !== null,
        blocked: page.blocked,
        composerText: page.composerText,
      });
    };
    const unsubscribe = bridge.subscribe(refresh);
    refresh();
    return () => {
      unsubscribe();
      observer.disconnect();
      list.element.removeEventListener("scroll", onListScroll);
      list.dispose();
      listRef.current = null;
    };
  }, [bridge, kind]);

  // The page's draft is the starting text until the person types here.
  useEffect(() => {
    if (touched.current || Date.now() - sentAt.current < SENT_HOLD_MS) return;
    setText(state.composerText);
  }, [state.composerText]);

  useLayoutEffect(() => {
    const element = field.current;
    if (element === null) return;
    // Hidden, the field has no height to measure: its stylesheet's height stands until shown.
    if (element.offsetParent === null) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`;
  }, [text, state.ready, state.blocked]);

  const send = async () => {
    const page = pageRef.current;
    const message = text;
    if (page === null || message.trim() === "") return;
    setSendError(false);
    if (!(await tapWhenReady(bridge, page.composer, bridge.nodeId(page.composer)))) {
      setSendError(true);
      return;
    }
    await sleep(150);
    if (pageRef.current?.composerText) {
      bridge.selectAll();
      bridge.press("Backspace", "Backspace");
    }
    bridge.insert(message);
    await sleep(80);
    bridge.press("Enter", "Enter");
    touched.current = false;
    sentAt.current = Date.now();
    setText("");
    listRef.current?.toLatest(pageRef.current);
    setFollowing(true);
    // Still in the page's composer: it did not go out.
    setTimeout(() => {
      if (pageRef.current?.composerText.trim() === message.trim()) setSendError(true);
    }, SENT_HOLD_MS);
  };

  // A page the view cannot read, or a menu or dialog it does not draw: the page shows itself.
  const hidden = box === undefined || !state.ready || state.blocked;
  const style =
    box === undefined
      ? {}
      : {
          top: `${box.top}px`,
          left: `${box.left}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
        };
  return (
    <section class="nv" style={style} hidden={hidden} aria-label="手机视图">
      <header class="nv-head">
        <span class="nv-title">{title || "Claude Code"}</span>
        <button type="button" class="nv-head-button" onClick={onLeave}>
          原页面
        </button>
      </header>
      <div class="nv-scroll" ref={listHost} />
      {!following && (
        <button
          type="button"
          class="nv-latest"
          aria-label="回到最新"
          onClick={() => {
            listRef.current?.toLatest(pageRef.current);
            setFollowing(true);
          }}
        >
          ↓
        </button>
      )}
      {state.working && (
        <div class="nv-status" role="status">
          <span class="nv-spinner" aria-hidden="true" />
          <span>{state.status || "正在运行…"}</span>
        </div>
      )}
      {sendError && <div class="nv-error">没有发出去，可以再试一次，或切到原页面查看。</div>}
      <form
        class="nv-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={field}
          rows={1}
          value={text}
          placeholder="给 Claude 发消息"
          onInput={(event) => {
            touched.current = true;
            setText((event.target as HTMLTextAreaElement).value);
          }}
          onKeyDown={(event) => {
            // A hardware keyboard sends with Enter; Shift+Enter is a new line. Phone keyboards
            // insert a new line with their return key.
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.isComposing &&
              event.keyCode !== 229 &&
              !matchMedia("(pointer: coarse)").matches
            ) {
              event.preventDefault();
              void send();
            }
          }}
        />
        {state.canStop && text.trim() === "" ? (
          <button
            type="button"
            class="nv-send nv-stop"
            aria-label="停止"
            onClick={() => {
              const stop = pageRef.current?.stop;
              if (stop) void tapWhenReady(bridge, stop, bridge.nodeId(stop));
            }}
          >
            ■
          </button>
        ) : (
          <button type="submit" class="nv-send" aria-label="发送" disabled={text.trim() === ""}>
            ↑
          </button>
        )}
      </form>
    </section>
  );
}
