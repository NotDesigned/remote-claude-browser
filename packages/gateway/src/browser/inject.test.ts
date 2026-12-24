import { describe, expect, it, vi } from "vitest";

import type { TargetRef } from "../types";
import type { BrowserHandle, FlatSessionEventMap } from "./launch";
import { agentBridgeChannel, isolatedAgentBridgeSource } from "./bridge";
import { injectAgent, skipOnErrorPage } from "./inject";

class RecordingBrowser implements BrowserHandle {
  readonly calls: { sessionId: string; method: string; params?: Record<string, unknown> }[] = [];
  private readonly detachedCallbacks = new Set<(target: TargetRef) => void>();
  private readonly frameNavigatedCallbacks = new Set<
    (sessionId: string, event: FlatSessionEventMap["Page.frameNavigated"]) => void
  >();

  send = async (
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    this.calls.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 101 };
    return {};
  };

  onSessionEvent<K extends keyof FlatSessionEventMap>(
    method: K,
    cb: (sessionId: string, event: FlatSessionEventMap[K]) => void,
  ): () => void {
    if (method === "Page.frameNavigated") {
      const callback = cb as (
        sessionId: string,
        event: FlatSessionEventMap["Page.frameNavigated"],
      ) => void;
      this.frameNavigatedCallbacks.add(callback);
      return () => this.frameNavigatedCallbacks.delete(callback);
    }
    return () => undefined;
  }

  onAttached(_cb: (target: TargetRef) => void): void {}
  onDetached(cb: (target: TargetRef) => void): void {
    this.detachedCallbacks.add(cb);
  }
  onTargetInfoChanged(_cb: Parameters<BrowserHandle["onTargetInfoChanged"]>[0]): void {}
  close(): Promise<void> {
    return Promise.resolve();
  }

  detach(target: TargetRef): void {
    for (const callback of this.detachedCallbacks) callback(target);
  }

  navigate(sessionId: string): void {
    const event = {
      frame: { id: "frame-2" },
      type: "Navigation",
    } as unknown as FlatSessionEventMap["Page.frameNavigated"];
    for (const callback of this.frameNavigatedCallbacks) callback(sessionId, event);
  }
}

