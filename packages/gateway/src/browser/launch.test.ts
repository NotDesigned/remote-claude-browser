import type { Browser, CDPSession } from "puppeteer-core";
import { describe, expect, it } from "vitest";

import type { TargetRef } from "../types";
import { browserEnvironment, browserHandle, chromiumLaunchArgs } from "./launch";

describe("Chromium launch arguments", () => {
  it("merges caller features into one switch and leaves real Chrome features on", () => {
    const args = chromiumLaunchArgs(
      ["--disable-dev-shm-usage", "--disable-features=CallerFeature"],
      {
        headful: true,
        userDataDir: "/tmp/mirror-launch-test",
      },
    );
    expect(args.filter((arg) => arg.startsWith("--disable-features="))).toEqual([
      "--disable-features=BackForwardCache,CallerFeature",
    ]);
    expect(args).toContain("--disable-dev-shm-usage");
    expect(args).toContain("--user-data-dir=/tmp/mirror-launch-test");
    expect(args).toContain("--enable-unsafe-swiftshader");
    // Puppeteer's defaults disable MediaRouter, which detectors read as automation.
    expect(args.join(" ")).not.toMatch(/MediaRouter|enable-automation/);
    expect(args).toContain("--disable-blink-features=AutomationControlled");
  });
});

describe("local Chromium environment", () => {
  it("passes only the runtime variables Chromium needs, plus explicit additions", () => {
    const env = browserEnvironment(
      {
        PATH: "/usr/bin",
        HOME: "/home/mirror",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        XDG_RUNTIME_DIR: "/run/user/1",
        DISPLAY: ":1",
        MIRROR_AUTH_SECRET: "secret",
        MIRROR_OIDC_CLIENT_SECRET: "oidc",
        MIRROR_ACCESS_PASSWORD: "password",
        RESEND_API_KEY: "re_123",
        RESEND_WEBHOOK_SECRET: "whsec",
        AWS_SECRET_ACCESS_KEY: "aws",
        NODE_OPTIONS: "--require /tmp/x.js",
      },
      { TZ: "Asia/Tokyo", XDG_CONFIG_HOME: "/data/xdg", DISPLAY: ":7" },
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/mirror",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_RUNTIME_DIR: "/run/user/1",
      DISPLAY: ":7",
      TZ: "Asia/Tokyo",
      XDG_CONFIG_HOME: "/data/xdg",
    });
  });
});

describe("attached targets", () => {
  /** A root CDP session whose events the test emits; `answers` is what it replies, by method. */
  async function fakeBrowser(answers: Record<string, unknown> = {}) {
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const sent: [string, unknown][] = [];
    const root = {
      id: () => "root",
      on(method: string, callback: (event: unknown) => void) {
        listeners.set(method, [...(listeners.get(method) ?? []), callback]);
      },
      send: async (method: string, params?: unknown) => {
        sent.push([method, params]);
        return answers[method] ?? {};
      },
      connection: () => ({ session: () => root }),
    };
    const browser = {
      target: () => ({ createCDPSession: async () => root as unknown as CDPSession }),
    } as unknown as Browser;
    const handle = await browserHandle(browser);
    const emit = (method: string, event: unknown) => {
      for (const callback of listeners.get(method) ?? []) callback(event);
    };
    const attach = (targetId: string, sessionId: string) =>
      emit("Target.attachedToTarget", {
        sessionId,
        targetInfo: { targetId, type: "iframe", url: "", title: "", attached: true },
        waitingForDebugger: true,
      });
    const detach = (targetId: string, sessionId: string) =>
      emit("Target.detachedFromTarget", { sessionId, targetId });
    const attached: TargetRef[] = [];
    const detached: TargetRef[] = [];
    handle.onAttached((target) => attached.push(target));
    handle.onDetached((target) => detached.push(target));
    /** The targets the handle currently knows, as a new onAttached subscriber is told them. */
    const current = () => {
      const known: TargetRef[] = [];
      handle.onAttached((target) => known.push(target));
      return known;
    };
    return { attach, detach, attached, detached, current, handle, emit, sent };
  }

  it("keeps the worker of its own extension attached and lets every other worker go", async () => {
    const worker = (targetId: string, extension: string) => ({
      targetId,
      type: "service_worker",
      url: `chrome-extension://${extension}/worker.js`,
      title: "",
      attached: false,
    });
    const answers: Record<string, unknown> = {
      "Target.getTargets": { targetInfos: [worker("foreign", "other")] },
      "Target.attachToTarget": { sessionId: "own-session" },
    };
    const { handle, emit, sent, attached } = await fakeBrowser(answers);
    expect(await handle.attachExtension!("own")).toBeUndefined();

    answers["Target.getTargets"] = {
      targetInfos: [worker("foreign", "other"), worker("mine", "own")],
    };
    expect(await handle.attachExtension!("own")).toBe("own-session");
    expect(sent).toContainEqual(["Target.attachToTarget", { targetId: "mine", flatten: true }]);
    emit("Target.attachedToTarget", {
      sessionId: "own-session",
      targetInfo: worker("mine", "own"),
      waitingForDebugger: false,
    });
    emit("Target.attachedToTarget", {
      sessionId: "foreign-session",
      targetInfo: worker("foreign", "other"),
      waitingForDebugger: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent.filter(([method]) => method === "Target.detachFromTarget")).toEqual([
      ["Target.detachFromTarget", { sessionId: "foreign-session" }],
    ]);
    expect(attached).toEqual([]);
  });

  it("replaces a process-swapped target and ignores its old session's late detach", async () => {
    const { attach, detach, attached, detached, current } = await fakeBrowser();
    attach("frame-1", "old-session");
    attach("frame-1", "new-session");
    expect(attached.map((target) => target.sessionId)).toEqual(["old-session", "new-session"]);

    detach("frame-1", "old-session");
    expect(detached).toEqual([]);
    expect(current()).toEqual([
      expect.objectContaining({ targetId: "frame-1", sessionId: "new-session" }),
    ]);

    detach("frame-1", "new-session");
    expect(detached).toEqual([expect.objectContaining({ sessionId: "new-session" })]);
    expect(current()).toEqual([]);
  });

  it("does not report a repeated attach of the same session twice", async () => {
    const { attach, attached } = await fakeBrowser();
    attach("frame-1", "s");
    attach("frame-1", "s");
    expect(attached).toHaveLength(1);
  });
});
