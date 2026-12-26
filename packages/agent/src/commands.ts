/**
 * Gateway -> page command handler.
 *
 * Production retains this handler in a MAIN-world closure reached by a randomized isolated-world
 * relay; the standalone legacy bundle still exposes `window.__mirror_cmd`.
 * Responses return through the binding as `cmdres` matched by reqId. The command set in
 * @mirror/protocol is the complete v1 agent API surface. Extend it only through a reviewed
 * protocol change.
 */
import {
  NODE_IN_FRAME_ERROR,
  VALUE_INPUT_TYPES,
  type AgentCmd,
  type ResolveResult,
} from "@mirror/protocol";
import { record } from "@rrweb/record";
import type { Emitter } from "./emit";
import { isHardened } from "./config";
import {
  SCROLL_UP_MIN_PX,
  WHEEL_MAX_PX,
  defaultWheelPointDom,
  elementInView,
  scrollUpWheelPoint,
  type WheelPointDom,
} from "./wheel-point";
import { pressPlace } from "./press-point";
import { apply } from "./captured";
import { createFence, focusedEditingHost } from "./fence";
import { caretFromEnd, placeCaretFromEnd, revealCaret } from "./caret-view";

export interface NodeMirror {
  getIds(): number[];
  getNode(nodeId: number): Node | null;
  /** The recorder's id for a node, or -1 (rrweb's mirror has it). */
  getId?(node: Node): number;
}

export interface CrossOriginIframeMirror {
  iframeRemoteIdToIdMap?: WeakMap<HTMLIFrameElement, Map<number, number>>;
  getRemoteId(iframe: HTMLIFrameElement, nodeId: number): number;
}

export interface RecordReadiness {
  isStarted(): boolean;
  onStarted(listener: () => void): () => void;
  waitUntilStarted(timeoutMs: number): Promise<boolean>;
}

export interface RecordReadinessController extends RecordReadiness {
  markStarted(): void;
}

export interface CommandDependencies {
  getNodeMirror?: () => NodeMirror;
  getCrossOriginIframeMirror?: () => CrossOriginIframeMirror | null;
  recordReadiness?: RecordReadiness;
  snapshotReadyTimeoutMs?: number;
  takeFullSnapshot?: () => void;
  /** Hit testing for `wheelpoint`; tests replace it. */
  wheelPointDom?: WheelPointDom;
  /** The document a fence reads the focused field of, and its channel; tests replace them. */
  fenceDocument?: Document;
  fenceChannel?: typeof MessageChannel;
}

const DEFAULT_SNAPSHOT_READY_TIMEOUT_MS = 2_000;
const SNAPSHOT_RETRY_ERROR = "recorder not ready; retry snapshot";

export function createRecordReadiness(): RecordReadinessController {
  let started = false;
  const listeners = new Set<() => void>();
  const waiters = new Set<() => void>();

  return {
    isStarted: () => started,
    onStarted(listener) {
      if (started) {
        queueMicrotask(listener);
        return () => undefined;
      }

      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    waitUntilStarted(timeoutMs) {
      if (started) return Promise.resolve(true);

      return new Promise((resolve) => {
        const onStarted = () => {
          clearTimeout(timer);
          waiters.delete(onStarted);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(onStarted);
          resolve(false);
        }, timeoutMs);
        waiters.add(onStarted);
      });
    },
    markStarted() {
      if (started) return;
      started = true;
      for (const waiter of [...waiters]) waiter();
      // rrweb exposes the initial FullSnapshot from inside its startup call stack. Defer readiness
      // listeners until that stack has completed before they are allowed to request a checkout.
      for (const listener of [...listeners]) queueMicrotask(listener);
      listeners.clear();
    },
  };
}

function getMirrorNode(nodeMirror: NodeMirror, nodeId: number): Node | null {
  const node = nodeMirror.getNode(nodeId);
  return node?.isConnected === true ? node : null;
}

