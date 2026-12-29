/**
 * What the shell shows about the running mirror: connection, tabs and their modes, presence,
 * input health, transfers and link quality. useMirrorRuntime feeds it from the gateway socket and
 * the presentation; everything here is a pure function of those events.
 */
import type { LatencyBreakdown } from "../latency-probe";
import type { InputLabStats } from "../input/input-seq";
import type { Down, ServerStatusMsg, TabId } from "@mirror/protocol";
import type { ViewMode } from "../client-session";
import { dismissDownload, updateDownloads, type DownloadEntry } from "../chrome/downloads";
import type { FrameRates } from "../hud";
import type { ResyncTabState } from "../resync";
import { receiveServerStatus, type ReceivedServerStatus } from "../server-status";
import type { UploadState } from "../uploads";
import type { GatewayAway, GatewayConnectionState } from "../ws";
import { patch } from "./patch";

export type TabList = Extract<Down, { t: "tabs" }>["tabs"];
export type ChromeMessage = Extract<Down, { t: "chrome" }>;
export type Viewers = Extract<Down, { t: "presence" }>["viewers"];
export type PageState = Extract<Down, { t: "tab-state" }>["state"];
export type PageAskMessage = Extract<Down, { t: "page-ask" }>;
export type OAuthCallback = Extract<Down, { t: "cpa-oauth" }>["status"];

export interface RuntimeState {
  connection: GatewayConnectionState;
  /** Why the gateway ended the connection, if it said so. */
  away: GatewayAway | undefined;
  inputReady: boolean;
  /**
   * The tabs whose page did not take a control's value, each with why, for the UI to show beside
   * 「输入未同步」. A tab in step has no entry. A reason may be empty: test for undefined, not
   * truthiness.
   */
  inputFailures: Record<TabId, string>;
  /** The tabs with something typed that never reached the page. */
  inputLost: Record<TabId, true>;
  pageStates: Record<TabId, PageState>;
  activeTab: TabId | null;
  tabs: TabList;
  modeByTab: Record<TabId, ViewMode | undefined>;
  /** The view asked for: the shell's switch shows it until the active tab has a mode. */
  viewMode: ViewMode;
  pixelAvailable: boolean;
  resyncByTab: Record<TabId, ResyncTabState | undefined>;
  rttMs: number | null;
  /** Input to the page's answer on screen, and where the time goes (latency-probe.ts). */
  latency: LatencyBreakdown | null;
  speedBps: number | null;
  peakSpeedBps: number | null;
  frameRates: FrameRates | null;
  /** Input-ack measurements, only with ?inputlab=1. */
  inputLab: InputLabStats | null;
  viewerId: string | null;
  driverId: string | null;
  viewers: Viewers;
  clipboardError: string | null;
  /** Claude's panel did not open just now. */
  claudePanelFailed: boolean;
  /** This device's microphone is on, and gives nothing but silence. */
  micSilent: boolean;
  buildStale: boolean;
  downloads: DownloadEntry[];
  /** Downloads offered in the tray; the others save without a notice. */
  shownDownloadIds: ReadonlySet<string>;
  uploadState: UploadState | null;
  /** What pages wait for the person with, oldest first. */
  asks: readonly PageAskMessage[];
  chromeByTab: Record<TabId, ChromeMessage | undefined>;
  oauthCallbacks: Record<TabId, OAuthCallback>;
  serverStatus: ReceivedServerStatus | null;
}

export type RuntimeAction =
  | { type: "connection"; state: GatewayConnectionState; away?: GatewayAway }
  | { type: "input-ready"; ready: boolean }
  | { type: "input-status"; tab: TabId; failed: boolean; reason?: string }
  | { type: "input-lost"; tab: TabId; lost: boolean }
  | { type: "oauth"; tab: TabId; status: OAuthCallback }
  | { type: "server-status"; value: ServerStatusMsg; now: number }
  | { type: "pixel-available"; available: boolean }
  /** A (re)connection's greeting: per-connection state starts over. */
  | { type: "hello"; viewerId: string; driver: boolean }
  | { type: "driver"; viewerId: string | null }
  | { type: "presence"; viewers: Viewers }
  | { type: "chrome"; message: ChromeMessage }
  | { type: "page-state"; tab: TabId; state: PageState }
  | { type: "tabs"; tabs: TabList }
  | { type: "downloads"; downloads: DownloadEntry[] }
  | { type: "download"; message: DownloadEntry }
  | { type: "dismiss-download"; id: string }
  | { type: "shown-downloads"; ids: ReadonlySet<string> }
  | { type: "upload"; state: UploadState | null }
  | { type: "page-ask"; message: PageAskMessage }
  | { type: "page-ask-end"; id: string }
  | { type: "resync"; state: ResyncTabState }
  | { type: "rtt"; ms: number }
  | { type: "latency"; breakdown: LatencyBreakdown | null }
  | { type: "speed"; bps: number }
  | { type: "frame-rates"; rates: FrameRates | null }
  | { type: "input-lab"; stats: InputLabStats | null }
  | { type: "clipboard-error"; message: string | null }
  | { type: "claude-panel"; failed: boolean }
  | { type: "mic-silent"; silent: boolean }
  | { type: "build-stale"; stale: boolean }
  | { type: "active-tab"; tab: TabId | null }
  | { type: "view-mode"; mode: ViewMode }
  | { type: "tab-mode"; tab: TabId; mode: ViewMode }
  /** The mirror stopped (session over, or taken by another page): nothing of it stays shown. */
  | { type: "reset"; connection: GatewayConnectionState };

const NO_ASKS: RuntimeState["asks"] = [];

