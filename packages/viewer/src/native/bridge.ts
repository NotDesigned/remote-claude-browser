/**
 * What a native view needs from the running mirror: the replay's document, a call after each
 * applied batch, and trusted input on the remote page (a touch tap on an element's node, keys, text).
 * The view never edits the replay; the remote page stays the one source of what it shows.
 */
import { Mod, type TabId, type Up } from "@mirror/protocol";
import { keyMessage } from "../input/encode";
import { pointerAnchors, pointerPosition, resolvePointerTarget } from "../input/pointer";

export interface NativeBridge {
  tab(): TabId | null;
  /** The active tab's replayed document, or null while there is none. */
  doc(): Document | null;
  /** Called at most once a frame after the replay changed. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** A touch tap on the element's node on the remote page; false when it could not go out. */
  tap(element: Element): boolean;
  /** The replay node id of an element of the replay, or -1. */
  nodeId(node: Node): number;
  /** The current replay's element for a node id: a resync replaces the replay's document. */
  element(nodeId: number): Element | null;
  /** One key press (down, then up). */
  press(key: string, code: string, mods?: number): boolean;
  /** Text as the keyboard inserts it (trusted `Input.insertText`). */
  insert(text: string): boolean;
  /** Select all in the remote page's focused field; the gateway uses the page's platform keys. */
  selectAll(): boolean;
}

export interface NativeBridgeOptions {
  tab(): TabId | null;
  iframe(): HTMLIFrameElement | null;
  nodeId(node: Node): number;
  node(nodeId: number): Node | null;
  send(message: Up): boolean;
  rootDoc: Document;
}

export interface NativeBridgeHost extends NativeBridge {
  /** The runtime applied a batch: listeners hear of it on the next frame. */
  applied(): void;
  dispose(): void;
}

export function createNativeBridge(options: NativeBridgeOptions): NativeBridgeHost {
  const listeners = new Set<() => void>();
  let frame: number | null = null;
  const doc = () => options.iframe()?.contentDocument ?? null;
  const press = (key: string, code: string, mods = 0) => {
    const tab = options.tab();
    if (tab === null) return false;
    const down = options.send(keyMessage(tab, "down", key, code, mods));
    return options.send(keyMessage(tab, "up", key, code, mods)) && down;
  };
  return {
    tab: options.tab,
    doc,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    applied() {
      if (frame !== null || listeners.size === 0) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        for (const listener of [...listeners]) listener();
      });
    },
    tap(element) {
      const tab = options.tab();
      const replay = doc();
      if (tab === null || replay === null || element.ownerDocument !== replay) return false;
      const target = resolvePointerTarget(element, options.nodeId);
      if (target === null) return false;
      const { left, top, width, height } = target.rect;
      const point = { clientX: left + width / 2, clientY: top + height / 2 };
      const position = pointerPosition(point, target, replay, options.rootDoc);
      const anchors = pointerAnchors(point, target, options.nodeId);
      const common = { t: "ptr", tab, pointerType: "touch", ...position, mods: 0 } as const;
      return (
        options.send({ ...common, kind: "move", buttons: 0 }) &&
        options.send({
          ...common,
          kind: "down",
          ...(anchors.length > 0 ? { anchors } : {}),
          button: 0,
          buttons: 1,
          clicks: 1,
        }) &&
        options.send({ ...common, kind: "up", button: 0, buttons: 0, clicks: 1 })
      );
    },
    nodeId: options.nodeId,
    element(nodeId) {
      const node = nodeId < 0 ? null : options.node(nodeId);
      return node !== null && node.nodeType === 1 ? (node as Element) : null;
    },
    press,
    insert(text) {
      const tab = options.tab();
      return tab !== null && text !== "" && options.send({ t: "text", tab, insert: text });
    },
    selectAll: () => press("a", "KeyA", Mod.Ctrl),
    dispose() {
      if (frame !== null) cancelAnimationFrame(frame);
      listeners.clear();
    },
  };
}
