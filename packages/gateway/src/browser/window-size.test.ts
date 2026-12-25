import { expect, it } from "vitest";
import type { TargetRef } from "../types";
import { createWindowSizes } from "./window-size";

const page = (targetId: string, more: Partial<TargetRef> = {}): [string, TargetRef] => [
  targetId,
  { targetId, sessionId: `cdp-${targetId}`, type: "page", ...more },
];

it("a page takes its size from its window, also beside a side panel, which has none", async () => {
  const targets = new Map([page("shop"), page("news")]);
  const calls: unknown[] = [];
  const sizes = createWindowSizes({
    targets,
    send: async (session, method, params) => void calls.push([session, method, params]),
    resizeWindow: async (tab, width, height) => void calls.push([tab, width, height]),
  });
  await sizes.resize("shop", 1200, 800);
  expect(calls.splice(0)).toEqual([["shop", 1200, 800]]);
  targets.set(...page("panel", { panel: true, openerTabId: "shop" }));
  // An override of the size would also change what the page says of the screen, and not its frames.
  await sizes.resize("shop", 1920, 1000);
  expect(calls.splice(0)).toEqual([["shop", 1920, 1000]]);
  await sizes.resize("panel", 1200, 800);
  const metrics = { width: 1200, height: 800, deviceScaleFactor: 0, mobile: false };
  expect(calls).toEqual([["cdp-panel", "Emulation.setDeviceMetricsOverride", metrics]]);

  targets.set(...page("work", { openerTabId: "panel" }));
  expect(["shop", "panel", "work", "news"].map(sizes.withPanel)).toEqual([true, true, true, false]);
  expect(["shop", "panel", "gone"].map(sizes.isPanel)).toEqual([false, true, false]);
});