describe("injectAgent", () => {
  it("runs the frozen D1 sequence in exact order with the real agent bundle", async () => {
    const browser = new RecordingBrowser();
    const target: TargetRef = { targetId: "page-1", sessionId: "session-1", type: "page" };

    await injectAgent(browser, target);
    const channel = agentBridgeChannel(browser, target.sessionId);
    expect(channel).toBeDefined();
    const isolatedSource = browser.calls[2]?.params?.source;
    const agentSource = browser.calls[3]?.params?.source;
    expect(isolatedSource).toBe(isolatedAgentBridgeSource(channel!));
    expect(agentSource).toEqual(expect.any(String));
    expect(agentSource).toContain(JSON.stringify(channel!.bindingName));
    expect(agentSource).toContain(JSON.stringify(channel!.rtcBindingName));
    expect(agentSource).toContain(JSON.stringify(channel!.bridgeKey));

    expect(browser.calls).toEqual([
      { sessionId: "session-1", method: "Page.enable" },
      { sessionId: "session-1", method: "Runtime.evaluate", params: { expression: "0" } },
      {
        sessionId: "session-1",
        method: "Page.addScriptToEvaluateOnNewDocument",
        params: {
          source: isolatedSource,
          worldName: channel!.worldName,
          runImmediately: true,
        },
      },
      {
        sessionId: "session-1",
        method: "Page.addScriptToEvaluateOnNewDocument",
        params: { source: agentSource, runImmediately: true },
      },
      {
        sessionId: "session-1",
        method: "Runtime.runIfWaitingForDebugger",
      },
      {
        sessionId: "session-1",
        method: "Page.getFrameTree",
      },
      {
        sessionId: "session-1",
        method: "Page.createIsolatedWorld",
        params: {
          frameId: "frame-1",
          worldName: channel!.worldName,
          grantUniveralAccess: false,
        },
      },
      {
        sessionId: "session-1",
        method: "Runtime.addBinding",
        params: { name: channel!.bindingName, executionContextId: 101 },
      },
      {
        sessionId: "session-1",
        method: "Runtime.addBinding",
        params: { name: channel!.rtcBindingName, executionContextId: 101 },
      },
    ]);
  });

  it("gives the frames of each tab their own random stitch key, and hardens by default", async () => {
    const embedded = (source: unknown) =>
      JSON.parse(/const __mirrorAgentConfig=(\{.*?\});\n/.exec(String(source))![1]!) as {
        bridge: { stitchKey: string; bridgeKey: string };
        hardening: boolean;
      };
    const agentSource = (browser: RecordingBrowser, sessionId: string) =>
      browser.calls.find(
        (call) =>
          call.sessionId === sessionId &&
          call.method === "Page.addScriptToEvaluateOnNewDocument" &&
          call.params?.worldName === undefined,
      )?.params?.source;
    const browser = new RecordingBrowser();
    await injectAgent(browser, { targetId: "page-1", sessionId: "s-1", type: "page" });
    await injectAgent(browser, {
      targetId: "frame-1",
      sessionId: "s-2",
      type: "iframe",
      parentTargetId: "page-1",
    });
    // A frame inside that frame, in yet another process.
    await injectAgent(browser, {
      targetId: "frame-2",
      sessionId: "s-3",
      type: "iframe",
      parentTargetId: "frame-1",
    });
    const top = embedded(agentSource(browser, "s-1"));
    const child = embedded(agentSource(browser, "s-2"));
    const grandchild = embedded(agentSource(browser, "s-3"));
    expect(top.hardening).toBe(true);
    expect(top.bridge.stitchKey).toMatch(/^[a-z][0-9a-z]{11}$/);
    // Each session has its own bridge, but the frames of one tab must agree on the key.
    expect(child.bridge.bridgeKey).not.toBe(top.bridge.bridgeKey);
    expect(child.bridge.stitchKey).toBe(top.bridge.stitchKey);
    expect(grandchild.bridge.stitchKey).toBe(top.bridge.stitchKey);
    // Another tab of the same browser, and the frames in it, have a key of their own: a frame
    // embedded in both tabs must not see the same name.
    await injectAgent(browser, { targetId: "page-2", sessionId: "s-4", type: "page" });
    await injectAgent(browser, {
      targetId: "frame-3",
      sessionId: "s-5",
      type: "iframe",
      parentTargetId: "page-2",
    });
    const tab2 = embedded(agentSource(browser, "s-4")).bridge.stitchKey;
    expect(tab2).toMatch(/^[a-z][0-9a-z]{11}$/);
    expect(tab2).not.toBe(top.bridge.stitchKey);
    expect(embedded(agentSource(browser, "s-5")).bridge.stitchKey).toBe(tab2);
    const other = new RecordingBrowser();
    await injectAgent(other, { targetId: "page-1", sessionId: "s-1", type: "page" });
    expect(embedded(agentSource(other, "s-1")).bridge.stitchKey).not.toBe(top.bridge.stitchKey);

    vi.stubEnv("MIRROR_AGENT_HARDENING", "0");
    try {
      const legacy = new RecordingBrowser();
      await injectAgent(legacy, { targetId: "page-1", sessionId: "s-1", type: "page" });
      const config = embedded(agentSource(legacy, "s-1"));
      expect(config.hardening).toBe(false);
      expect(config.bridge.stitchKey).toBe("");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resumes a page that answers nothing until it is resumed, as a new window does", async () => {
    const browser = new RecordingBrowser();
    const target: TargetRef = { targetId: "page-1", sessionId: "session-1", type: "page" };
    let resume = () => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const record = browser.send.bind(browser);
    browser.send = (async (sessionId: string, method: string, params?: Record<string, unknown>) => {
      const reply = record(sessionId as never, method as never, params as never);
      if (method === "Runtime.runIfWaitingForDebugger") resume();
      else if (browser.calls.every((call) => call.method !== "Runtime.runIfWaitingForDebugger")) {
        await resumed;
      }
      return reply;
    }) as typeof browser.send;
    // It registers scripts of its own, which must not run twice in a window without a world either.
    const before: string[] = [];
    const prepare = vi.fn(async () => {
      before.push(...browser.calls.map((call) => call.method));
    });

    await injectAgent(browser, target, prepare);

    expect(before).toEqual(["Page.enable", "Runtime.evaluate"]);
    expect(browser.calls.map((call) => call.method)).toContain("Page.getFrameTree");
  });

  it("keeps the recorder off Chromium's error page, whose process may not commit an iframe", () => {
    const run = (protocol: string) => {
      let ran = false;
      new Function("location", "mark", skipOnErrorPage("mark();"))({ protocol }, () => {
        ran = true;
      });
      return ran;
    };
    expect(run("https:")).toBe(true);
    expect(run("about:")).toBe(true);
    expect(run("chrome-error:")).toBe(false);
  });

  it("coalesces duplicate injection requests for one flat session", async () => {
    const browser = new RecordingBrowser();
    const target: TargetRef = { targetId: "page-1", sessionId: "session-1", type: "page" };

    await Promise.all([injectAgent(browser, target), injectAgent(browser, target)]);

    expect(browser.calls).toHaveLength(9);
    expect(vi.isMockFunction(browser.send)).toBe(false);
  });

  it("prunes a detached flat session from the browser-lifetime injection map", async () => {
    const browser = new RecordingBrowser();
    const target: TargetRef = { targetId: "frame-1", sessionId: "session-1", type: "iframe" };

    await injectAgent(browser, target);
    browser.detach(target);
    await injectAgent(browser, target);

    expect(browser.calls).toHaveLength(18);
  });

  it("recreates only the isolated binding world after a hard navigation", async () => {
    const browser = new RecordingBrowser();
    const target: TargetRef = { targetId: "page-1", sessionId: "session-1", type: "page" };
    await injectAgent(browser, target);
    const channel = agentBridgeChannel(browser, target.sessionId)!;
    browser.calls.splice(0);

    browser.navigate(target.sessionId);
    await vi.waitFor(() => expect(browser.calls).toHaveLength(3));

    expect(browser.calls).toEqual([
      {
        sessionId: target.sessionId,
        method: "Page.createIsolatedWorld",
        params: {
          frameId: "frame-2",
          worldName: channel.worldName,
          grantUniveralAccess: false,
        },
      },
      {
        sessionId: target.sessionId,
        method: "Runtime.addBinding",
        params: { name: channel.bindingName, executionContextId: 101 },
      },
      {
        sessionId: target.sessionId,
        method: "Runtime.addBinding",
        params: { name: channel.rtcBindingName, executionContextId: 101 },
      },
    ]);
    expect(browser.calls.some((call) => call.method === "Runtime.enable")).toBe(false);
  });

  it("goes on in a window that is on its way to another site, which refuses the first script", async () => {
    const browser = new RecordingBrowser();
    const send = browser.send;
    browser.send = async (sessionId, method, params) => {
      const reply = await send(sessionId, method, params);
      if (method === "Runtime.evaluate") throw new Error("Inspected target navigated or closed");
      return reply;
    };
    await injectAgent(browser, { targetId: "page-1", sessionId: "session-1", type: "page" });
    expect(browser.calls.at(-1)?.method).toBe("Runtime.addBinding");
  });

  it("survives a frame navigating during injection, and fails on anything else", async () => {
    const lost = new RecordingBrowser();
    const send = lost.send;
    lost.send = async (sessionId, method, params) => {
      if (method === "Runtime.addBinding")
        throw new Error(
          "Protocol error (Runtime.addBinding): Cannot find execution context with given executionContextId",
        );
      return send(sessionId, method, params);
    };
    await expect(
      injectAgent(lost, { targetId: "page-2", sessionId: "session-2", type: "page" }),
    ).resolves.toBeUndefined();

    const broken = new RecordingBrowser();
    const brokenSend = broken.send;
    broken.send = async (sessionId, method, params) => {
      if (method === "Runtime.addBinding") throw new Error("Target closed");
      return brokenSend(sessionId, method, params);
    };
    await expect(
      injectAgent(broken, { targetId: "page-3", sessionId: "session-3", type: "page" }),
    ).rejects.toThrow("Target closed");
  });
});
