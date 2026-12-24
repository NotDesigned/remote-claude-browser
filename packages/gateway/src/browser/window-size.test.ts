import { describe, expect, it } from "vitest";
import type { TargetRef } from "../types";
import { createWindowSizes } from "./window-size";

const page = (targetId: string, more: Partial<TargetRef> = {}): [string, TargetRef] => [
  targetId,
  { targetId, sessionId: `cdp-${targetId}`, type: "page", ...more },
];

function setup() {
  const targets = new Map([page("shop"), page("news")]);
  const calls: unknown[] = [];
  const sizes = createWindowSizes({
    targets,
    nativeScreen: true,
    screen: { width: 1920, height: 1080 },
    send: async (session, method, params) => void calls.push([session, method, params]),
    async sendBrowser(method, params) {
      calls.push([method, params]);
      return { windowId: 7 };
    },
  });
  const emulated = (session: string, width: number, height: number) => [
    session,
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: 0, mobile: false },
  ];
  return { targets, sizes, calls, emulated };
}

describe("page sizes", () => {
  it("are those of their windows, looked up once", async () => {
    const { sizes, calls } = setup();
    await sizes.resize("shop", 1200, 800);
    await sizes.resize("shop", 1920, 1000);
    const contents = (width: number, height: number) => [
      "Browser.setContentsSize",
      { windowId: 7, width, height },
    ];
    expect(calls).toEqual([
      ["Browser.getWindowForTarget", { targetId: "shop" }],
      contents(1200, 800),
      contents(1920, 1000),
    ]);
    expect(sizes.shared("shop")).toBe(false);
  });

  it("stay the same beside a side panel, and so does the window a site sees", async () => {
    const { targets, sizes, calls, emulated } = setup();
    // The viewer's screen may be denser than the browser's, which the page does not notice.
    await sizes.keep("shop", { w: 1920, h: 1000, dpr: 2 });
    expect(calls).toEqual([emulated("cdp-shop", 1920, 1000)]);
    targets.set(...page("panel", { panel: true, openerTabId: "shop" }));
    expect(["shop", "panel", "news"].map(sizes.shared)).toEqual([true, true, false]);

    calls.length = 0;
    await sizes.resize("shop", 1920, 1000);
    expect(calls.slice(1)).toEqual([
      ["Browser.setContentsSize", { windowId: 7, width: 1534, height: 1000 }],
      emulated("cdp-shop", 1920, 1000),
    ]);
    // The panel itself has no window to look up or resize.
    calls.length = 0;
    await sizes.resize("panel", 1200, 800);
    expect(calls).toEqual([emulated("cdp-panel", 1200, 800)]);

    targets.delete("panel");
    calls.length = 0;
    await sizes.resize("shop", 1920, 1000);
    expect(calls).toEqual([
      ["Browser.setContentsSize", { windowId: 7, width: 1920, height: 1000 }],
    ]);
  });
});
