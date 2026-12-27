/**
 * Brings one editing host of the live replay back in step with the page, in place.
 *
 * A contenteditable that the person types into is edited natively in the replay, and the page's own
 * changes to it are held back while they type (pipeline/echo.ts). When the two have gone apart (a
 * rich editor such as ProseMirror rewrote what was typed, or cleared itself after sending) the
 * replay used to be rebuilt whole from a snapshot: a new iframe, so the focused editor, its caret,
 * the keys typed meanwhile and a phone's soft keyboard all went with it.
 *
 * Instead the snapshot (with the deltas it carries) is cast into a hidden Replayer, and only the
 * editor's children are carried over into the live replay, with their rrweb ids, so that what the
 * page changes in them next applies. The editor element itself stays, and with it focus and the
 * keyboard; the caret is put back at the same distance from the end of the text, where typing goes
 * on. Anything this cannot do (no such editor in the snapshot, a different element by that id)
 * returns false, and the caller rebuilds the replay as before.
 */
import { Replayer } from "@rrweb/replay";
import { EventType, MIRROR_RECORD_CLASSES, type eventWithTime } from "@mirror/protocol";
import { caretFromEnd, caretToEnd, placeCaretFromEnd } from "./input/caret-tail";

type ReplayMirror = ReturnType<Replayer["getMirror"]>;

export interface EditablePatchOptions {
  /** The live replay that keeps the editor. */
  replayer: Pick<Replayer, "getMirror">;
  /** The editor's rrweb id. */
  nodeId: number;
  /**
   * A snapshot's events (Meta, FullSnapshot and the deltas after it), or a gateway's `subtree`
   * (Meta and a FullSnapshot of the path to the node).
   */
  events: readonly eventWithTime[];
  /** The page has its focus in the editor: where it was left here, the focus comes back. */
  isFocusedThere: boolean;
  /** Where the hidden replay is built for the moment it takes. */
  host: HTMLElement;
}

/** Gives each copied node the rrweb id of the node it was copied from. */
function adoptIds(copy: Node, original: Node, from: ReplayMirror, to: ReplayMirror): void {
  const meta = from.getMeta(original);
  if (meta !== null) to.add(copy, meta);
  let copied = copy.firstChild;
  let source = original.firstChild;
  while (copied !== null && source !== null) {
    adoptIds(copied, source, from, to);
    copied = copied.nextSibling;
    source = source.nextSibling;
  }
}

function sameAttributes(a: Element, b: Element): boolean {
  if (a.attributes.length !== b.attributes.length) return false;
  for (const attribute of a.attributes)
    if (b.getAttribute(attribute.name) !== attribute.value) return false;
  return true;
}

/** True when the editor now holds what the page's editor holds. */
export function patchEditable(options: EditablePatchOptions): boolean {
  const live = options.replayer.getMirror();
  const editor = live.getNode(options.nodeId);
  if (editor === null || editor.nodeType !== Node.ELEMENT_NODE || !editor.isConnected) return false;
  const events = options.events.filter(
    (event) => event.type !== EventType.Custom && event.type !== EventType.Plugin,
  );
  if (!events.some((event) => event.type === EventType.FullSnapshot)) return false;

  const stage = options.host.ownerDocument.createElement("div");
  // Laid out like the replay (some pages build their editor from what they measure), never seen.
  stage.style.cssText =
    "position:fixed;left:-200vw;top:0;width:100vw;height:100vh;visibility:hidden;pointer-events:none;contain:strict";
  stage.setAttribute("aria-hidden", "true");
  stage.inert = true;
  options.host.appendChild(stage);
  let hidden: Replayer | null = null;
  try {
    hidden = new Replayer(events as eventWithTime[], {
      root: stage,
      blockClass: MIRROR_RECORD_CLASSES.blockClass,
      UNSAFE_replayCanvas: false,
      mouseTail: false,
      useVirtualDom: false,
      pauseAnimation: false,
      showWarning: false,
      triggerFocus: false,
    });
    const firstTs = events[0]!.timestamp;
    const lastTs = events[events.length - 1]!.timestamp;
    hidden.play(Math.max(0, lastTs - firstTs + 1));
    hidden.pause();

    const source = hidden.getMirror().getNode(options.nodeId);
    if (source === null || source.nodeType !== Node.ELEMENT_NODE) return false;
    const target = editor as HTMLElement;
    if ((source as Element).tagName !== target.tagName) return false;

    const fromEnd = caretFromEnd(target);
    const isFocused = target.contains(target.ownerDocument.activeElement);
    const document = target.ownerDocument;
    // First, as most of the copies have the ids of the nodes they replace.
    for (const child of target.childNodes) live.removeNodeFromMap(child);
    const copies = [...source.childNodes].map((child) => {
      const copy = document.importNode(child, true);
      adoptIds(copy, child, hidden!.getMirror(), live);
      return copy;
    });
    target.replaceChildren(...copies);
    // The page's classes and attributes on the editor itself (an empty editor's placeholder).
    if (!sameAttributes(target, source as Element)) {
      for (const attribute of [...target.attributes])
        if (!(source as Element).hasAttribute(attribute.name))
          target.removeAttribute(attribute.name);
      for (const attribute of (source as Element).attributes)
        if (target.getAttribute(attribute.name) !== attribute.value)
          target.setAttribute(attribute.name, attribute.value);
    }
    // Where the editor has no focus (a press on a button took it), the caret in it is from before that. It
    // brings the focus back with it, and typing goes on at the end: not where the person has gone elsewhere.
    if (fromEnd !== null && isFocused) placeCaretFromEnd(target, fromEnd);
    else if (fromEnd !== null && options.isFocusedThere) caretToEnd(target);
    return true;
  } catch {
    return false;
  } finally {
    try {
      hidden?.destroy();
    } catch {
      // The stage goes below either way.
    }
    stage.remove();
  }
}
