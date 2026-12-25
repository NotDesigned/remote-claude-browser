/**
 * Gateway viewport agreement.
 *
 * Driver `view` messages lock input immediately (unless only the height changes), debounce bursts for
 * 300ms and apply Chromium device metrics. A hub with a live tree learns the new size from the
 * recorder, as its viewers do: once it has, the viewer is told and input unlocks. Any other hub needs
 * a viewport snapshot, and only an acknowledgement of the final viewport epoch unlocks that viewer.
 * Epochs opened for anything else (navigation, resync) never touch the geometry gate.
 *
 * A new tab is given its size before anybody asks (`expect`), while its site has not answered yet:
 * a page that is starting has no time to take one, and kept a person's first clicks waiting for it.
 */
import {
  EventType,
  type Down,
  type SnapshotReason,
  type TabId,
  type Up,
  type Viewport,
  isViewport,
} from "@mirror/protocol";
import type { CdpSend } from "../types";
import { pageMetrics, type Screen } from "../browser/screen-metrics";

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_SNAPSHOT_RETRY_MS = 5_500;
/** How long the native window gets to resize the page before the per-tab override takes over. */
const NATIVE_RESIZE_WAIT_MS = 400;
/** Chromium answers the override before the page has taken it. */
const OVERRIDE_WAIT_MS = 200;
const PAGE_SIZE_POLL_MS = 25;
/** How long the recorder may take to report the page's new size: rrweb spaces these 200 ms apart. */
const RECORDER_WAIT_MS = 500;
const RECORDER_POLL_MS = 10;
/** Classic scroll bars are not part of the size the page reports. */
const SCROLLBAR_PX = 20;

type SnapshotDown = Extract<Down, { t: "snapshot" }>;
type ViewportSnapshot = Pick<SnapshotDown, "tab" | "epoch" | "reason"> &
  Partial<Pick<SnapshotDown, "data">>;
export type ViewportMsg = Extract<Up, { t: "view" } | { t: "view-ack" }>;

export interface ViewportHub {
  viewport: Viewport | null;
  epoch?: number;
  pixelZoom?: number;
  pixelShot?: Promise<unknown>;
  pixelGrabbing?: boolean;
  requestSnapshot(reason: SnapshotReason): void;
  hasGeometry?(w: number, h: number): boolean;
  /** Whether hasGeometry follows the recorder's resize events, so a new size needs no snapshot. */
  followsGeometry?(): boolean;
  /** Whether a new document's first snapshot, with its size, is on its way. */
  awaitsDocument?(): boolean;
}

export interface ViewportAgreementDeps {
  send: CdpSend;
  sessionFor(tabId: TabId): string | undefined;
  hubFor(tabId: TabId): ViewportHub | undefined;
  isDriver(viewerId: string): boolean;
  /** The page lays out as on a phone, following its viewport meta tag. */
  mobile?: boolean;
  /** The account's screen, for the page's screen metrics. */
  screen?: Screen;
  /** True when the browser engine owns screen metrics natively (AliasMode personas). */
  nativeScreen?: boolean;
  /** Resizes the browser window's content area so outerWidth/outerHeight stay consistent. */
  resizeWindow?(tabId: TabId, width: number, height: number): Promise<void>;
  /**
   * The size the page lays out at now, scroll bars excluded. A page snapshot shows it too, but takes
   * a long page seconds, with input locked: without this, each wrong size costs one.
   */
  pageSize?(sessionId: string): Promise<{ w: number; h: number } | undefined>;
  /**
   * Tells a viewer its unchanged geometry already holds, so it needs no viewport snapshot. Without
   * this every `view` takes the full negotiation.
   */
  confirmViewport?(viewerId: string, tab: TabId, viewport: { w: number; h: number }): void;
  /** The page has been given the size its hub now has. */
  onApplied?(tab: TabId): void;
  /** The driver has this much room for its pages. */
  onView?(view: Viewport): void;
  debounceMs?: number;
  /** Slightly longer than TabHub's default request timeout, then recurring until recovery. */
  snapshotRetryMs?: number;
  now?: () => number;
  gate?: ViewportInputGate;
}

