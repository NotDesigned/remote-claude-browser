import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrontendUser } from "@mirror/protocol";
import { createProfileStore, type ProfileRecord } from "../session/profiles";
import {
  createAccountPool,
  leaveSignInPages,
  likelyExitZone,
  sendNotify,
  sendVoice,
  type AccountPoolDeps,
  type VoiceTarget,
} from "./account-pool";
import { ensureAgentBridgeChannel } from "./bridge";
import { fakeChrome } from "./fake-chrome.test-util";

const launch = vi.hoisted(() => ({ browser: undefined as unknown }));
vi.mock("./launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./launch")>()),
  launchBrowser: async () => launch.browser,
}));

describe("pages left on the sign-in screen when the profile signs in", () => {
  it("move on, except a temporary tab, which has none of the profile's cookies", () => {
    const send = vi.fn(async () => ({}));
    const page = (id: string) => ({ targetId: id, sessionId: `s-${id}`, type: "page" as const });
    const login = "https://claude.ai/login?returnTo=%2Fnew";
    const workspace = {
      browser: { send },
      targets: new Map([
        ["own", page("own")],
        ["temp", page("temp")],
        ["other", page("other")],
      ]),
      metadata: new Map([
        ["own", { targetId: "own", type: "page", url: login, title: "" }],
        ["temp", { targetId: "temp", type: "page", url: login, title: "" }],
        ["other", { targetId: "other", type: "page", url: "https://example.test/", title: "" }],
      ]),
    };
    leaveSignInPages([workspace], { isTemporary: (id) => id === "temp" }, () => {});
    expect(send.mock.calls).toEqual([["s-own", "Page.navigate", { url: "https://claude.ai/new" }]]);
  });
});

const user = (id: string): FrontendUser => ({
  id,
  username: id,
  role: "user",
  enabled: true,
  createdAt: 0,
  maxSessions: null,
  keepOffline: null,
});

function deps(
  records: Array<Partial<ProfileRecord> & { id: string; owner: string }>,
  checked?: { timeZone: string; checkedAt: number },
) {
  const byId = new Map(records.map((record) => [record.id, record as ProfileRecord]));
  return {
    profiles: {
      get: (id: string) => byId.get(id),
      all: () => [...byId.values()],
    } as unknown as AccountPoolDeps["profiles"],
    profileUser: (id: string) => {
      const owner = records.find((record) => record.id === id)?.owner;
      return owner === undefined ? undefined : user(owner);
    },
    checkedExitZone: (userId: string, proxyId: string) =>
      userId === "u1" && proxyId === "n1" ? checked : undefined,
  };
}

describe("the zone a profile's browser starts on before the exit lookup answers", () => {
  it("is the profile's own zone from last time", () => {
    const pool = deps(
      [
        { id: "a", owner: "u1", proxyId: "n1", timeZone: "Asia/Tokyo", checkedAt: 1 },
        { id: "b", owner: "u1", proxyId: "n1", timeZone: "Europe/Paris", checkedAt: 9 },
      ],
      { timeZone: "America/New_York", checkedAt: 10 },
    );
    expect(likelyExitZone(pool, "a", "u1", "n1")).toBe("Asia/Tokyo");
  });

  it("for a new profile, is the newest zone the same user found for the node", () => {
    const records = [
      { id: "new", owner: "u1", proxyId: "n1" },
      { id: "old", owner: "u1", proxyId: "n1", timeZone: "Asia/Tokyo", checkedAt: 5 },
      { id: "other-node", owner: "u1", proxyId: "n2", timeZone: "Europe/Paris", checkedAt: 50 },
      { id: "other-user", owner: "u2", proxyId: "n1", timeZone: "Europe/Berlin", checkedAt: 60 },
    ];
    // The picker's check of the node before it created the profile is newer.
    const newer = deps(records, { timeZone: "America/New_York", checkedAt: 7 });
    expect(likelyExitZone(newer, "new", "u1", "n1")).toBe("America/New_York");
    const older = deps(records, { timeZone: "America/New_York", checkedAt: 3 });
    expect(likelyExitZone(older, "new", "u1", "n1")).toBe("Asia/Tokyo");
    expect(likelyExitZone(deps(records), "new", "u1", "n1")).toBe("Asia/Tokyo");
  });

  it("is unknown for a node the user has not looked up", () => {
    const pool = deps([
      { id: "new", owner: "u1", proxyId: "n3" },
      { id: "other-user", owner: "u2", proxyId: "n3", timeZone: "Europe/Berlin", checkedAt: 60 },
    ]);
    expect(likelyExitZone(pool, "new", "u1", "n3")).toBeUndefined();
  });
});

