import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeExtension } from "./claude-extension";

/** Two windows: the first shows the page "shop", beside a tab nobody looks at. */
function setup() {
  const windows: Record<string, number> = { shop: 1, "tab-back": 1, "tab-shop": 1, "tab-else": 2 };
  const state = {
    installed: true,
    /** What the press brings. */
    panel: "panel" as string | undefined,
    pressed: false,
    knowsActive: true,
  };
  const presses: unknown[] = [];
  const sendBrowser = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "Browser.getWindowForTarget") {
      const windowId = windows[params.targetId as string];
      if (windowId === undefined) throw new Error("Browser window not found");
      return { windowId };
    }
    if (method === "Target.getTargets")
      return {
        targetInfos: ["tab-of-a-panel", "tab-else", "tab-back", "tab-shop"].map((targetId) => ({
          targetId,
          ...(state.knowsActive ? { embedderData: { tabActive: targetId !== "tab-back" } } : {}),
        })),
      };
    if (!state.installed) throw new Error("the browser would have crashed");
    presses.push([method, params]);
    state.pressed = true;
    return {};
  });
  const call = vi.fn(async (_source: string, ..._args: string[]): Promise<unknown> => ({
    installed: state.installed,
    ...(state.pressed ? { panel: state.panel } : {}),
  }));
  return {
    state,
    presses,
    call,
    claude: createClaudeExtension({ sendBrowser }, { call }, "claude"),
  };
}

describe("the Claude extension's panel", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("opens with one press, on the tab the page's window shows", async () => {
    const { claude, presses, call } = setup();
    const opened = claude.openPanel("shop");
    await vi.advanceTimersByTimeAsync(200);
    expect(await opened).toBe("panel");
    expect(presses).toEqual([["Extensions.triggerAction", { id: "claude", targetId: "tab-shop" }]]);
    expect(call.mock.calls[0]!.slice(1)).toEqual(["claude", "shop"]);
    // Asked for again, it is there.
    expect(await claude.openPanel("shop")).toBe("panel");
    expect(presses).toHaveLength(1);
  });

  it("presses nothing until the browser has the extension", async () => {
    const { claude, presses, state } = setup();
    state.installed = false;
    const opened = claude.openPanel("shop");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(presses).toEqual([]);
    state.installed = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(await opened).toBe("panel");

    state.installed = state.pressed = false;
    const never = expect(claude.openPanel("shop")).rejects.toThrow("is not installed");
    await vi.advanceTimersByTimeAsync(10_000);
    await never;
    expect(presses).toHaveLength(1);
  });

  it("does not wait long for a panel that does not come", async () => {
    const { claude, state } = setup();
    state.panel = undefined;
    const none = expect(claude.openPanel("shop")).rejects.toThrow("opened no panel");
    await vi.advanceTimersByTimeAsync(3_000);
    await none;
  });

  it("takes the window's tab from a browser that does not say which one it shows", async () => {
    const { claude, state, presses } = setup();
    state.knowsActive = false;
    const opened = claude.openPanel("shop");
    await vi.advanceTimersByTimeAsync(200);
    await opened;
    expect(presses).toEqual([["Extensions.triggerAction", { id: "claude", targetId: "tab-back" }]]);
  });
});
