/**
 * The workspaces' viewers: who is connected to which session, the WebSocket server's callbacks
 * (upgrade, join, leave, each viewer message) and the messages they send to a workspace's browser.
 * Sessions reach their viewers through publish().
 */
import {
  CAP_LINK,
  CAP_LIVE_TREE,
  decodeCursorTriples,
  decodeResumeCursors,
  encodeMsg,
  hiddenKeepMs,
  isInputUp,
  LOCAL_RESYNC_REASON,
  resyncNode,
  SESSION_ASLEEP_CODE,
  SESSION_ENDED_CODE,
  SESSION_UNAVAILABLE_CODE,
  type Down,
  type ServerStatusMsg,
  type TabId,
  type Up,
  VIEWER_HIDDEN_CODE,
} from "@mirror/protocol";
import { pageSyncMetrics } from "../hub/live-tree/metrics";
import type { TabHub } from "../hub/tabhub";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { isOwnOrigin } from "../auth/origin";
import type { SessionAccess } from "../auth/session-access";
import { sendVoice, type VoiceTarget } from "../browser/account-pool";
import type { VoiceAgentMsg } from "../browser/agentlink";
import type { PageAsks } from "../page-asks";
import type { PixelCapacity } from "../px-capacity";
import type { ClientRuntime } from "../session/client-runtime";
import { ClientSessionError } from "../session/clients";
import type { ClientSessions, SessionRuntimeRegistry } from "../session/runtime-registry";
import { createRoleManager, type RoutedUp } from "./roles";
import { createWsServer, type ViewerUp } from "./server";
import { atMost, micLine } from "./viewer-log";
import type { ViewerConn, ViewerConnOpts } from "./viewerconn";

/** A session that is only not there at this moment, or not this page's any more: it finds out. */
const TRY_AGAIN = new Set([
  "CLIENT_CLOSING",
  "CLIENT_FORBIDDEN",
  "PROFILE_CLOSING",
  "SERVICE_STOPPING",
]);

/** Frames wait before encoding beyond this, since a viewer cannot skip one once it is encoded. */
const VIDEO_BACKLOG_BYTES = 512 * 1024;

/**
 * One viewer asking this many whole catch-ups of one tab and epoch within the window makes the
 * gateway check its tree against the page (storm breaker).
 */
export const CATCH_UP_STORM_COUNT = 3;
export const CATCH_UP_STORM_MS = 60_000;

/**
 * A hidden page in picture mode keeps its window on the display, in one of its few places: for so
 * long.
 */
export const HIDDEN_PICTURE_MS = 5 * 60_000;
/** The picture of a page that lost its connection waits this long for it to come back. */
export const LOST_PICTURE_MS = 15_000;

export interface ViewerHubDeps {
  server: HttpServer;
  e2e: boolean;
  publicOrigin: string | undefined;
  access: Pick<SessionAccess<ClientRuntime>, "sessionGrant" | "ownsSession" | "currentUser">;
  /** The login and device cookies a WebSocket upgrade needs (not checked for e2e fixtures). */
  upgradeSignedIn(request: IncomingMessage): boolean;
  registry: Pick<SessionRuntimeRegistry<ClientRuntime>, "get" | "ensure" | "isClosing" | "sids">;
  sessions: Pick<ClientSessions, "get">;
  pixelCapacity: PixelCapacity;
  status(sid?: string): ServerStatusMsg;
  /** A viewer came back to the session: its idle clock restarts. */
  touch(sid: string): void;
  /** The viewer build identifier, read again for each connection. */
  build(): string | undefined;
  isStopping(): boolean;
  /** What pages wait for its driver with, and the answers (page-asks.ts). */
  asks?: Pick<PageAsks, "resend" | "answer">;
  /** Someone started or stopped looking at the session (a viewer connected or left). */
  onPresence?(sid: string): void;
  /** The hubs keep live trees (MIRROR_LIVE_TREE): `hello.caps` says so, and catch-ups use them. */
  liveTree?: boolean;
  /** Each viewer connection's options; only tests set them (to shorten the catch-up interval). */
  viewerConn?: ViewerConnOpts;
  /** Where the lines about connections go (viewer-log.ts); the gateway's log. */
  log?: (line: string) => void;
  report(message: string, error: unknown): void;
}