describe("voice and notifications for a tab", () => {
  it("reach only the page that still shows the tab, through its own bridge", () => {
    const send = vi.fn(
      async (_session: string, _method: string, _params?: Record<string, unknown>) => ({}),
    );
    const browser = {
      send,
      onDetached: () => {},
      onSessionEvent: () => () => {},
    } as unknown as VoiceTarget["browser"];
    // A process swap leaves the old session mapped to another target; the tab's page is s-new.
    const account: VoiceTarget = {
      browser,
      sessionTargets: new Map([
        ["s-other", "other-tab"],
        ["s-new", "tab"],
      ]),
    };
    ensureAgentBridgeChannel(browser, "s-new").objectId = "bridge-new";
    ensureAgentBridgeChannel(browser, "s-other").objectId = "bridge-other";
    sendVoice(account, "tab", { state: true });
    sendNotify(account, "tab", { kind: "permission" });
    sendVoice(account, "closed-tab", { state: false });
    expect(send.mock.calls.map(([session, , params]) => [session, params?.objectId])).toEqual([
      ["s-new", "bridge-new"],
      ["s-new", "bridge-new"],
    ]);
  });
});

describe("an account's Chrome", () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const directories: string[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const directory of directories.splice(0))
      await rm(directory, { recursive: true, force: true });
  });

  async function setup({ claudeExtension = false, runtimeEnabled = false } = {}) {
    const directory = await mkdtemp(join(tmpdir(), "account-pool-"));
    directories.push(directory);
    const { browser, state, sendBrowser, close, kill } = fakeChrome();
    launch.browser = browser;
    const profiles = await createProfileStore();
    await profiles.setClaudeExtension("default", claudeExtension);
    const pool = createAccountPool({
      e2e: true,
      defaultBrowserDirectory: directory,
      accountsDir: directory,
      headful: false,
      runtimeEnabled,
      ...(claudeExtension ? { claudeStandIn: "/stand-in" } : {}),
      profiles,
      profileUser: () => undefined,
      proxyCatalog: { getNodeConfig: () => ({}) as never },
      memoryShort: async () => false,
      isPhoneSession: () => false,
      isClosing: () => false,
      workspacesOn: () => [],
      themeOf: () => "auto",
      publish: () => {},
      onVoice: () => {},
      report: () => {},
    });
    return { pool, directory, profiles, state, sendBrowser, close, kill };
  }

  it("starts without the files that sessions of a killed gateway were given", async () => {
    const { pool, directory } = await setup();
    await mkdir(join(directory, "uploads", "old-session"), { recursive: true });
    await writeFile(join(directory, "uploads", "old-session", "passport.pdf"), "scan");
    await pool.open("default");
    expect(await readdir(directory)).not.toContain("uploads");
    await pool.closeAll();
  });

  it("closes a workspace's window that refused once, however its runtime stopped", async () => {
    const { pool, state } = await setup();
    const account = await pool.open("default");
    const scope = account.pool.scope("client-1");
    await scope.sendBrowser!("Target.createTarget", { url: "about:blank" });
    const runtime = { account, stop: () => scope.close() };
    state.stuck = true;
    await expect(pool.closeWorkspaceWindows("client-1", "default", runtime)).rejects.toThrow();
    // Its scope closes only once; the window it left behind must still be closed the next time.
    state.stuck = false;
    await pool.closeWorkspaceWindows("client-1", "default", runtime);
    expect(account.pool.scope("client-1").targets()).toEqual([]);
    await pool.closeAll();
  });

  it("is killed when it does not answer, which closes the windows somebody waits to see closed", async () => {
    const { pool, state, kill } = await setup({ runtimeEnabled: true });
    const account = await pool.open("default");
    const scope = account.pool.scope("client-1");
    await scope.sendBrowser!("Target.createTarget", { url: "about:blank" });
    vi.useFakeTimers();
    state.hung = true;
    const closed = vi.fn();
    const runtime = { account, stop: () => scope.close() };
    void pool.closeWorkspaceWindows("client-1", "default", runtime).then(closed);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    // The others on it notice by themselves, as when it crashes.
    const onDead = vi.fn(async () => {});
    await pool.closeDeadLocked(onDead);
    expect(onDead).toHaveBeenCalledWith(account, true);
    expect(pool.has("default")).toBe(false);
  });

  it("tells a browser that dies soon after it opened from one that had run for a while", async () => {
    const { pool } = await setup({ runtimeEnabled: true });
    vi.useFakeTimers();
    const { browser } = await pool.open("default");
    await vi.advanceTimersByTimeAsync(180_000);
    await browser.kill!();
    const onDead = vi.fn(async () => {});
    await pool.closeDeadLocked(onDead);
    expect(onDead).toHaveBeenCalledWith(expect.anything(), false);
  });

  it("is killed when it does not close, which holds up nothing that comes after", async () => {
    const { pool, state, kill } = await setup({ runtimeEnabled: true });
    await pool.open("default");
    vi.useFakeTimers();
    state.hung = true;
    const closed = vi.fn();
    void pool.closeAll().then(closed);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(kill).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("closes once nobody used it for a while, or at once when Claude could go on in it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const [claude, left] of [
      [false, true],
      [true, false],
    ] as const) {
      const { pool, close } = await setup({ claudeExtension: claude });
      await pool.open("default");
      await pool.closeUnusedLocked(() => true, 60_000);
      expect(pool.has("default")).toBe(true);
      await pool.closeUnusedLocked(() => false, 60_000);
      expect(pool.has("default")).toBe(left);
      await pool.closeUnusedLocked(() => false, 0);
      expect(pool.has("default")).toBe(false);
      expect(close).toHaveBeenCalledOnce();
    }
  });

  it("closes beside the others at a stop, which gives them all the same few seconds", async () => {
    const { pool, profiles, close } = await setup();
    const second = await profiles.create("second");
    await pool.open("default");
    await pool.open(second.id);
    let finish = () => {};
    close.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const closed = pool.closeAll();
    expect(close).toHaveBeenCalledTimes(2);
    finish();
    await closed;
  });

  it("leaves nothing asking a browser it closed because the account could not be saved", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { pool, profiles, sendBrowser, close } = await setup();
    vi.spyOn(profiles, "setExitMetadata").mockRejectedValue(new Error("disk full"));
    await expect(pool.open("default")).rejects.toThrow("disk full");
    expect(pool.has("default")).toBe(false);
    expect(close).toHaveBeenCalled();
    sendBrowser.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendBrowser).not.toHaveBeenCalled();
  });

  it("is killed when it has answered nothing for a minute, and not when it was only slow", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { pool, sendBrowser } = await setup();
    const kill = vi.spyOn((await pool.open("default")).browser, "kill" as never);
    let answer = () => {};
    sendBrowser.mockClear();
    sendBrowser.mockImplementation(
      () => new Promise<object>((resolve) => (answer = () => resolve({}))),
    );
    const checks = async (count: number) => {
      for (let n = 0; n < count; n++) {
        await new Promise((resolve) => setImmediate(resolve));
        pool.killHung();
      }
    };
    await checks(6);
    // It is asked once, however long that takes it.
    expect(sendBrowser).toHaveBeenCalledOnce();
    answer();
    await checks(6);
    expect(sendBrowser).toHaveBeenCalledTimes(2);
    expect(kill).not.toHaveBeenCalled();
    await checks(1);
    expect(kill).toHaveBeenCalledOnce();
  });
});
