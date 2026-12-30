/**
 * One workspace's browser: its scope of windows on the account's Chrome, and everything that keeps
 * its viewers' copies of those windows in step (page sync, geometry, input, picture, navigation,
 * renderer recovery, uploads, media). Started by the session registry; it reaches viewers only
 * through the publish and viewer callbacks it is given.
 */
import { isIseq, viewportWithin, type Down } from "@mirror/protocol";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createFrameAddresses, type FrameAddresses } from "../assets/frame-addresses";
import type { Account } from "../browser/account-pool";
import {
  agentBridgeChannel,
  callAgentBridge,
  callFrameAgent,
  callInBridgeWorld,
} from "../browser/bridge";
import type { ClientBrowserScope } from "../browser/client-scope";
import type { BrowserTargetInfo } from "../browser/launch";
import { createNavigationController } from "../browser/nav";
import { untilAborted } from "../deadline";
import { createGrabSlots, createPixelWindow } from "../browser/pixel-window";
import { createWindowSizes } from "../browser/window-size";
import { createRendererRecovery } from "../browser/recovery";
import { createClaudeTheme } from "../claude/theme";
import { createViewportAgreement } from "../hub/viewport";
import { createAckScheduler, type AckScheduler } from "../input/acks";
import { createInsertText } from "../input/insert-text";
import { createInputRelay } from "../input/relay";
import type { PageAsks } from "../page-asks";
import { createPageDialogs, type PageDialogs } from "../page-dialogs";
import { createScreencast } from "../px";
import { createAreaReader, createAreaWatch } from "../px-areas";
import type { createPixelCapacity } from "../px-capacity";
import { grabEncoderForDisplay, jpegGrabForDisplay } from "../px-video";
import { createWheelReports } from "../px-wheels";
import { createRtcSignalRelay } from "../rtcsig";
import type { AgentLink, TargetRef } from "../types";
import { timed } from "../timing";
import { createUploadManager } from "../uploads";
import { ClientSessionError, type ClientRecord } from "./clients";
import type { ClientSessions, RuntimeStart } from "./runtime-registry";
import { createTabLifecycle } from "./tabs";
import type { LiveTreeOptions, TabHub } from "../hub/tabhub";

export interface ClientRuntime {
  sid: string;
  /** Changes whenever a workspace is recreated, as it is when it wakes or changes its profile. */
  assetKey: Buffer;
  account: Account;
  theme: ReturnType<typeof createClaudeTheme>;
  browser: ClientBrowserScope;
  targets: Map<string, TargetRef>;
  metadata: Map<string, BrowserTargetInfo>;
  frames: FrameAddresses;
  tabs: ReturnType<typeof createTabLifecycle>;
  viewport: ReturnType<typeof createViewportAgreement>;
  input: ReturnType<typeof createInputRelay>;
  /** Input acknowledgements for the driver (input/acks.ts). */
  acks: AckScheduler;
  /** What its pages' own dialogs wait for (page-dialogs.ts). */
  dialogs: PageDialogs;
  pixels: ReturnType<typeof createScreencast>;
  navigation: ReturnType<typeof createNavigationController>;
  recovery: ReturnType<typeof createRendererRecovery>;
  uploads: Awaited<ReturnType<typeof createUploadManager>>;
  rtc?: ReturnType<typeof createRtcSignalRelay>;
  stop(): Promise<void>;
}

