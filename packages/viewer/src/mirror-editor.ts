/**
 * The catch-up of one editor of the page in view: the replay's editing host went apart from the
 * page's (pipeline/echo.ts holds the page's changes back while it is typed in), and its content is
 * taken anew from the page's, in place (editable-patch.ts), keeping focus, caret and keyboard.
 *
 * The gateway answers one with the editor's subtree (live tree) or the cached snapshot; mirror.ts
 * hands either on here first (accept). Whatever cannot be done in place asks for a fresh snapshot,
 * which rebuilds the page, but not under the fingers of someone typing. What would end an IME's
 * composition (a snapshot, a change that takes its field away) waits here too (holdRebuild).
 */
import type { Down, TabId } from "@mirror/protocol";
import { patchEditable } from "./editable-patch";
import { deepActiveElement, editingHostOf } from "./input/keys";
import type { LiveState } from "./mirror-replayer";

/** How long an editor's catch-up may take before the page is rebuilt instead. */
export const EDITABLE_PATCH_WAIT_MS = 5_000;
/** While the person is still typing, the editor is caught up, or the page rebuilt, this much later. */
export const EDITABLE_PATCH_RETRY_MS = 700;

type Answer = Extract<Down, { t: "snapshot" | "subtree" }>;

export interface EditorCatchUpOptions {
  container: HTMLElement;
  /** The page in view while its stream is whole: trusted, and no snapshot or catch-up due. */
  page(): LiveState | null;
  /** This page is still the one in view. */
  inView(live: LiveState): boolean;
  /** Asks for the editor's content; false when it could not be sent. */
  request(tab: TabId, reason: string, nodeId: number): boolean;
  rebuild(snapshot: Extract<Answer, { t: "snapshot" }>): void;
  /** Asks for a snapshot of the page in view, to rebuild it from. */
  recover(reason: string): void;
  /** The person typed so recently that the editor's text is still on its way to the page. */
  busy(): boolean;
  /** An IME's composition is open in the page, which a rebuild would end. */
  composing(): boolean;
  /**
   * An editor is about to be brought back in step, with new nodes under the caret. Whether the page has
   * its focus there.
   */
  patching(nodeId: number): boolean;
  /** And was. */
  patched(): void;
}

export interface EditorCatchUp {
  /** Mirror.reconcileEditable. */
  reconcile(reason: string, nodeId?: number): void;
  /** One is on its way for the tab. */
  awaiting(tab: TabId): boolean;
  /**
   * Whether this is the answer awaited, which is then taken: one for the page in view, in its
   * epoch. It is patched in only where it stands exactly where the page does.
   */
  accept(message: Answer): boolean;
  /** The one on its way, if any, no longer applies. */
  cancel(): void;
  /** Rebuilds the page in view (`go`) once no composition is open in it: that replaces any other. */
  holdRebuild(live: LiveState, go: () => void): void;
  /** A composition ended: what waited for that is done now, not at its next look. */
  goOn(): void;
  /** The page in view goes: nothing waits for its editors any more. */
  reset(): void;
}