export function initialRuntime(viewMode: ViewMode): RuntimeState {
  return {
    connection: "connecting",
    away: undefined,
    inputReady: false,
    inputFailures: {},
    inputLost: {},
    pageStates: {},
    activeTab: null,
    tabs: [],
    modeByTab: {},
    viewMode,
    pixelAvailable: true,
    resyncByTab: {},
    rttMs: null,
    latency: null,
    speedBps: null,
    peakSpeedBps: null,
    frameRates: null,
    inputLab: null,
    viewerId: null,
    driverId: null,
    viewers: [],
    clipboardError: null,
    claudePanelFailed: false,
    micSilent: false,
    buildStale: false,
    downloads: [],
    shownDownloadIds: new Set(),
    uploadState: null,
    asks: NO_ASKS,
    chromeByTab: {},
    oauthCallbacks: {},
    serverStatus: null,
  };
}

export function runtimeReducer(state: RuntimeState, action: RuntimeAction): RuntimeState {
  switch (action.type) {
    case "connection":
      // The gateway asks again on the next connection.
      return patch(state, {
        connection: action.state,
        away: action.away,
        asks: action.state === "open" ? state.asks : NO_ASKS,
      });
    case "input-ready":
      return patch(state, { inputReady: action.ready });
    case "input-status": {
      const inputFailures = { ...state.inputFailures };
      if (action.failed) inputFailures[action.tab] = action.reason ?? "远端页面未接受这次输入";
      else delete inputFailures[action.tab];
      return { ...state, inputFailures };
    }
    case "input-lost": {
      if (action.lost === (state.inputLost[action.tab] ?? false)) return state;
      const { [action.tab]: _, ...inputLost } = state.inputLost;
      return {
        ...state,
        inputLost: action.lost ? { ...inputLost, [action.tab]: true } : inputLost,
      };
    }
    case "oauth":
      return {
        ...state,
        oauthCallbacks: { ...state.oauthCallbacks, [action.tab]: action.status },
      };
    case "server-status":
      return patch(state, {
        serverStatus: receiveServerStatus(state.serverStatus, action.value, action.now),
      });
    case "pixel-available":
      return patch(state, { pixelAvailable: action.available });
    case "hello":
      // The gateway follows `hello` with the input-status of every tab still failed, and asks again.
      return {
        ...state,
        asks: NO_ASKS,
        oauthCallbacks: {},
        inputFailures: {},
        pageStates: {},
        viewerId: action.viewerId,
        driverId: action.driver ? action.viewerId : state.driverId,
      };
    case "driver":
      // Whoever drives is asked.
      return patch(state, {
        driverId: action.viewerId,
        asks: action.viewerId === state.viewerId ? state.asks : NO_ASKS,
      });
    case "presence":
      return patch(state, { viewers: action.viewers });
    case "chrome":
      return {
        ...state,
        chromeByTab: { ...state.chromeByTab, [action.message.tab]: action.message },
      };
    case "page-state":
      return { ...state, pageStates: { ...state.pageStates, [action.tab]: action.state } };
    case "tabs":
      return patch(state, { tabs: action.tabs });
    case "downloads":
      return patch(state, { downloads: action.downloads });
    case "download":
      return { ...state, downloads: updateDownloads(state.downloads, action.message) };
    case "dismiss-download":
      return { ...state, downloads: dismissDownload(state.downloads, action.id) };
    case "shown-downloads":
      return patch(state, { shownDownloadIds: action.ids });
    case "upload":
      return patch(state, { uploadState: action.state });
    case "page-ask": {
      const others = state.asks.filter(({ id }) => id !== action.message.id);
      return { ...state, asks: [...others, action.message] };
    }
    case "page-ask-end":
      return { ...state, asks: state.asks.filter(({ id }) => id !== action.id) };
    case "resync":
      return { ...state, resyncByTab: { ...state.resyncByTab, [action.state.tab]: action.state } };
    case "rtt":
      return patch(state, { rttMs: action.ms });
    case "latency":
      return patch(state, { latency: action.breakdown });
    case "speed":
      return patch(state, {
        speedBps: action.bps,
        peakSpeedBps: Math.max(state.peakSpeedBps ?? 0, action.bps),
      });
    case "frame-rates":
      return patch(state, { frameRates: action.rates });
    case "input-lab":
      return patch(state, { inputLab: action.stats });
    case "clipboard-error":
      return patch(state, { clipboardError: action.message });
    case "claude-panel":
      return patch(state, { claudePanelFailed: action.failed });
    case "mic-silent":
      return patch(state, { micSilent: action.silent });
    case "build-stale":
      return patch(state, { buildStale: action.stale });
    case "active-tab":
      return patch(state, { activeTab: action.tab, claudePanelFailed: false });
    case "view-mode":
      return patch(state, { viewMode: action.mode });
    case "tab-mode":
      return { ...state, modeByTab: { ...state.modeByTab, [action.tab]: action.mode } };
    case "reset":
      return patch(state, {
        connection: action.connection,
        inputReady: false,
        activeTab: null,
        tabs: [],
        viewers: [],
        viewerId: null,
        driverId: null,
        downloads: [],
        asks: NO_ASKS,
        modeByTab: {},
        resyncByTab: {},
        pageStates: {},
        chromeByTab: {},
        inputFailures: {},
        inputLost: {},
        oauthCallbacks: {},
      });
  }
}

/** The active tab is in pixel mode. */
export function pixelModeOf(state: Pick<RuntimeState, "activeTab" | "modeByTab">): boolean {
  return state.activeTab !== null && state.modeByTab[state.activeTab] === "px";
}

/** The gateway's short reason while the active tab's input is not synced, else undefined. */
export function inputFailureReasonOf(
  state: Pick<RuntimeState, "activeTab" | "inputFailures">,
): string | undefined {
  return state.activeTab === null ? undefined : state.inputFailures[state.activeTab];
}