export interface ClientRuntimeDeps {
  e2e: boolean;
  sessions: Pick<ClientSessions, "get" | "profileOf" | "setSleeping">;
  memoryShort(): Promise<boolean>;
  openAccount(profileId: string): Promise<Account>;
  publish(sid: string, message: Down): void;
  /** Whether this viewer is the session's driver. */
  isDriver(viewerId: string, sid: string): boolean;
  /** Whether a viewer of the session has too much video waiting to take another frame. */
  backlogged(sid: string): boolean;
  behind(sid: string): boolean;
  /** Whether a page that shows the session is on someone's screen. */
  isSeen(sid: string): boolean;
  /** How much of its processors the server uses, in percent; null when that is not known. */
  serverBusy(): number | null;
  /** Pictures nobody sees give up their places on the displays, shortly. */
  yieldPictures(): void;
  /** Sends to one viewer of the session; false when it is not (or no longer) one. */
  sendViewer(viewerId: string, sid: string, message: Down): boolean;
  asks: Pick<PageAsks, "open">;
  pixelCapacity: ReturnType<typeof createPixelCapacity>;
  grabSlots: ReturnType<typeof createGrabSlots>;
  /** Whether the picture may come from the account's own X display. */
  displayGrabbable: boolean;
  /** The gateway's own X display, for an account without one. */
  display: string;
  /** Whether videos in page mode play over WebRTC. */
  rtc: boolean;
  /** The first page of a workspace that has none to restore. */
  startUrl: string;
  /** A top-level page of the workspace committed a navigation. */
  onNavigated(account: Account, sid: string, message: { tab: string; url: string }): void;
  /** A tab of the workspace went away (closed, or its target detached). */
  onTabClosed?(sid: string, tab: string): void;
  /** Its page is another now, or crashed. */
  onPageGone?(sid: string, tab: string): void;
  /** Each tab's live tree (MIRROR_LIVE_TREE); absent or false keeps the legacy store. */
  liveTree?: LiveTreeOptions | false;
  /** A tab became active: catch the session's viewers up on it, each with what it lacks. */
  catchUpViewers?(sid: string, tab: string, hub: TabHub): void;
  report(message: string, error: unknown): void;
}