function isIframeElement(node: Node | null): node is HTMLIFrameElement {
  return node?.nodeType === 1 && node.nodeName === "IFRAME";
}

/**
 * The ids of the frames a recorder last found. Finding them means walking every node id the
 * recorder has, which a page with a cross-origin frame paid twice for each pointer move or scroll
 * in it (`rect`, then `resolve`). Frames come and go rarely; a node found in none of these still
 * walks everything, so a new frame is never missed.
 */
export interface FrameIdCache {
  ids: number[] | null;
}

export function resolveMirrorNode(
  nodeMirror: NodeMirror,
  crossOriginIframeMirror: CrossOriginIframeMirror | null,
  nodeId: number,
  frames: FrameIdCache = { ids: null },
): ResolveResult | null {
  if (nodeMirror.getNode(nodeId) !== null) return { kind: "local" };
  if (crossOriginIframeMirror === null) return null;

  const findIn = (frameIds: Iterable<number>): ResolveResult | null => {
    for (const iframeNodeId of frameIds) {
      const iframe = nodeMirror.getNode(iframeNodeId);
      if (!isIframeElement(iframe)) continue;
      const mappedRemoteId = crossOriginIframeMirror.iframeRemoteIdToIdMap
        ?.get(iframe)
        ?.get(nodeId);
      const remoteId = mappedRemoteId ?? crossOriginIframeMirror.getRemoteId(iframe, nodeId);
      if (remoteId !== -1) return { kind: "remote", iframeNodeId, remoteId };
    }
    return null;
  };
  if (frames.ids !== null) {
    const found = findIn(frames.ids);
    if (found !== null) return found;
  }
  frames.ids = nodeMirror.getIds().filter((id) => isIframeElement(nodeMirror.getNode(id)));
  return findIn(frames.ids);
}

function isElement(node: Node | null): node is Element {
  return node?.nodeType === Node.ELEMENT_NODE;
}

/** Never a text field: no script types into one, whatever a viewer asks for. */
function isValueControl(node: Node | null): node is HTMLInputElement | HTMLSelectElement {
  if (!isElement(node)) return false;
  const view = node.ownerDocument.defaultView;
  return (
    view !== null &&
    (node instanceof view.HTMLSelectElement ||
      (node instanceof view.HTMLInputElement && VALUE_INPUT_TYPES.has(node.type)))
  );
}

function toRootViewport(x: number, y: number, document: Document): { x: number; y: number } {
  let current = document;
  const visited = new Set<Document>();
  while (!visited.has(current)) {
    visited.add(current);
    const frame = current.defaultView?.frameElement;
    if (frame === null || frame === undefined) break;
    const rect = frame.getBoundingClientRect();
    x += rect.left + frame.clientLeft;
    y += rect.top + frame.clientTop;
    current = frame.ownerDocument;
  }
  return { x, y };
}

function setNativeValue(node: HTMLInputElement | HTMLSelectElement, value: string): void {
  const view = node.ownerDocument.defaultView;
  if (view === null) throw new Error("element has no window");
  const prototype =
    node instanceof view.HTMLInputElement
      ? view.HTMLInputElement.prototype
      : view.HTMLSelectElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter === undefined) throw new Error("element has no native value setter");
  setter.call(node, value);
}

function setNativeChecked(node: HTMLInputElement, checked: boolean): void {
  const view = node.ownerDocument.defaultView;
  if (view === null) throw new Error("element has no window");
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "checked")?.set;
  if (setter === undefined) throw new Error("element has no native checked setter");
  setter.call(node, checked);
}

function setNativeSelectedValues(node: HTMLSelectElement, values: string[]): void {
  const view = node.ownerDocument.defaultView;
  if (view === null) throw new Error("element has no window");
  const setter = Object.getOwnPropertyDescriptor(view.HTMLOptionElement.prototype, "selected")?.set;
  if (setter === undefined) throw new Error("option has no native selected setter");
  const selectedValues = new Set(values);
  for (const option of node.options) setter.call(option, selectedValues.has(option.value));
}