export interface ViewportAgreement {
  readonly gate: ViewportInputGate;
  /** True when a valid message was accepted into the negotiation/gate. */
  handle(viewerId: string, msg: ViewportMsg): boolean;
  /** Gives a tab that has just attached this size, unless its viewer asks for one first. */
  expect(tabId: TabId, size: Viewport): void;
  /** A tab's page has another size: it gets the agreed one again, unless this is it. */
  renew(tabId: TabId): Promise<void>;
  /**
   * Call for each of a tab's snapshots, also one no viewer is shown, and before broadcasting, so a
   * same-turn ack sees the new gate state. Returns a replacement reason when a navigation/resync
   * snapshot also completes the pending viewport agreement.
   */
  noteSnapshot(snapshot: ViewportSnapshot): "viewport" | undefined;
  viewportFor(tabId: TabId): Viewport | undefined;
  /** Abandon a crashed document's negotiation and require a new viewport agreement. */
  resetTab(tabId: TabId): void;
  removeViewer(viewerId: string): void;
  dispose(): void;
}

/**
 * Input is gated only by geometry-changing viewport snapshots. A hub's epoch also advances for a
 * navigation, a lost stream, a broken live tree, a legacy-store join after its buffer overflowed,
 * and a live-tree check that found a mismatch; comparing an ack to the hub's current epoch would
 * drop valid input after each of those.
 */
export class ViewportInputGate {
  private readonly requiredEpochs = new Map<TabId, number>();
  private readonly pendingTabs = new Set<TabId>();
  private readonly acknowledgedEpochs = new Map<string, Map<TabId, number>>();

  /** Lock at receipt of `view`, covering the debounce/CDP/snapshot transition window. */
  beginViewportChange(tabId: TabId): void {
    this.pendingTabs.add(tabId);
  }

  noteSnapshot(snapshot: Pick<SnapshotDown, "tab" | "epoch" | "reason">): void {
    if (snapshot.reason !== "viewport") return;
    this.requiredEpochs.set(snapshot.tab, snapshot.epoch);
    this.pendingTabs.delete(snapshot.tab);
  }

  acknowledge(viewerId: string, tabId: TabId, epoch: number): boolean {
    if (this.pendingTabs.has(tabId) || this.requiredEpochs.get(tabId) !== epoch) return false;
    let viewerEpochs = this.acknowledgedEpochs.get(viewerId);
    if (viewerEpochs === undefined) {
      viewerEpochs = new Map();
      this.acknowledgedEpochs.set(viewerId, viewerEpochs);
    }
    viewerEpochs.set(tabId, epoch);
    return true;
  }

  /** The tab's current snapshot matches this viewer's unchanged geometry request. */
  confirmGeometry(viewerId: string, tabId: TabId, epoch: number): void {
    this.pendingTabs.delete(tabId);
    if (!this.requiredEpochs.has(tabId)) this.requiredEpochs.set(tabId, epoch);
    this.acknowledge(viewerId, tabId, this.requiredEpochs.get(tabId)!);
  }

  /**
   * A reconnecting viewer whose replay continued in the same hub epoch has already applied the
   * snapshot of the current geometry, so it inherits that agreement without a new negotiation.
   */
  inheritAgreement(viewerId: string, tabId: TabId): boolean {
    const epoch = this.requiredEpochs.get(tabId);
    return epoch !== undefined && this.acknowledge(viewerId, tabId, epoch);
  }

  allowsInput(viewerId: string, tabId: TabId): boolean {
    if (this.pendingTabs.has(tabId)) return false;
    const requiredEpoch = this.requiredEpochs.get(tabId);
    // Unknown tabs have never completed the viewport agreement, so there is no geometry to
    // trust yet. The first viewport snapshot + matching ack is the only initial unlock path.
    return (
      requiredEpoch !== undefined &&
      this.acknowledgedEpochs.get(viewerId)?.get(tabId) === requiredEpoch
    );
  }

  removeViewer(viewerId: string): void {
    this.acknowledgedEpochs.delete(viewerId);
  }
}

