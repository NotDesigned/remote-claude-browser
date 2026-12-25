/**
 * Stable boundary contracts between gateway components (browser / core / assets).
 *
 * Changing a signature here requires a coordinated protocol change, exactly like
 * packages/protocol. Private component helpers belong alongside their implementation; this file
 * is only for contracts that cross a boundary.
 */
import type { AgentCmdInput, AgentMsg, CmdRes } from "@mirror/protocol";

/** One attached CDP target (page or OOPIF). Produced by browser/launch.ts. */
export interface TargetRef {
  targetId: string;
  /** CDP flat-session id — all commands for this target go through it. */
  sessionId: string;
  type: "page" | "iframe";
  /**
   * targetId of the opener tab, when Chromium reports one (popups), or of the page an extension's
   * panel or tab belongs with (client-scope.ts).
   */
  openerTabId?: string;
  /** Opened behind the page its window shows, as Claude opens the tabs it works in. */
  behind?: boolean;
  /**
   * An extension's side panel: Chromium shows it beside `openerTabId`, in that page's window, and it
   * has no window of its own.
   */
  panel?: boolean;
  /** Owning attached target for an OOPIF, taken from its parent CDP session. */
  parentTargetId?: string;
  /** The Chromium browser context, when Chromium reports one (see client-scope temporary tabs). */
  browserContextId?: string;
  /** Its address as it attached: where a new tab is on its way to, with nothing shown yet. */
  address?: string;
}

/** Raw CDP command sender, bound to a browser connection. Owner: browser domain. */
export type CdpSend = (
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
) => Promise<unknown>;

/**
 * The browser-owned agent stream and command channel.
 * Consumers: gateway-core (hub ingests msgs; input relay sends cmds).
 */
export interface AgentLink {
  /**
   * Per-target ordered stream of reassembled AgentMsgs. Stale-docId rrweb events (arriving
   * after a newer `hello` on the same target) are already dropped (D1). The iterable ends on
   * target detach.
   */
  msgs(targetId: string): AsyncIterable<AgentMsg>;
  /**
   * Send an AgentCmd (reqId assigned internally). Resolves with the matching cmdres; rejects
   * after a 3s timeout or when the document navigates away (docId change) — never hangs.
   * With a frame id, it goes to that frame's agent rather than the one the target's bridge has.
   */
  sendCmd(targetId: string, cmd: AgentCmdInput, frameId?: string): Promise<CmdRes>;
  /**
   * Hears of a target whose current document lost a message on the way (a gap in its message
   * numbers, or a chunked message that never completed). Its stream goes on without it, so the
   * listener must bring the replay back with a fresh snapshot. Returns an unsubscribe function.
   */
  onStreamLoss?(listener: (targetId: string) => void): () => void;
}

/** Target lifecycle notifications. Owner: browser domain; consumer: gateway-core (tab hubs). */
export interface TargetEvents {
  onAttached(cb: (t: TargetRef) => void): void;
  onDetached(cb: (t: TargetRef) => void): void;
}