/** The browser's own: Prototype.js and MooTools put another scrollTo on every element. */
const elementScrollTo = typeof Element === "undefined" ? undefined : Element.prototype.scrollTo;
const windowScrollTo = typeof window === "undefined" ? undefined : window.scrollTo;

/** `scroller` null: the page itself. */
function scrollTo(scroller: Element | null, left: number, top: number): void {
  // "instant": a page's `scroll-behavior: smooth` would answer each position with an animation,
  // whose steps come back as positions nobody asked for.
  const place: ScrollToOptions = { left, top, behavior: "instant" };
  if (scroller === null) apply(windowScrollTo ?? window.scrollTo, window, [place]);
  else apply(elementScrollTo ?? scroller.scrollTo, scroller, [place]);
}

/** The gateway's wheel for a scroll up lands within this long. */
const WHEEL_SETTLE_MS = 1_000;
/** Scroller -> the hold on its position after the latest scroll up, until the wheel has landed. */
const wheelHolds = new WeakMap<Element, () => void>();

/**
 * A page that follows a live transcript to its end puts back any scroll it did not see a person
 * start, and only wheel input tells it one did. Without this it stays at the bottom while the mirror
 * shows the place the person scrolled to, and its own "scroll to bottom" control has nothing to do.
 */
function scrollAsPerson(scroller: Element, scroll: () => void, y: number, dom: WheelPointDom) {
  const deltaY = y - scroller.scrollTop;
  if (!isHardened()) {
    if (deltaY < -SCROLL_UP_MIN_PX)
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
    return scroll();
  }
  // Hardening: a page can see that event is not trusted. The gateway sends real wheel input for a
  // scroll up instead (gateway/src/input/scroll-announce.ts), before this command, at the point
  // `wheelpoint` chose from this page's live position (wheel-point.ts).
  wheelHolds.get(scroller)?.();
  scroll();
  if (deltaY < -1) holdAgainstWheel(scroller, Math.min(-deltaY, WHEEL_MAX_PX), dom);
}

/**
 * Chromium may apply the wheel's scroll after the exact position, as a further step up: it is put
 * back once, if the scroll that ends next has moved the scroller, and what is read with it, by at most
 * one wheel. How far each went can differ. A list that has measured the rows above anew moves its
 * scroller, too, to keep in place what is read: then that tells. What drifts as the page scrolls goes
 * its own way: then the scroller tells, which is certain if nothing was measured, or if it went as far
 * as the wheel does.
 */
function holdAgainstWheel(scroller: Element, wheel: number, dom: WheelPointDom): void {
  const doc = scroller.ownerDocument;
  const target: EventTarget = scroller === doc.scrollingElement ? doc : scroller;
  const until = performance.now() + WHEEL_SETTLE_MS;
  const read = elementInView(scroller, dom);
  const place = () => (read === null ? -scroller.scrollTop : read.getBoundingClientRect().top);
  const before = place();
  const from = scroller.scrollTop;
  const height = scroller.scrollHeight;
  const release = (): void => {
    target.removeEventListener("scrollend", onEnd, true);
    if (wheelHolds.get(scroller) === release) wheelHolds.delete(scroller);
  };
  const onEnd = (): void => {
    if (performance.now() > until || read?.isConnected === false) return release();
    const scrolled = from - scroller.scrollTop;
    const seen = place() - before;
    if (Math.abs(scrolled) <= 0.5 || seen <= 0.5) return;
    const further =
      scroller.scrollHeight === height || Math.abs(scrolled - wheel) <= 1 ? scrolled : seen;
    if (further <= 0.5 || further > WHEEL_MAX_PX + 1) return;
    release();
    scrollTo(scroller, scroller.scrollLeft, scroller.scrollTop + further);
  };
  wheelHolds.set(scroller, release);
  target.addEventListener("scrollend", onEnd, true);
}