interface RequestedViewport extends Viewport {
  /** Whoever asked last; NOBODY for the size a tab opens at. */
  viewerId: string;
  revision: number;
  requestedAt: number;
}

const NOBODY = "";

interface TabNegotiation {
  desired: RequestedViewport;
  lastViewAt: number;
  appliedRevision: number;
  applying: boolean;
  inFlight: boolean;
  geometryRetryUsed: boolean;
  usedNativeDesktop: boolean;
  nativeFallbackUsed: boolean;
  /** A forced override still did not show the geometry: apply it again at the next retry. */
  reapplyOnRetry: boolean;
  debounceTimer?: ReturnType<typeof setTimeout>;
  snapshotRetryTimer?: ReturnType<typeof setTimeout>;
}

export function createViewportAgreement(deps: ViewportAgreementDeps): ViewportAgreement {
  const debounceMs = checkedDelay("debounceMs", deps.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const snapshotRetryMs = checkedDelay(
    "snapshotRetryMs",
    deps.snapshotRetryMs ?? DEFAULT_SNAPSHOT_RETRY_MS,
  );
  const now = deps.now ?? Date.now;
  const gate = deps.gate ?? new ViewportInputGate();
  const tabs = new Map<TabId, TabNegotiation>();
  const resetTabs = new Set<TabId>();
  let nextRevision = 0;
  let disposed = false;
  /**
   * The native window resize once failed to reach a tab's Blink viewport. Where it fails it fails
   * for every tab of the browser, each costing two mismatched viewport snapshots (the page visibly
   * rescales) before the fallback; later requests go straight to the per-tab override.
   */
  let nativeUnreliable = false;

  return {
    gate,
    handle(viewerId, msg) {
      if (disposed) return false;
      if (msg.t === "view-ack") return gate.acknowledge(viewerId, msg.tab, msg.epoch);
      if (!deps.isDriver(viewerId) || !isViewport(msg)) return false;
      const { tab, w, h, dpr } = msg;
      deps.onView?.({ w, h, dpr });
      arrange(viewerId, tab, { w, h, dpr });
      return true;
    },
    expect(tabId, size) {
      const sessionId = deps.sessionFor(tabId);
      if (sessionId === undefined) return;
      // It answers once it runs, and what its target was prepared with, a size too, came before.
      void Promise.resolve(deps.pageSize?.(sessionId))
        .then(() => {
          if (!disposed && !tabs.has(tabId)) arrange(NOBODY, tabId, size);
        })
        .catch(() => undefined);
    },
    async renew(tabId) {
      const state = tabs.get(tabId);
      const sessionId = deps.sessionFor(tabId);
      if (state === undefined || sessionId === undefined) return;
      if ((await takes(sessionId, state.desired, 0)) || !current(tabId, state)) return;
      state.desired = {
        ...state.desired,
        revision: ++nextRevision,
        requestedAt: now() - debounceMs,
      };
      scheduleApply(tabId, state);
    },
    noteSnapshot(snapshot) {
      if (disposed || resetTabs.has(snapshot.tab)) return;
      const viewportSnapshot = snapshot.reason === "viewport";
      const state = tabs.get(snapshot.tab);
      if (state === undefined) {
        if (viewportSnapshot) gate.noteSnapshot(snapshot);
        return;
      }
      if (!viewportSnapshot && !state.inFlight) return;

      if (state.desired.revision > state.appliedRevision || state.applying) {
        // This snapshot belongs to an older override. Keep the pending lock and negotiate the
        // newest requested dimensions; acknowledging this epoch must not unlock stale geometry.
        if (viewportSnapshot) {
          state.inFlight = false;
          clearSnapshotRetry(state);
          scheduleApply(snapshot.tab, state);
        }
        return;
      }
      const meta = snapshot.data?.find((event) => event.type === EventType.Meta);
      const matchesGeometry =
        snapshot.data === undefined
          ? deps.hubFor(snapshot.tab)?.hasGeometry?.(state.desired.w, state.desired.h)
          : meta?.type === EventType.Meta &&
            meta.data.width === state.desired.w &&
            meta.data.height === state.desired.h;
      if (matchesGeometry === false) {
        if (viewportSnapshot && state.inFlight) {
          if (!state.geometryRetryUsed) {
            // The recorder can lag Chromium's override: retry once quickly, then at the usual interval.
            state.geometryRetryUsed = true;
            scheduleSnapshotRetry(snapshot.tab, state, Math.min(debounceMs, snapshotRetryMs));
          } else if (state.usedNativeDesktop && !state.nativeFallbackUsed) {
            // Native Browser.setContentsSize did not reach this tab's Blink viewport (for example,
            // a background tab in a shared Chrome window or a window whose X11 bounds already match
            // while Blink retains stale pre-emulation dimensions). Fall back to per-tab
            // Emulation.setDeviceMetricsOverride (keeping native screen.* metrics) so input unlocks.
            nativeUnreliable = true;
            state.inFlight = false;
            clearSnapshotRetry(state);
            void apply(snapshot.tab, state, true);
          } else {
            // Re-requesting snapshots alone left a page at the wrong size until the viewer's own
            // size changed. Apply the override again at the next retry instead.
            state.reapplyOnRetry = true;
          }
        }
        return;
      }
      if (!viewportSnapshot && (snapshot.data === undefined || matchesGeometry !== true)) return;
      if (state.inFlight) {
        state.inFlight = false;
        clearSnapshotRetry(state);
      }
      // A matching full snapshot already proves the geometry. Reuse it even when it arrived
      // for navigation/resync, rather than waiting on another command in a loading renderer.
      gate.noteSnapshot({ ...snapshot, reason: "viewport" });
      return "viewport";
    },
    viewportFor: (tabId) => deps.hubFor(tabId)?.viewport ?? undefined,
    resetTab(tabId) {
      if (disposed) return;
      gate.beginViewportChange(tabId);
      const state = tabs.get(tabId);
      if (state !== undefined) {
        clearDebounce(state);
        clearSnapshotRetry(state);
        tabs.delete(tabId);
      }
      // A snapshot already in transit from the dead document cannot unlock input before the
      // replacement driver has requested its geometry.
      resetTabs.add(tabId);
    },
    removeViewer(viewerId) {
      gate.removeViewer(viewerId);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of tabs.values()) {
        clearDebounce(state);
        clearSnapshotRetry(state);
      }
      tabs.clear();
      resetTabs.clear();
    },
  };

  /**
   * A driver who can type goes on typing while only the height changes, as when the workbench puts
   * its bars away: no line of the page breaks elsewhere, and input names the element it is for. A
   * viewer for whose input that does not hold (picture mode) sends none until it has the size.
   */
  function keepsInput(viewerId: string, tabId: TabId, size: Viewport): boolean {
    const applied = deps.hubFor(tabId)?.viewport;
    return (
      !!applied &&
      applied.w === size.w &&
      applied.dpr === size.dpr &&
      gate.allowsInput(viewerId, tabId)
    );
  }

  function arrange(viewerId: string, tabId: TabId, size: Viewport): void {
    const existing = tabs.get(tabId);
    const settled =
      !existing ||
      (!existing.applying &&
        !existing.inFlight &&
        existing.debounceTimer === undefined &&
        existing.desired.revision <= existing.appliedRevision);
    // Asked again while it is being arranged, as on a return to a tab just left: what is under way
    // answers this one too. Started over, it would refuse the size the viewer takes from it.
    if (!settled && sameViewport(existing.desired, size)) {
      existing.desired.viewerId = viewerId;
      return;
    }
    // Only a burst of changes needs debouncing; a lone request applies at once.
    const inBurst = existing !== undefined && now() - existing.lastViewAt < debounceMs;
    const desired: RequestedViewport = {
      ...size,
      viewerId,
      revision: ++nextRevision,
      requestedAt: inBurst ? now() : now() - debounceMs,
    };
    const lastViewAt = viewerId === NOBODY ? Number.NEGATIVE_INFINITY : now();
    const state = existing ?? {
      desired,
      lastViewAt,
      appliedRevision: 0,
      applying: false,
      inFlight: false,
      geometryRetryUsed: false,
      usedNativeDesktop: false,
      nativeFallbackUsed: false,
      reapplyOnRetry: false,
    };
    state.desired = desired;
    state.lastViewAt = lastViewAt;
    tabs.set(tabId, state);
    resetTabs.delete(tabId);
    if (settled && applyUnchanged(tabId, state)) return;
    if (!keepsInput(viewerId, tabId, size)) gate.beginViewportChange(tabId);
    scheduleApply(tabId, state);
  }

  /** An unchanged viewport needs no device override, no debounce and no extra full snapshot. */
  function applyUnchanged(tabId: TabId, state: TabNegotiation): boolean {
    const { desired } = state;
    const hub = deps.hubFor(tabId);
    if (!hub || !deps.confirmViewport || !sameViewport(hub.viewport, desired)) return false;
    if (hub.hasGeometry?.(desired.w, desired.h)) {
      confirm(tabId, hub, state);
      return true;
    }
    if (hub.awaitsDocument?.() !== true) return false;
    gate.beginViewportChange(tabId);
    settleBySnapshot(tabId, state, hub);
    return true;
  }

  /** The page has been given the size: its next snapshot shows whether it took it. */
  function settleBySnapshot(tabId: TabId, state: TabNegotiation, hub: ViewportHub): void {
    state.appliedRevision = state.desired.revision;
    state.inFlight = true;
    state.nativeFallbackUsed = !state.usedNativeDesktop;
    state.geometryRetryUsed = false;
    state.reapplyOnRetry = false;
    scheduleSnapshotRetry(tabId, state);
    hub.requestSnapshot("viewport");
  }

  /** The hub's current state has the desired size: the driver goes on with the page it shows. */
  function confirm(tabId: TabId, hub: ViewportHub, state: TabNegotiation): void {
    const { viewerId, revision, w, h } = state.desired;
    state.appliedRevision = revision;
    gate.confirmGeometry(viewerId, tabId, hub.epoch ?? 0);
    if (viewerId !== NOBODY) deps.confirmViewport?.(viewerId, tabId, { w, h });
  }

  /** Whether the recorder's own report brings the hub to the size, so that no snapshot is needed. */
  async function follows(hub: ViewportHub, { w, h }: RequestedViewport): Promise<boolean> {
    if (!deps.confirmViewport) return false;
    for (const end = now() + RECORDER_WAIT_MS; now() < end && !disposed;) {
      if (!hub.followsGeometry?.()) return false;
      if (hub.hasGeometry?.(w, h)) return true;
      await new Promise((resolve) => setTimeout(resolve, RECORDER_POLL_MS));
    }
    return false;
  }

  function current(tabId: TabId, state: TabNegotiation): boolean {
    return !disposed && tabs.get(tabId) === state;
  }

  /** Whether the page has taken the size within the time; unknown counts as yes, a snapshot tells. */
  async function takes(
    sessionId: string,
    { w, h }: RequestedViewport,
    waitMs: number,
  ): Promise<boolean> {
    if (deps.pageSize === undefined) return true;
    const near = (shown: number, wanted: number) =>
      shown <= wanted && shown > wanted - SCROLLBAR_PX;
    for (const end = now() + waitMs; ;) {
      const shown = await deps.pageSize(sessionId).catch(() => undefined);
      if (shown === undefined || (near(shown.w, w) && near(shown.h, h))) return true;
      if (disposed || now() >= end) return false;
      await new Promise((resolve) => setTimeout(resolve, PAGE_SIZE_POLL_MS));
    }
  }

  function scheduleApply(tabId: TabId, state: TabNegotiation): void {
    if (!current(tabId, state) || state.inFlight || state.applying) return;
    clearDebounce(state);
    const waitMs = Math.max(0, state.desired.requestedAt + debounceMs - now());
    state.debounceTimer = setTimeout(() => {
      if (!current(tabId, state)) return;
      state.debounceTimer = undefined;
      void apply(tabId, state);
    }, waitMs);
    state.debounceTimer.unref?.();
  }

  async function apply(
    tabId: TabId,
    state: TabNegotiation,
    forceDeviceMetrics = false,
  ): Promise<void> {
    if (!current(tabId, state) || state.inFlight || state.applying) return;
    const desired = state.desired;
    const sessionId = deps.sessionFor(tabId);
    const hub = deps.hubFor(tabId);
    if (sessionId === undefined || hub === undefined) return;

    state.applying = true;
    let agreed = false;
    try {
      if (hub.pixelShot) await hub.pixelShot;
      const { width, height, fitsWindow, override } = pageMetrics(
        { ...desired, zoom: hub.pixelZoom ?? 1, grabbing: hub.pixelGrabbing === true },
        deps,
      );
      let useNativeDesktop =
        fitsWindow && !forceDeviceMetrics && !nativeUnreliable && deps.resizeWindow !== undefined;
      if (useNativeDesktop) {
        // Clear any active Emulation override BEFORE resizing the native window: while an override
        // is active, Chromium resizes the X11 window without updating Blink's saved non-emulated
        // size, so clearing afterwards snaps innerWidth/innerHeight back to the stale dimensions.
        await deps.send(sessionId, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
        await deps.resizeWindow!(tabId, width, height).catch(() => undefined);
        if (!(await takes(sessionId, desired, NATIVE_RESIZE_WAIT_MS))) {
          nativeUnreliable = true;
          useNativeDesktop = false;
        }
      }
      if (!useNativeDesktop) {
        if (deps.resizeWindow !== undefined && deps.mobile !== true && !hub.pixelGrabbing) {
          await deps.resizeWindow(tabId, width, height).catch(() => undefined);
        }
        await deps.send(sessionId, "Emulation.setDeviceMetricsOverride", override);
        // A phone page may lay out wider than it is shown.
        if (deps.mobile !== true) await takes(sessionId, desired, OVERRIDE_WAIT_MS);
      }
      // Asked for another size meanwhile: that one is next, without a snapshot of this one.
      if (!current(tabId, state) || state.desired !== desired) return;
      hub.viewport = { w: desired.w, h: desired.h, dpr: desired.dpr };
      deps.onApplied?.(tabId);
      state.usedNativeDesktop = useNativeDesktop;
      const followed = await follows(hub, desired);
      if (!current(tabId, state) || state.desired !== desired) return;
      if (followed) {
        agreed = true;
        confirm(tabId, hub, state);
        return;
      }
      settleBySnapshot(tabId, state, hub);
    } catch {
      if (!current(tabId, state)) return;
      // Keep input locked and retry the latest request. A detached tab simply has no session on
      // the next attempt; a transient CDP failure cannot accidentally reopen stale input.
      if (state.desired.revision === desired.revision) state.desired.requestedAt = now();
    } finally {
      if (current(tabId, state)) {
        state.applying = false;
        if (!state.inFlight && !agreed) scheduleApply(tabId, state);
      }
    }
  }

  function scheduleSnapshotRetry(
    tabId: TabId,
    state: TabNegotiation,
    delayMs = snapshotRetryMs,
  ): void {
    if (!current(tabId, state)) return;
    clearSnapshotRetry(state);
    state.snapshotRetryTimer = setTimeout(() => {
      if (!current(tabId, state)) return;
      state.snapshotRetryTimer = undefined;
      if (!state.inFlight) return;
      if (state.reapplyOnRetry) {
        state.inFlight = false;
        void apply(tabId, state, true);
        return;
      }
      const hub = deps.hubFor(tabId);
      if (hub === undefined) {
        // The tab has closed: nothing is left to agree on.
        tabs.delete(tabId);
        return;
      }
      hub.requestSnapshot("viewport");
      scheduleSnapshotRetry(tabId, state);
    }, delayMs);
    state.snapshotRetryTimer.unref?.();
  }
}

function sameViewport(a: Viewport | null | undefined, b: Viewport): boolean {
  return !!a && a.w === b.w && a.h === b.h && a.dpr === b.dpr;
}

function clearDebounce(state: TabNegotiation): void {
  clearTimeout(state.debounceTimer);
  state.debounceTimer = undefined;
}

function clearSnapshotRetry(state: TabNegotiation): void {
  clearTimeout(state.snapshotRetryTimer);
  state.snapshotRetryTimer = undefined;
}

function checkedDelay(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}
