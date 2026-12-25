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
    async sendBrowser(method, params) {
      calls.push([method, params]);
      return { windowId: 7 };
    },
  });
  const contents = (width: number, height: number) => [
    "Browser.setContentsSize",
    { windowId: 7, width, height },
  ];
  await sizes.resize("shop", 1200, 800);
  // Looked up once.
  const lookup = ["Browser.getWindowForTarget", { targetId: "shop" }];
  expect(calls.splice(0)).toEqual([lookup, contents(1200, 800)]);
  targets.set(...page("panel", { panel: true, openerTabId: "shop" }));
  // An override of the size would also change what the page says of the screen, and not its frames.
  await sizes.resize("shop", 1920, 1000);
  expect(calls.splice(0)).toEqual([contents(1920, 1000)]);
  await sizes.resize("panel", 1200, 800);
  const metrics = { width: 1200, height: 800, deviceScaleFactor: 0, mobile: false };
  expect(calls).toEqual([["cdp-panel", "Emulation.setDeviceMetricsOverride", metrics]]);

  expect(["shop", "panel", "news"].map(sizes.hasPanel)).toEqual([true, false, false]);
  expect(["shop", "panel", "gone"].map(sizes.isPanel)).toEqual([false, true, false]);
});