export async function createClientRuntime(
  deps: ClientRuntimeDeps,
  record: ClientRecord,
  { signal, attach, detach }: RuntimeStart<ClientRuntime>,
): Promise<ClientRuntime> {
  const { sid } = record;
  const { report } = deps;
  const publish = (message: Down) => deps.publish(sid, message);
  if (!deps.e2e && (await deps.memoryShort()))
    throw new ClientSessionError(
      503,
      "CLIENT_RESOURCES",
      "内存较紧张，请等待离线会话自动回收后重试",
    );
  signal.throwIfAborted();
  const account = await timed("profile", () =>
    untilAborted(deps.openAccount(deps.sessions.profileOf(sid)), signal),
  );
  const assetKey = randomBytes(32);
  const { pool, agent, themeCopies, browser } = account;
  const scoped = pool.scope(sid),
    targets = new Map<string, TargetRef>(),
    metadata = new Map<string, BrowserTargetInfo>();
  scoped.onAttached((target) => {
    targets.set(target.targetId, target);
    if (target.type === "page")
      void scoped
        .send(target.sessionId, "Emulation.setFocusEmulationEnabled", { enabled: true })
        .catch((error) => report("client focus emulation failed", error));
  });
  scoped.onDetached((target) => {
    if (targets.get(target.targetId)?.sessionId === target.sessionId) {
      targets.delete(target.targetId);
      metadata.delete(target.targetId);
    }
  });
  scoped.onTargetInfoChanged((info) => metadata.set(info.targetId, info));
  const pages = () => [...targets.values()].filter((target) => target.type === "page");
  const frames = createFrameAddresses(scoped);
  const ownAgent: AgentLink = {
    msgs: async function* (target) {
      if (!scoped.ownsTarget(target)) throw new Error("Foreign recorder target");
      yield* agent.msgs(target);
    },
    sendCmd: (target, command, frameId) => {
      if (!scoped.ownsTarget(target)) return Promise.reject(new Error("Foreign recorder target"));
      return agent.sendCmd(target, command, frameId);
    },
  };
  let recovery: ReturnType<typeof createRendererRecovery> | undefined;
  const tabs = createTabLifecycle({
    browser: scoped,
    agentLink: ownAgent,
    sessionId: sid,
    assetTokenKey: assetKey,
    publish,
    onSnapshot: (snapshot) => {
      const reason = viewport.noteSnapshot(snapshot);
      if (reason !== undefined) snapshot.reason = reason;
      recovery?.noteSnapshot(snapshot.tab);
    },
    onError: (error) => report("client tab failed", error),
    liveTree: deps.liveTree ?? false,
    ...(deps.catchUpViewers === undefined
      ? {}
      : { catchUp: (tab: string, hub: TabHub) => deps.catchUpViewers!(sid, tab, hub) }),
    onFront(tab) {
      dialogs.onFront(tab);
      pixels.front(tab);
    },
    groups: account.tabGroups,
  });
  const dialogs = createPageDialogs({
    sid,
    browser: scoped,
    targets,
    tabs,
    asks: deps.asks,
    addressOf: (tab) => metadata.get(tab)?.url,
    onStop: (tab) => input.resetTab(tab),
    onResume: (tab) => acks.resume(tab),
  });
  const isDriver = (id: string) => deps.isDriver(id, sid);
  const phone = deps.sessions.get(sid)?.phone === true;
  const nativeScreen = Boolean(account.identity.fingerprint);
  const windows = scoped.sendBrowser
    ? createPixelWindow({
        sendBrowser: scoped.sendBrowser,
        tabs: () => pages().map(({ targetId }) => targetId),
        windowIds: account.windowIds,
        // Extensions do not run in a temporary tab's context, and Claude loses a tab that is moved.
        extension: (tab) =>
          scoped.isTemporary(tab) || sizes.withPanel(tab) ? undefined : account.extension,
        onError: (error) => report("client window failed", error),
        display: account.display?.env,
        onMenu: (tab, open) => areas.covered(tab, open),
      })
    : undefined;
  const sizes = createWindowSizes({
    targets,
    send: scoped.send,
    resizeWindow: windows?.resize ?? (async () => {}),
  });
  const viewport = createViewportAgreement({
    send: scoped.send,
    sessionFor: (tab) => targets.get(tab)?.sessionId,
    hubFor: (tab) => tabs.hubFor(tab),
    isDriver,
    mobile: phone,
    screen: account.identity.screen,
    nativeScreen,
    ...(windows ? { resizeWindow: sizes.resize } : {}),
    async pageSize(sessionId) {
      const { cssLayoutViewport: shown } = (await scoped.send(
        sessionId,
        "Page.getLayoutMetrics",
      )) as { cssLayoutViewport?: { clientWidth: number; clientHeight: number } };
      return shown && { w: shown.clientWidth, h: shown.clientHeight };
    },
    confirmViewport: (_viewer, tab, { w, h }) => publish({ t: "view-ok", tab, w, h }),
    onApplied: (tab) => pixels.resized(tab),
    onView: (view) => (record.view = view),
  });
  scoped.onAttached((target) => {
    if (target.type !== "page") return;
    if (!target.panel)
      void windows
        ?.settle(target.targetId)
        .catch((error) => targets.has(target.targetId) && report("client window failed", error));
    if (record.view === undefined) return;
    const { screen } = account.identity;
    viewport.expect(target.targetId, viewportWithin(record.view, phone ? undefined : screen));
  });
  const readAreas = createAreaReader({
    call: (session, source, options) => callInBridgeWorld(browser, session, source, options),
    send: scoped.send,
    sessionFor: (target) => targets.get(target)?.sessionId,
  });
  const areas = createAreaWatch({
    read: async (tab, isQuick) => {
      const session = targets.get(tab)?.sessionId;
      return session === undefined ? undefined : readAreas(session, isQuick);
    },
    publish: (tab, areas) => publish({ t: "px-areas", tab, ...areas }),
    asked: (tab, answered) => publish({ t: "px-asked", tab, answered }),
  });
  const acks = createAckScheduler({
    fence: (tab, n) => ownAgent.sendCmd(tab, { cmd: "fence", n }),
    standsStill: (tab) => dialogs.waits(tab),
    hubFor: (tab) => tabs.hubFor(tab),
    sendTo: (viewerId, message) => {
      deps.sendViewer(viewerId, sid, message);
    },
    enqueue: (tab, task) => input.enqueue(tab, task),
  });
  const wheels = createWheelReports(
    (viewerId, message) => {
      deps.sendViewer(viewerId, sid, message);
    },
    () => deps.behind(sid),
  );
  const texts = createInsertText({ browser: scoped, targets });
  const input = createInputRelay({
    onDispatched(viewerId, message, ok) {
      acks.noteDispatched(viewerId, message, ok);
      if (message.t !== "ptr" || message.kind !== "wheel" || !isIseq(message.n)) return;
      wheels.taken(viewerId, message.tab, message.n);
      areas.scrolled(message.tab);
    },
    onReset: acks.reset,
    onForget: acks.forget,
    onValueStatus: (tab, failed, reason) =>
      publish({ t: "input-status", tab, failed, ...(reason ? { reason } : {}) }),
    agentLink: ownAgent,
    send: texts.send,
    textReady: texts.ready,
    callBridge: (session, method, args) => callAgentBridge(browser, session, method, args),
    callFrame: (session, frame, method, args) =>
      callFrameAgent(browser, session, frame, method, args),
    sessionFor: (tab) => targets.get(tab)?.sessionId,
    isDriver,
    allowsInput: (id, tab) => viewport.gate.allowsInput(id, tab),
    focusedField: acks.focusedField,
    showsDocument: (tab, epoch) => tabs.hubFor(tab)?.showsDocument(epoch) === true,
    noteInput(tab, hover) {
      tabs.hubFor(tab)?.noteInput({ hover });
      if (hover) return;
      dialogs.used(tab);
      scoped.used(tab);
    },
    wheelScale: (tab) => account.browserZoom?.wheelScale(tabs.hubFor(tab)?.pixelZoom ?? 1) ?? 1,
    zoomed: (tab) => pixels.zoomed(tab),
    nativePointer: async (message, { x, y }) => {
      const zoom = tabs.hubFor(message.tab)?.pixelZoom ?? 1;
      return (await windows?.pointer({ ...message, vx: x * zoom, vy: y * zoom })) ?? false;
    },
    viewportFor: (tab) => viewport.viewportFor(tab),
    // An AliasMode persona's platform is what the page sees; a native account runs on Linux.
    remotePlatform: () => (account.identity.fingerprint?.platform === "macos" ? "mac" : "other"),
    phone,
  });
  // What the input relay keeps per tab goes with the tab.
  scoped.onDetached((target) => {
    if (target.type !== "page" || targets.has(target.targetId)) return;
    input.forgetTab(target.targetId);
    deps.onTabClosed?.(sid, target.targetId);
  });
  scoped.onSessionEvent("Page.frameNavigated", (sessionId, event) => {
    if (event.frame.parentId !== undefined) return;
    const page = pages().find((target) => target.sessionId === sessionId);
    if (!page) return;
    input.resetTab(page.targetId);
    deps.onPageGone?.(sid, page.targetId);
  });
  // Claude's side panel takes its place from the page beside it as it opens, and leaves it as it
  // goes; and a window is not as wide for its other tabs.
  if (account.claudeExtension && !phone)
    scoped.onSessionEvent("Page.frameResized", (sessionId) => {
      for (const target of targets.values())
        if (target.sessionId === sessionId) void viewport.renew(target.targetId);
    });
  const navigation = createNavigationController(scoped, (message) => {
    publish(message);
    deps.onNavigated(account, sid, message);
  });
  const theme = createClaudeTheme({
    copies: themeCopies,
    send: scoped.send,
    pages,
    report: (message) => report("client theme not shown", new Error(message)),
  });
  scoped.onAttached((target) => {
    if (target.type === "page")
      void theme.applyMedia(target).catch((error) => report("client theme failed", error));
  });
  const { pixelCapacity, grabSlots } = deps;
  // Slots are counted per display: each profile's Chrome has its own (browser/display.ts).
  const grabDisplay = account.display?.env.DISPLAY ?? deps.display;
  const pixels = createScreencast({
    browser: scoped,
    hubFor: (tab) => tabs.hubFor(tab),
    publish,
    acquirePixel: (tab) => pixelCapacity.acquire(sid, tab),
    releasePixel: (tab) => pixelCapacity.release(sid, tab),
    backlogged: () => deps.backlogged(sid),
    behind: () => deps.behind(sid),
    seen: () => deps.isSeen(sid),
    busy: deps.serverBusy,
    standsStill: (tab) => dialogs.waits(tab),
    ...(account.browserZoom ? { browserZoom: account.browserZoom } : {}),
    unzoomable: (tab) => scoped.isTemporary(tab) || sizes.isPanel(tab),
    sharesWindow: sizes.withPanel,
    mobile: phone,
    screen: account.identity.screen,
    nativeScreen,
    ...(windows ? { resizeWindow: sizes.resize } : {}),
    ...(windows && deps.displayGrabbable
      ? {
          grab: {
            window: windows,
            ...(account.display
              ? {
                  createEncoder: grabEncoderForDisplay(account.display.env),
                  createJpeg: jpegGrabForDisplay(account.display.env),
                }
              : {}),
            acquire() {
              const left = grabSlots.acquire(sid, grabDisplay);
              if (left === null) deps.yieldPictures();
              return left;
            },
            release: () => grabSlots.release(sid),
            available: () => grabSlots.available(grabDisplay),
          },
        }
      : {}),
    areas,
    onError: (error) => report("client picture failed", error),
  });
  const rendererRecovery = createRendererRecovery({
    browser: scoped,
    sessionFor: (tab) => targets.get(tab)?.sessionId,
    hubFor: (tab) => tabs.hubFor(tab),
    publish,
    onCrash(tab) {
      deps.onPageGone?.(sid, tab);
      viewport.resetTab(tab);
      input.resetTab(tab);
      publish({ t: "resync", tab });
      pixels.reset(tab);
    },
    onError: (error) => report("client recovery", error),
  });
  recovery = rendererRecovery;
  /** Stops the runtime's own parts, in this order, on every way it ends. */
  const disposeParts = () => {
    dialogs.dispose();
    rendererRecovery.dispose();
    pixels.dispose();
    wheels.dispose();
    navigation.dispose();
    viewport.dispose();
    tabs.dispose();
  };
  const uploadDir = join(account.dir, "uploads", sid);
  let uploads: ClientRuntime["uploads"];
  try {
    await mkdir(uploadDir, { recursive: true });
    uploads = await createUploadManager({
      sessionId: sid,
      browser: scoped,
      uploadDir,
      publish,
      onError: (error) => report("client upload failed", error),
    });
  } catch (error) {
    disposeParts();
    await scoped.close().catch((closeError) => report("failed client cleanup", closeError));
    throw error;
  }
  const runtime: ClientRuntime = {
    theme,
    sid,
    assetKey,
    account,
    browser: scoped,
    targets,
    metadata,
    frames,
    tabs,
    viewport,
    input,
    acks,
    dialogs,
    pixels,
    navigation,
    recovery: rendererRecovery,
    uploads,
    async stop() {
      uploads.close();
      runtime.rtc?.dispose();
      disposeParts();
      try {
        await scoped.close();
      } finally {
        // Received files go even when a window refused to close.
        await rm(uploadDir, { recursive: true, force: true });
      }
    },
  };
  if (deps.rtc)
    runtime.rtc = createRtcSignalRelay({
      send: scoped.send,
      callBridge: (session, method, args) => callAgentBridge(browser, session, method, args),
      bindingNameFor: (session) => agentBridgeChannel(browser, session)?.rtcBindingName,
      targets: scoped,
      onBindingCalled: (callback) => scoped.onSessionEvent("Runtime.bindingCalled", callback),
      sendViewer: (id, message) => deps.sendViewer(id, sid, message),
      onError: (error) => report("client media failed", error),
    });
  attach(runtime);
  try {
    signal.throwIfAborted();
    if (tabs.size === 0) {
      const { windows } = record;
      // Only the tab that was shown opens now; the others come back asleep, in their places,
      // and open when activated.
      const restored = windows?.urls.map((url, n) => tabs.addAsleep(url, windows.titles[n]));
      if (!windows || windows.unopened)
        await timed("tab", () =>
          tabs.handle({
            t: "nav",
            tab: "",
            action: "newtab",
            url: deps.startUrl,
          }),
        );
      else {
        const shown = restored![windows.active] ?? restored![0]!;
        await timed("tab", () => tabs.handle({ t: "nav", tab: shown, action: "activate" }));
      }
    }
    signal.throwIfAborted();
    await deps.sessions.setSleeping(record, false);
    return runtime;
  } catch (error) {
    detach();
    uploads.close();
    runtime.rtc?.dispose();
    disposeParts();
    await scoped.close().catch((closeError) => report("failed client cleanup", closeError));
    throw error;
  }
}