export function createEditorCatchUp(options: EditorCatchUpOptions): EditorCatchUp {
  let pending: {
    tab: TabId;
    nodeId: number;
    reason: string;
    timer: ReturnType<typeof setTimeout>;
    /** Asked for again while this one was on its way: the page changed since it was taken. */
    again?: boolean;
  } | null = null;
  /** One came while the person typed, and another is asked for once they pause. */
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** The editor last caught up, and the page it is in. */
  let last: { live: LiveState; nodeId: number } | null = null;
  /** A rebuild waiting for the person to pause: when it looks again, and how. */
  let rebuild: { timer: ReturnType<typeof setTimeout>; look: () => void } | null = null;

  const cancel = () => {
    if (pending !== null) clearTimeout(pending.timer);
    pending = null;
    clearTimeout(retry);
  };
  const cancelRebuild = () => {
    if (rebuild !== null) clearTimeout(rebuild.timer);
    rebuild = null;
  };

  /** Rebuilds the page in view (`go`) once it can: the last one asked for is the one done. */
  const rebuildOnce = (live: LiveState, blocked: () => boolean, go: () => void) => {
    cancelRebuild();
    if (!options.inView(live)) return;
    if (!blocked()) return go();
    const look = () => rebuildOnce(live, blocked, go);
    rebuild = { timer: setTimeout(look, EDITABLE_PATCH_RETRY_MS), look };
  };
  /** Once the person pauses (their input acknowledged). */
  const rebuildWhenIdle = (live: LiveState, reason: string) =>
    rebuildOnce(live, options.busy, () => options.recover(reason));

  /** The recorder id of the editing host around the replay's focused element. */
  const focusedEditor = (live: LiveState): number | null => {
    const document = live.replayer.iframe.contentDocument;
    const host = document === null ? null : editingHostOf(deepActiveElement(document));
    const nodeId = host === null ? -1 : live.replayer.getMirror().getId(host);
    return nodeId < 0 ? null : nodeId;
  };

  const isEditor = (live: LiveState, nodeId: number): boolean => {
    const node = live.replayer.getMirror().getNode(nodeId) as HTMLElement | null;
    return node?.nodeType === 1 && node.isContentEditable === true && node.isConnected;
  };

  const reconcile = (reason: string, target?: number) => {
    const live = options.page();
    if (live === null) {
      cancel();
      options.recover(reason);
      return;
    }
    // The editor last caught up stands in for a focused one: a press on the page's send button
    // takes the replay's focus off it, and its catch-up is still that editor's.
    const known = target ?? (last?.live === live ? last.nodeId : undefined);
    const focused = focusedEditor(live);
    const here = known !== undefined && isEditor(live, known) ? known : null;
    const nodeId = target === undefined ? (focused ?? here) : (here ?? focused);
    if (nodeId === null) {
      // The editor is no longer in the page in view, and none has focus: the page removed it (a
      // composer mounted anew on sending), and nothing is left to bring back in step.
      if (known !== undefined) return;
      cancel();
      options.recover(reason);
      return;
    }
    last = { live, nodeId };
    if (pending !== null) {
      // The one on its way may predate what made this one necessary: another follows it.
      pending.again = true;
      return;
    }
    if (!options.request(live.tab, reason, nodeId)) {
      options.recover(reason);
      return;
    }
    pending = {
      tab: live.tab,
      nodeId,
      reason,
      timer: setTimeout(() => {
        pending = null;
        rebuildWhenIdle(live, `${reason}: no catch-up`);
      }, EDITABLE_PATCH_WAIT_MS),
    };
  };

  return {
    reconcile,
    awaiting: (tab) => pending?.tab === tab,
    accept(message) {
      const asked = pending;
      const live = options.page();
      if (asked === null || asked.tab !== message.tab) return false;
      if (live === null || live.tab !== message.tab || live.epoch !== message.epoch) return false;
      cancel();
      if (message.seq !== live.nextSeq - 1) {
        if (message.t === "snapshot") options.rebuild(message);
        else options.recover(`${asked.reason}: subtree out of step`);
        return true;
      }
      // The rest of the page is the same in both: the replay has applied all it was given.
      if (options.busy()) {
        // Text typed since is not in the catch-up: taking it now would take those keys away.
        retry = setTimeout(() => {
          if (options.inView(live)) reconcile(asked.reason, asked.nodeId);
        }, EDITABLE_PATCH_RETRY_MS);
        return true;
      }
      const isFocusedThere = options.patching(asked.nodeId);
      const patched = patchEditable({
        replayer: live.replayer,
        nodeId: asked.nodeId,
        events: message.data,
        isFocusedThere,
        host: options.container,
      });
      if (!patched) {
        rebuildWhenIdle(live, `${asked.reason}: editor not patched`);
        return true;
      }
      options.patched();
      if (asked.again === true && options.inView(live)) reconcile(asked.reason, asked.nodeId);
      return true;
    },
    cancel,
    holdRebuild(live, go) {
      cancel();
      rebuildOnce(live, options.composing, go);
    },
    goOn: () => rebuild?.look(),
    reset() {
      cancel();
      cancelRebuild();
      last = null;
    },
  };
}