interface Connection {
  viewer: ViewerConn;
  sid: string;
  userId: string;
  authorized(): boolean;
}

export type ViewerHub = ReturnType<typeof createViewerHub>;

/**
 * For a page opened before the upgrade (0.7.3 and earlier) until it is reloaded: listing these has
 * its viewer number its input and type the one way left. This build's viewer reads none of them.
 */
const EARLIER_VIEWER_CAPS = ["ack1", "hybridin1", "hybriddef1"];

/** Sends one message to one viewer, serialized for it alone. */
const sendOne = (viewer: ViewerConn, message: Down): boolean =>
  viewer.send(message, encodeMsg(message));

export function createViewerHub(deps: ViewerHubDeps) {
  const { registry, access, pixelCapacity, report } = deps;
  const viewerIds = new WeakMap<ViewerConn, string>();
  const viewers = new Map<string, Connection>();
  /** Tabs whose page is using its microphone (and their session), for a viewer that connects. */
  const micTabs = new Map<string, string>();
  const logMic = atMost(10, (line) => console.log(line));
  let nextViewer = 1;
  const hasViewer = (sid: string) =>
    [...viewers.values()].some((connection) => connection.sid === sid);
  const isTalking = (sid: string) => [...micTabs.values()].includes(sid);
  /** Someone sees the session: a hidden page only keeps its connection. */
  const isSeen = (sid: string) =>
    [...viewers.values()].some(({ sid: own, viewer }) => own === sid && !viewer.hidden);
  /**
   * Sessions someone is using: a page in view, or a hidden one that listens and is heard. Any other
   * hidden page counts as offline, as it did when it closed its connection: a session's pages cost
   * hundreds of megabytes, and nobody closes the browser tabs they have left.
   */
  const onlineSessions = () =>
    new Set([...viewers.values()].flatMap(({ sid }) => (isSeen(sid) || isTalking(sid) ? sid : [])));
  const caps = [...EARLIER_VIEWER_CAPS, CAP_LINK, ...(deps.liveTree ? [CAP_LIVE_TREE] : [])];
  /**
   * Whole catch-ups each viewer asked for, per tab, in the epoch they were counted in, for the
   * storm breaker. Only the latest epoch is kept: epochs only move forward.
   */
  const catchUpTimes = new WeakMap<ViewerConn, Map<TabId, { epoch: number; times: number[] }>>();
  const noteWholeCatchUp = (viewer: ViewerConn, hub: TabHub) => {
    pageSyncMetrics.catchUp.synth += 1;
    let byTab = catchUpTimes.get(viewer);
    if (byTab === undefined) catchUpTimes.set(viewer, (byTab = new Map()));
    const now = Date.now();
    const counted = byTab.get(hub.tabId);
    // A new epoch is a new document: its count starts from nothing.
    const times = (counted?.epoch === hub.epoch ? counted.times : []).filter(
      (at) => now - at < CATCH_UP_STORM_MS,
    );
    times.push(now);
    byTab.set(hub.tabId, { epoch: hub.epoch, times });
    // One viewer keeps going apart from the tree it is served: check the tree against the page.
    if (times.length >= CATCH_UP_STORM_COUNT) {
      byTab.set(hub.tabId, { epoch: hub.epoch, times: [] });
      hub.suspect();
    }
  };
  /** This viewer's own catch-up of one tab from the live tree (editorCatchUp), else its state. */
  const treeCatchUp = (viewer: ViewerConn, hub: TabHub, node: number | undefined) => (): Down[] => {
    const own = hub.editorCatchUp(viewer.cursorFor(hub.tabId), node);
    if (own !== null) return own;
    noteWholeCatchUp(viewer, hub);
    return hub.joinPayload();
  };
  const roles = createRoleManager({
    // Read for each connection, so a viewer build replaced on disk is picked up without
    // restarting the gateway.
    build: deps.build,
    caps: () => caps,
    onDriverChange(change) {
      const runtime = registry.get(change.sessionId);
      if (runtime && change.viewport) runtime.viewport.handle(change.to, change.viewport);
      deps.asks?.resend(change.sessionId);
    },
  });
  /** A tab's state, for one viewer that shows it again: what it lacks if it holds the tab still. */
  const showTab = (viewer: ViewerConn, tab: TabId, hub: TabHub) => {
    viewer.cancelCatchUp(tab);
    const held = viewer.heldCursor(tab);
    if (held !== undefined && hub.canResume(held.epoch, held.nextSeq)) {
      pageSyncMetrics.catchUp.tail += 1;
      viewer.sendCatchUp([
        ...hub.joinPayload(held),
        { t: "caught-up", tab, epoch: hub.epoch, seq: hub.seq },
      ]);
      return;
    }
    pageSyncMetrics.catchUp.synth += 1;
    viewer.sendCatchUp(hub.joinPayload());
  };
  const paramsOf = (request: IncomingMessage) =>
    new URL(request.url ?? "/", "http://local").searchParams;
  const sidFromRequest = (request: IncomingMessage) => paramsOf(request).get("sid") ?? undefined;

  function publish(sid: string, message: Down) {
    if (deps.isStopping() || registry.isClosing(sid)) return;
    ws.fanout.publishToSession(sid, message);
  }
  function broadcastStatus() {
    if (deps.isStopping()) return;
    for (const sid of registry.sids()) publish(sid, deps.status(sid));
  }
  async function stopPixels(runtime: ClientRuntime) {
    const tab = runtime.tabs.activeTabId;
    if (tab !== undefined) await runtime.pixels.handle({ t: "mode", tab, mode: "dom" });
  }

  /**
   * Whether a message names no tab, or one of this session's. An asleep tab has no target behind
   * it; the tab strip can still activate or close it. The mode is the session's, not that tab's.
   */
  const reachesTab = (runtime: ClientRuntime, message: ViewerUp): boolean =>
    !("tab" in message) ||
    message.t === "mode" ||
    message.tab === "" ||
    runtime.browser.ownsTarget(message.tab) ||
    (message.t === "nav" &&
      (message.action === "activate" || message.action === "close") &&
      runtime.tabs.standsForTab(message.tab));

  /** One viewer message for the session's browser, once its role allowed it. */
  async function handle(runtime: ClientRuntime, id: string, message: RoutedUp) {
    switch (message.t) {
      case "ptr":
      case "key":
      case "text":
      case "value":
      case "scroll":
        if (runtime.recovery.isBlocked(message.tab) || runtime.dialogs.waits(message.tab))
          runtime.acks.refuse(id, message);
        else await runtime.input(id, message);
        return;
      case "view":
      case "view-ack":
        runtime.viewport.handle(id, message);
        // A viewer that has just come back needs to know the page is still listening.
        if (message.t === "view" && micTabs.has(message.tab))
          publish(runtime.sid, { t: "mic", tab: message.tab, on: true });
        return;
      case "mic-pcm":
        if (message.report === undefined)
          sendVoice(runtime.account, message.tab, { pcm: message.pcm });
        else logMic(runtime.sid, micLine(runtime.sid, message.report));
        return;
      case "mic-state":
        if (!message.ok) {
          logMic(runtime.sid, `voice: ${runtime.sid} microphone was not allowed, or there is none`);
          micTabs.delete(message.tab);
        }
        // A yes that no page waits for any more: only what is known here is switched off again later.
        else if (!micTabs.has(message.tab))
          return publish(runtime.sid, { t: "mic", tab: message.tab, on: false });
        sendVoice(runtime.account, message.tab, { state: message.ok });
        return;
      case "held":
        viewers.get(id)?.viewer.setHeld(decodeCursorTriples(message.tabs));
        return;
      case "resync-req":
        catchUp(runtime, id, message);
        return;
      case "vid-key":
        runtime.pixels.requestKeyframe(message.tab);
        return;
      case "mode": {
        // It is for the tab in front, which may be on its way there: the one it names may have closed.
        await runtime.tabs.settled();
        const front = runtime.tabs.activeTabId;
        if (front === undefined || runtime.recovery.isBlocked(front)) return;
        // Its size and its picture change once the page goes on, if both are still there then.
        await runtime.dialogs.answered(front);
        const tab = runtime.tabs.activeTabId;
        if (!roles.isDriver(id) || tab === undefined) return;
        await runtime.pixels.handle({ ...message, tab });
        publish(runtime.sid, { t: "px-capacity", available: pixelCapacity.available() });
        return;
      }
      case "rtc-sig":
        await runtime.rtc?.handleViewer(id, message);
        return;
      case "nav":
        await navigate(runtime, message);
        return;
      case "notify-permission":
      case "notify-event":
      case "notify-answer":
        // They come on the notification feed's POST route, never here.
        return;
      case "page-answer":
        deps.asks?.answer(runtime.sid, message.id, message.answer, message.mute === true);
        return;
      default:
        message satisfies never;
    }
  }

  async function navigate(runtime: ClientRuntime, message: Extract<Up, { t: "nav" }>) {
    // The page goes only once it has all that was typed, however far it is behind: the person saw that
    // whole, and a site keeps a draft.
    const leave = (go: () => Promise<void>) =>
      runtime.navigation.leave(message.tab, runtime.input.handled(message.tab), go);
    const run = () => {
      switch (message.action) {
        case "newtab":
        case "activate":
          return bringToFront(runtime, message);
        case "claude":
          return openClaudePanel(runtime, message.tab);
        case "ungroup":
          return runtime.browser.ungroup(message.tab);
        case "close":
          // Not in the tabs' turn, where the other tabs would wait with it.
          return leave(() =>
            runtime.tabs.handle(message, async () => runtime.dialogs.onClose(message.tab)),
          );
        default:
          return leave(() =>
            runtime.dialogs.leave(message.tab, () => runtime.navigation.handle(message)),
          );
      }
    };
    // An address that does not load is an ordinary outcome, shown as a failed page, and so is a page
    // that closed itself just before: the tab list says so. Letting this propagate would close the
    // viewer's connection, which is how it would hear about either.
    await run().catch((error) => report("client navigation failed", error));
  }

  /** Meanwhile everything goes on: the other tab commands, and a picture until the panel is there. */
  async function openClaudePanel(runtime: ClientRuntime, tab: TabId) {
    const say = (failed: boolean) => publish(runtime.sid, { t: "claude-panel", failed });
    say(false);
    try {
      const panel = await runtime.browser.openClaudePanel(tab);
      await bringToFront(runtime, { t: "nav", tab: panel, action: "activate" });
    } catch (error) {
      say(true);
      throw error;
    }
  }

  /** Another tab, a new one or `message.tab`, takes the place of the one in front. */
  const bringToFront = (runtime: ClientRuntime, message: Extract<Up, { t: "nav" }>) =>
    runtime.tabs
      .handle(message, async () =>
        // First, as a page that waits for an answer would hold up what ends its picture.
        runtime.dialogs.onFront(message.action === "activate" ? message.tab : undefined),
      )
      // The same one as before, if it came to nothing.
      .finally(() => runtime.dialogs.onFront(runtime.tabs.activeTabId));

  function catchUp(runtime: ClientRuntime, id: string, message: Extract<Up, { t: "resync-req" }>) {
    ws.fanout.flushSession(runtime.sid);
    const hub = runtime.tabs.hubFor(message.tab);
    const viewer = viewers.get(id)?.viewer;
    // With the live tree, any viewer's resync is its own: answered from the gateway's state,
    // never by asking the page for a snapshot that every viewer would rebuild from.
    if (deps.liveTree && hub !== undefined && hub.treeState !== "off" && viewer !== undefined) {
      // An editor's (naming its node) is built from what this viewer was sent: the tab's deltas
      // keep going to it while the catch-up waits.
      const node = resyncNode(message.node);
      viewer.requestCatchUp(message.tab, treeCatchUp(viewer, hub, node), node !== undefined);
      return;
    }
    // This viewer's typing echo went its own way; the stream itself is fine, so the cached
    // state answers it without making every viewer rebuild from a new page snapshot.
    if (message.reason === LOCAL_RESYNC_REASON && hub !== undefined && viewer !== undefined) {
      viewer.requestCatchUp(message.tab, () => hub.joinPayload(), true);
      return;
    }
    hub?.requestSnapshot("resync");
  }

  const ws = createWsServer({
    server: deps.server,
    replaceSessionOnConnect: true,
    requireConnectionKey: true,
    // The tab in front, and no other: a page takes in no other, and asks for one as it shows it.
    hubsForSession(sid) {
      const tabs = registry.get(sid)?.tabs;
      const hub = tabs?.hubFor(tabs.activeTabId ?? "");
      return hub === undefined ? [] : [hub];
    },
    liveTree: deps.liveTree === true,
    viewerConn: deps.viewerConn,
    log: deps.log,
    sessionForRequest: (request) => {
      const sid = sidFromRequest(request);
      return sid && access.sessionGrant(request, sid)?.runtime ? sid : undefined;
    },
    authorizeUpgrade: async (request) => {
      if (!deps.e2e && !deps.upgradeSignedIn(request)) return false;
      // Browsers always send Origin on a WebSocket handshake; without a configured public
      // origin it must at least name the host the handshake was sent to.
      if (!isOwnOrigin(request.headers.origin, request.headers.host, deps.publicOrigin))
        return false;
      const sid = sidFromRequest(request);
      if (!sid || !access.sessionGrant(request, sid)) return false;
      try {
        await registry.ensure(sid);
        return !!access.sessionGrant(request, sid);
      } catch (error) {
        report("client websocket unavailable", error);
        if (error instanceof ClientSessionError && TRY_AGAIN.has(error.code)) return false;
        return { code: SESSION_UNAVAILABLE_CODE, reason: "its browser did not start" };
      }
    },
    onConnection(viewer, request, sid, resumable) {
      const id = `viewer-${nextViewer++}`;
      viewerIds.set(viewer, id);
      viewers.set(id, {
        viewer,
        sid,
        userId: access.currentUser(request)!.id,
        authorized: () => access.ownsSession(request, sid),
      });
      deps.touch(sid);
      const runtime = registry.get(sid)!;
      // A reconnect whose replay position is still buffered keeps its geometry agreement: the
      // epoch did not change, so this viewer identity inherits the acknowledgement directly. One
      // that cannot inherit it is not resumed at all: its join payload then carries a snapshot,
      // as its `hello` says, rather than deltas the viewer would wait in vain to see completed.
      const accepted = resumable.filter((cursor) =>
        runtime.viewport.gate.inheritAgreement(id, cursor.tab),
      );
      const resumed = accepted.map((cursor) => cursor.tab);
      const params = paramsOf(request);
      const input = params.get("input");
      const page = input === null ? null : params.get("connectionKey");
      const taken = runtime.acks.greet(id, page ?? undefined, decodeResumeCursors(input));
      roles.connect({
        sessionId: sid,
        inviteRole: "driver",
        viewerId: id,
        send: (message, serialized) => viewer.send(message, serialized),
        viewportLimit: deps.sessions.get(sid)?.phone ? undefined : runtime.account.identity.screen,
        resumed,
        taken,
      });
      const mode = {
        t: "mode",
        tab: runtime.tabs.activeTabId ?? "",
        mode: runtime.pixels.modeFor(runtime.tabs.activeTabId ?? "") ?? "dom",
      } as const;
      sendOne(viewer, mode);
      for (const message of runtime.recovery.status()) sendOne(viewer, message);
      for (const message of runtime.navigation.states()) sendOne(viewer, message);
      // After `hello`, which resets the viewer's idea of every tab's field sync.
      for (const message of runtime.input.valueStatusMessages()) sendOne(viewer, message);
      sendOne(viewer, { t: "px-capacity", available: pixelCapacity.available() });
      sendOne(viewer, deps.status(sid));
      if (roles.isDriver(id)) deps.asks?.resend(sid);
      broadcastStatus();
      deps.onPresence?.(sid);
      void runtime.tabs
        .tabsMessage()
        .then((message) => sendOne(viewer, message))
        .catch((error) => report("client tabs unavailable", error));
      return accepted;
    },
    keepHiddenFor(sid, phone, hiddenMs) {
      // Asked again after that: the conversation may be over.
      if (isTalking(sid)) return HIDDEN_PICTURE_MS;
      const keepMs = hiddenKeepMs(phone);
      return (pixelCapacity.holder(sid) ? Math.min(keepMs, HIDDEN_PICTURE_MS) : keepMs) - hiddenMs;
    },
    onVisibility(viewer, sid) {
      const runtime = registry.get(sid);
      runtime?.pixels.seenChanged();
      if (!viewer.hidden && runtime !== undefined) {
        deps.touch(sid);
        const tab = runtime.tabs.activeTabId;
        const hub = tab === undefined ? undefined : runtime.tabs.hubFor(tab);
        if (hub !== undefined && viewer.canCatchUp) showTab(viewer, hub.tabId, hub);
      }
      broadcastStatus();
      deps.onPresence?.(sid);
    },
    onDisconnection(viewer, sid) {
      const id = viewerIds.get(viewer);
      if (!id) return;
      roles.disconnect(id);
      viewers.delete(id);
      const runtime = registry.get(sid);
      runtime?.viewport.removeViewer(id);
      runtime?.rtc?.removeViewer(id);
      if (runtime && !hasViewer(sid)) {
        for (const hub of runtime.tabs.hubs()) runtime.input.viewerLeft(hub.tabId);
        runtime.pixels.seenChanged();
        // Whoever is back by then goes on with the picture where it was.
        setTimeout(() => {
          if (hasViewer(sid) || registry.get(sid) !== runtime) return;
          void stopPixels(runtime).catch((error) => report("disconnected pixel cleanup", error));
        }, LOST_PICTURE_MS).unref();
      }
      broadcastStatus();
      deps.onPresence?.(sid);
    },
    async onUp(viewer, message, sid) {
      const id = viewerIds.get(viewer),
        connection = id ? viewers.get(id) : undefined;
      if (!id || !connection || !connection.authorized() || registry.isClosing(sid)) return;
      const runtime = registry.get(sid);
      if (!runtime) return;
      // A valid driver is still forbidden from naming another client's CDP target. What is refused is
      // still answered: input in the tab's queue, as an ack must not cover input still queued before
      // it, and a switch by the next tab list.
      const refuse = () => {
        if (isInputUp(message)) runtime.acks.refuse(id, message);
        else if (message.t === "nav" && message.action === "activate") runtime.tabs.refuse(message);
      };
      if (!reachesTab(runtime, message)) return refuse();
      if (isInputUp(message) && !runtime.acks.take(id, message)) return;
      const routed = await roles.routeUp(id, message, (forwarded) =>
        handle(runtime, id, forwarded),
      );
      // From a viewer that no longer drives (it was on its way when the role moved).
      if (routed === "dropped") refuse();
    },
  });
  // Full snapshots are the heavy part of page sync: how often, why, how big and how slow.
  ws.fanout.onSnapshot = (sid, message, bytes) => {
    const ms = registry.get(sid)?.tabs.hubFor(message.tab)?.lastSnapshotMs;
    console.log(
      `snapshot: ${sid} ${message.reason ?? "page"} ${(bytes / 1048576).toFixed(1)} MB` +
        (ms === null || ms === undefined ? "" : ` in ${ms} ms`),
    );
  };

  /**
   * A tab became the active one: each viewer of the session gets what it lacks of it, at once
   * and in order after the `tabs` message. A viewer that still holds the tab's replay within the
   * tail gets the tail and `caught-up`; any other gets the tab's state.
   */
  function catchUpViewers(sid: string, tab: TabId, hub: TabHub): void {
    if (deps.isStopping() || registry.isClosing(sid)) return;
    ws.fanout.flushSession(sid);
    for (const connection of viewers.values())
      if (connection.sid === sid && connection.viewer.canCatchUp)
        showTab(connection.viewer, tab, hub);
  }

  return {
    publish,
    catchUpViewers,
    broadcastStatus,
    onlineSessions,
    /** How many devices have a viewer connected. */
    onlineOwnerCount(): number {
      const owners = new Set<string>();
      for (const sid of onlineSessions()) {
        const owner = deps.sessions.get(sid)?.owner;
        if (owner !== undefined) owners.add(owner);
      }
      return owners.size;
    },
    isDriver: (viewerId: string, sid: string) =>
      roles.isDriver(viewerId) && viewers.get(viewerId)?.sid === sid,
    isSeen,
    /**
     * A session in view needs one of the few places on the displays: the pictures nobody sees give
     * theirs up. Their pages connect again once they are shown, and ask for the picture then.
     */
    yieldPictures(): void {
      for (const sid of registry.sids()) {
        const runtime = registry.get(sid);
        if (runtime === undefined || !pixelCapacity.holder(sid) || isSeen(sid)) continue;
        for (const connection of [...viewers.values()])
          if (connection.sid === sid)
            ws.closeViewer(connection.viewer, VIEWER_HIDDEN_CODE, "its picture gave way");
        void stopPixels(runtime).catch((error) => report("unseen pixel cleanup", error));
      }
    },
    backlogged: (sid: string) =>
      [...viewers.values()].some(
        (connection) =>
          connection.sid === sid && connection.viewer.socket.bufferedAmount > VIDEO_BACKLOG_BYTES,
      ),
    /** A viewer's video frames wait on their way to it. */
    behind: (sid: string) =>
      [...viewers.values()].some(
        (connection) => connection.sid === sid && connection.viewer.videoBehind,
      ),
    sendViewer(viewerId: string, sid: string, message: Down): boolean {
      const connection = viewers.get(viewerId);
      return connection?.sid === sid ? sendOne(connection.viewer, message) : false;
    },
    /** Sends to the viewer that drives the session; false when there is none. */
    sendDriver(sid: string, message: Down): boolean {
      for (const [id, connection] of viewers)
        if (connection.sid === sid && roles.isDriver(id))
          return sendOne(connection.viewer, message);
      return false;
    },
    /** A page of the session started or stopped using its microphone, or sent sound. */
    onVoice(sid: string, tab: string, message: VoiceAgentMsg, account: VoiceTarget): void {
      if ("audio" in message) {
        // Two sources at the same moment are how one sentence is heard twice.
        if (message.from !== undefined) console.log(`voice: ${sid} heard from ${message.from}`);
        // A hidden page is silent, as it was without a connection; not one someone talks to.
        if (isSeen(sid) || isTalking(sid)) publish(sid, { t: "audio", tab, pcm: message.audio });
        return;
      }
      // With nobody connected there is no device to ask, so the page should not wait for one, and
      // who connects later is not asked for a page that was told no.
      const isAsked = message.mic && hasViewer(sid);
      if (isAsked) micTabs.set(tab, sid);
      else micTabs.delete(tab);
      publish(sid, { t: "mic", tab, on: isAsked });
      if (message.mic && !isAsked) sendVoice(account, tab, { state: false });
    },
    /** Ends the session's connections; with `ended`, they are told it is over for good. */
    disconnectSession(sid: string, ended: boolean): void {
      // Its windows are about to close; a new runtime's pages announce their microphone again.
      for (const [tab, owner] of micTabs) if (owner === sid) micTabs.delete(tab);
      if (ended) ws.closeSession(sid, SESSION_ENDED_CODE);
      else ws.closeSession(sid, SESSION_ASLEEP_CODE, "the session went to sleep or moved");
      deps.onPresence?.(sid);
    },
    /** Brings a tab of the session to the front, as the tab strip does. */
    async activateTab(sid: string, tab: string): Promise<void> {
      const runtime = registry.get(sid);
      const activate = { t: "nav", tab, action: "activate" } as const;
      if (!runtime || registry.isClosing(sid) || !reachesTab(runtime, activate)) return;
      await bringToFront(runtime, activate);
    },
    /** The page of a tab is another now, or crashed: it says nothing any more, and the microphone was its own. */
    pageGone(sid: string, tab: string): void {
      if (micTabs.get(tab) !== sid) return;
      micTabs.delete(tab);
      publish(sid, { t: "mic", tab, on: false });
    },
    /** A tab of the session went away. */
    forgetTab(sid: string, tab: string): void {
      if (micTabs.get(tab) === sid) micTabs.delete(tab);
    },
    /** Whether a page of the session has its microphone on. */
    usesMic: (tab: string): boolean => micTabs.has(tab),
    /** Tabs remembered as using their microphone (tests). */
    get micTabCount(): number {
      return micTabs.size;
    },
    /** The session ended for good: forget its connection ordering. */
    forgetSession: (sid: string) => ws.forgetSession(sid),
    /** Closes (for reconnection) every session a user is viewing. */
    closeUserSessions(userId: string): void {
      for (const connection of viewers.values())
        if (connection.userId === userId)
          ws.closeSession(connection.sid, undefined, "the password changed");
    },
    /** Closes the sessions of every viewer whose login no longer holds. */
    closeUnauthorized(): void {
      for (const connection of [...viewers.values()])
        if (!connection.authorized())
          ws.closeSession(connection.sid, undefined, "the sign-in ended");
    },
    close: () => ws.close(),
  };
}
