import { describe, expect, it, vi } from "vitest";
import { createScopedExits } from "../egress/scoped-exits";
import type { MihomoProxy } from "../egress/mihomo";
import { createClientSessions } from "../session/clients";
import { createLifecycleLock } from "../session/lifecycle-lock";
import { createProfileStore } from "../session/profiles";
import { createSessionRuntimeRegistry } from "../session/runtime-registry";
import { createProfileActions } from "./profile-routes";

async function setup() {
  const sessions = await createClientSessions();
  const profiles = await createProfileStore();
  const lock = createLifecycleLock();
  const report = vi.fn();
  const closeProfile = vi.fn(async (_id: string) => {});
  const stopEgress = vi.fn(async (_scope: string) => {});
  const registry = createSessionRuntimeRegistry({
    lock,
    sessions,
    isStopping: () => false,
    isOnline: () => false,
    mayRun: () => true,
    now: Date.now,
    start: async (record, { attach }) => {
      const runtime = {
        account: { id: sessions.profileOf(record.sid) },
        tabs: { size: 0, tabsMessage: async () => ({ tabs: [] }) },
        stop: async () => {},
      };
      attach(runtime);
      return runtime;
    },
    disconnect: async () => {},
    closeWindows: async () => {
      throw new Error("window stuck");
    },
    forget: () => {},
    onChange: () => {},
  });
  const exits = createScopedExits({
    startEgress: async () => ({ proxyUrl: "", externalProxyUrl: "" }),
    stopEgress,
  });
  const actions = createProfileActions({
    accountStore: profiles,
    clientSessions: sessions,
    registry,
    exits,
    lock,
    accounts: { closeProfile },
    report,
  } as unknown as Parameters<typeof createProfileActions>[0]);
  return { sessions, profiles, registry, exits, actions, report, closeProfile, stopEgress };
}

describe("profile actions", () => {
  it("closes a profile's Chrome even when a window of it refuses to close", async () => {
    const { sessions, registry, actions, report, closeProfile } = await setup();
    const record = await sessions.acquire("user/device-1", "key");
    await registry.ensure(record.sid);
    // Chrome going away closes the window too: a changed exit must not wait for it.
    await actions.resetRuntimeLocked("default");
    expect(closeProfile).toHaveBeenCalledWith("default");
    expect(registry.has(record.sid)).toBe(false);
    expect(report).toHaveBeenCalledOnce();
  });

  it("takes every browser and exit off a changed node when one of them fails", async () => {
    const { profiles, exits, actions, closeProfile, stopEgress } = await setup();
    const [first, second, other] = [
      await profiles.create("first"),
      await profiles.create("second"),
      await profiles.create("other"),
    ];
    for (const [{ id }, node] of [
      [first, "node-a"],
      [second, "node-a"],
      [other, "node-b"],
    ] as const) {
      await profiles.setProxy(id, node);
      await profiles.setExitMetadata(id, { timeZone: "Asia/Tokyo" });
    }
    for (const user of ["alice", "bob"]) await exits.start(user, "node-a", {} as MihomoProxy);
    closeProfile.mockRejectedValueOnce(new Error("chrome stuck"));
    stopEgress.mockRejectedValueOnce(new Error("runtime busy"));
    await expect(actions.leaveNodes(["node-a"])).rejects.toMatchObject({
      errors: [new Error("chrome stuck"), new Error("runtime busy")],
    });
    expect(closeProfile.mock.calls).toEqual([[first.id], [second.id]]);
    expect(profiles.get(second.id)?.timeZone).toBeUndefined();
    expect(profiles.get(other.id)?.timeZone).toBe("Asia/Tokyo");
    expect(stopEgress).toHaveBeenCalledTimes(2);
    // The exit that would not stop is still known, and stopped the next time.
    await actions.leaveNodes(["node-a"]);
    expect(stopEgress).toHaveBeenCalledTimes(3);
  });
});