export function createCommandHandler(
  emitter: Pick<Emitter, "emit"> & { readonly docId?: number },
  dependencies: CommandDependencies = {},
): (cmd: AgentCmd) => void {
  const getNodeMirror = dependencies.getNodeMirror ?? (() => record.mirror);
  const takeFullSnapshot = dependencies.takeFullSnapshot ?? (() => record.takeFullSnapshot(true));
  const snapshotReadyTimeoutMs =
    dependencies.snapshotReadyTimeoutMs ?? DEFAULT_SNAPSHOT_READY_TIMEOUT_MS;

  const emitSnapshot = (reqId: number): void => {
    try {
      takeFullSnapshot();
      emitter.emit({ kind: "cmdres", reqId, ok: true });
    } catch {
      // Readiness is deliberately the only rrweb state exposed to callers. In particular, never
      // leak rrweb's "please take full snapshot after start recording" startup exception.
      emitter.emit({ kind: "cmdres", reqId, ok: false, err: SNAPSHOT_RETRY_ERROR });
    }
  };

  const frames: FrameIdCache = { ids: null };
  const wheelDom = dependencies.wheelPointDom ?? defaultWheelPointDom(toRootViewport);
  let fence: ReturnType<typeof createFence> | null = null;
  /** The focused editor and how much of its text followed the caret, at a caret-tail mark. */
  let caretTail: { host: HTMLElement; fromEnd: number } | null = null;
  const handler = (cmd: AgentCmd): void => {
    try {
      const nodeMirror = getNodeMirror();
      /** A node this frame does not have may belong to a cross-origin frame inside it. */
      const missing = (nodeId: number) =>
        resolveMirrorNode(
          nodeMirror,
          dependencies.getCrossOriginIframeMirror?.() ?? null,
          nodeId,
          frames,
        )?.kind === "remote"
          ? NODE_IN_FRAME_ERROR
          : "node not found";
      switch (cmd.cmd) {
        case "snapshot": {
          const readiness = dependencies.recordReadiness;
          if (readiness === undefined || readiness.isStarted()) {
            emitSnapshot(cmd.reqId);
            return;
          }
          void readiness.waitUntilStarted(snapshotReadyTimeoutMs).then((started) => {
            if (!started) {
              emitter.emit({
                kind: "cmdres",
                reqId: cmd.reqId,
                ok: false,
                err: SNAPSHOT_RETRY_ERROR,
              });
              return;
            }
            // Starting has just produced the snapshot that was asked for.
            emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true });
          });
          return;
        }
        case "resolve": {
          const result = resolveMirrorNode(
            nodeMirror,
            dependencies.getCrossOriginIframeMirror?.() ?? null,
            cmd.nodeId,
            frames,
          );
          if (result === null) {
            emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: false, err: "node not found" });
            return;
          }
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true, data: result });
          return;
        }
        case "rect": {
          const node = getMirrorNode(nodeMirror, cmd.nodeId);
          if (!isElement(node)) {
            emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: false, err: missing(cmd.nodeId) });
            return;
          }
          const rect = node.getBoundingClientRect();
          const rootPosition = toRootViewport(rect.x, rect.y, node.ownerDocument);
          const style = getComputedStyle(node);
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < innerHeight &&
            rect.left < innerWidth &&
            style.display !== "none" &&
            style.visibility !== "hidden";
          emitter.emit({
            kind: "cmdres",
            reqId: cmd.reqId,
            ok: true,
            data: {
              x: rootPosition.x,
              y: rootPosition.y,
              w: rect.width,
              h: rect.height,
              visible,
              // A frame's content starts inside its border.
              ...(isIframeElement(node)
                ? { borderLeft: node.clientLeft, borderTop: node.clientTop }
                : {}),
              ...(cmd.press === undefined ? {} : { press: pressPlace(node, cmd.press, wheelDom) }),
            },
          });
          return;
        }
        case "wheelpoint": {
          // Where the gateway's trusted wheel for this scroll up goes, decided from where the
          // page is now; null for no wheel.
          const scroller =
            cmd.nodeId === 0 ? document.scrollingElement : getMirrorNode(nodeMirror, cmd.nodeId);
          if (cmd.nodeId !== 0 && !isElement(scroller)) {
            emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: false, err: missing(cmd.nodeId) });
            return;
          }
          const data = isElement(scroller) ? scrollUpWheelPoint(scroller, cmd.y, wheelDom) : null;
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true, data });
          return;
        }
        case "scroll": {
          const own = cmd.nodeId === 0 ? null : getMirrorNode(nodeMirror, cmd.nodeId);
          if (cmd.nodeId !== 0 && !isElement(own)) {
            emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: false, err: missing(cmd.nodeId) });
            return;
          }
          const scroll = () => scrollTo(own as Element | null, cmd.x, cmd.y);
          const scroller = own ?? document.scrollingElement;
          if (scroller === null) scroll();
          else scrollAsPerson(scroller as Element, scroll, cmd.y, wheelDom);
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true });
          return;
        }
        case "value": {
          const node = getMirrorNode(nodeMirror, cmd.nodeId);
          if (!isValueControl(node)) {
            emitter.emit({
              kind: "cmdres",
              reqId: cmd.reqId,
              ok: false,
              // A field the page removed is gone, not some other kind of node.
              err: node === null ? "node not found" : "node is not a value control",
            });
            return;
          }
          const view = node.ownerDocument.defaultView;
          if (view === null) throw new Error("element has no window");
          let dispatchCheckedClick = false;
          if (cmd.checked !== undefined) {
            if (
              !(node instanceof view.HTMLInputElement) ||
              (node.type.toLowerCase() !== "checkbox" && node.type.toLowerCase() !== "radio")
            ) {
              throw new Error("checked state requires a checkbox or radio");
            }
            setNativeChecked(node, cmd.checked);
            dispatchCheckedClick = true;
          } else if (cmd.values !== undefined) {
            if (!(node instanceof view.HTMLSelectElement) || !node.multiple) {
              throw new Error("selected values require a multiple select");
            }
            setNativeSelectedValues(node, cmd.values);
          } else if (node.value !== cmd.value) {
            // Set again, a date or number the person has not finished (its value is "") is wiped.
            setNativeValue(node, cmd.value);
          }
          // React's ChangeEventPlugin observes checkbox/radio state through `click`, not `change`.
          // A base Event does not run native checkbox activation, so the state set above is stable.
          if (dispatchCheckedClick) {
            node.dispatchEvent(new Event("click", { bubbles: true, composed: true }));
          }
          node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          if (cmd.commit !== false) node.dispatchEvent(new Event("change", { bubbles: true }));
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true });
          return;
        }
        case "fence":
          fence ??= createFence({
            emitter,
            docId: emitter.docId ?? 0,
            getId: (node) => getNodeMirror().getId?.(node) ?? -1,
            document: dependencies.fenceDocument ?? document,
            ...(dependencies.fenceChannel ? { MessageChannel: dependencies.fenceChannel } : {}),
          });
          fence(cmd);
          return;
        case "caret-tail": {
          const host = focusedEditingHost(document);
          if (cmd.phase === "mark") {
            const fromEnd = host === null ? null : caretFromEnd(host);
            caretTail = host === null || fromEnd === null ? null : { host, fromEnd };
          } else {
            const mark = caretTail;
            caretTail = null;
            if (mark !== null && mark.host === host && placeCaretFromEnd(host, mark.fromEnd))
              revealCaret(host);
          }
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true });
          return;
        }
        case "ping":
          emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: true, data: "pong" });
          return;
        default:
          emitter.emit({
            kind: "cmdres",
            reqId: (cmd as AgentCmd).reqId,
            ok: false,
            err: `unknown command: ${String((cmd as { cmd?: unknown }).cmd)}`,
          });
      }
    } catch (e) {
      emitter.emit({ kind: "cmdres", reqId: cmd.reqId, ok: false, err: String(e) });
    }
  };
  return handler;
}
