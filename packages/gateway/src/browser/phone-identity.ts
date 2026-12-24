/**
 * Configures screen and touch for sessions opened from a phone.
 *
 * Phone sessions use touch and viewport emulation, retaining the browser's native identity.
 * A page-only Android identity disagrees with HTTP headers, workers, and the renderer.
 * Shared profiles must keep one browser identity across desktop and phone viewers.
 */
import type { CdpSend, TargetRef } from "../types";
import { screenMetrics, type Screen } from "./screen-metrics";

const OWNER_WAIT_MS = 500;
const OWNER_POLL_MS = 10;

/** Tablets stay on the desktop interface, as their browsers leave this word out on purpose. */
export function isPhoneRequest(userAgent: string | undefined): boolean {
  return /\bMobi/.test(userAgent ?? "");
}

export interface PhoneIdentityDeps {
  send: CdpSend;
  ownerOf(targetId: string): string | undefined;
  isPhoneSession(sid: string): boolean;
  screen?: Screen;
  /** True when the browser engine sets realistic OS screen metrics natively (AliasMode). */
  nativeScreen?: boolean;
  sleep?(ms: number): Promise<void>;
  onError?(error: unknown): void;
}

/**
 * A window that a page opened is its opener's, which the pool says only after everybody has heard of
 * it. One that the gateway opened attaches before its createTarget is acknowledged, which is what
 * names its owner.
 */
export async function waitForOwner(
  target: TargetRef,
  deps: Pick<PhoneIdentityDeps, "ownerOf" | "sleep">,
): Promise<string | undefined> {
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const { targetId, openerTabId } = target;
  const known = () =>
    deps.ownerOf(targetId) ?? (openerTabId === undefined ? undefined : deps.ownerOf(openerTabId));
  let owner = known();
  for (let waited = 0; owner === undefined && waited < OWNER_WAIT_MS; waited += OWNER_POLL_MS) {
    await sleep(OWNER_POLL_MS);
    owner = known();
  }
  return owner;
}

/** For a target still paused, so that its first document already sees the identity. */
export function createPhoneTargetPreparer(deps: PhoneIdentityDeps) {
  return async (target: TargetRef): Promise<void> => {
    const owner = await waitForOwner(target, deps);
    if (owner === undefined || target.type !== "page") return;
    const phone = deps.isPhoneSession(owner);
    const commands: Promise<unknown>[] = [];
    if (!deps.nativeScreen || phone) {
      commands.push(
        deps.send(target.sessionId, "Emulation.setDeviceMetricsOverride", {
          width: 0,
          height: 0,
          deviceScaleFactor: 0,
          mobile: false,
          ...screenMetrics(0, 0, false, deps.screen),
        }),
      );
    }
    if (phone)
      commands.push(
        deps.send(target.sessionId, "Emulation.setTouchEmulationEnabled", {
          enabled: true,
          // Keep maxTouchPoints at 1 (not > 1): Chromium with a macOS UA and maxTouchPoints > 1
          // matches the desktop-mode iPadOS signature and causes OS/engine mismatch detections.
          maxTouchPoints: 1,
        }),
      );
    if (commands.length > 0)
      void Promise.all(commands).catch((error: unknown) => deps.onError?.(error));
  };
}
