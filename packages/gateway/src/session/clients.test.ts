import { describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isClientSlot } from "@mirror/protocol";
import { createClientSessions } from "./clients";

describe("session identifiers", () => {
  it("rejects malformed and unsafe slot identifiers", () => {
    for (const value of [
      "client-0",
      "client-01",
      "client--1",
      "client-1.5",
      "client-9007199254740992",
      null,
    ])
      expect(isClientSlot(value)).toBe(false);
    expect(isClientSlot("client-128")).toBe(true);
  });
});

describe("client ownership", () => {
  it("allocates beyond the old limit and restores ownership", async () => {
    const sessions = await createClientSessions();
    const records = await Promise.all(
      Array.from({ length: 32 }, (_, i) => sessions.acquire(`device-${i}`, `tab-${i}`)),
    );
    expect(sessions.all()).toHaveLength(32);
    expect(new Set(records.map((record) => record.sid)).size).toBe(32);
    expect(await sessions.acquire("device-0", "tab-0")).toBe(records[0]);
    await expect(sessions.acquire("device-1", "another", records[0]!.sid)).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(sessions.release("device-1", records[0]!.sid)).rejects.toMatchObject({
      statusCode: 403,
    });
    await sessions.release("device-0", records[0]!.sid);
    expect(sessions.owns("device-1", records[1]!.sid)).toBe(true);
  });
  it("never gives a session the identifier of one that ended, which an old page may still name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-identifiers-"));
    try {
      const file = join(dir, "sessions.json");
      let time = 1000;
      const now = () => time;
      const sessions = await createClientSessions({ file, now });
      const ended = await sessions.acquire("device-a", "tab-a");
      const other = await sessions.acquire("device-a", "tab-b");
      expect(other.sid).not.toBe(ended.sid);
      await sessions.release("device-a", ended.sid);
      await sessions.release("device-a", other.sid);
      const next = await sessions.acquire("device-a", "tab-a", ended.sid);
      await sessions.release("device-a", next.sid);
      time += 10;
      const restarted = await createClientSessions({ file, now });
      const last = await restarted.acquire("device-a", "tab-c");
      expect(new Set([ended, other, next, last].map(({ sid }) => sid)).size).toBe(4);
      expect(restarted.owns("device-a", ended.sid)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("calls a session by a small number, which is free again once it ended", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-labels-"));
    try {
      const file = join(dir, "sessions.json");
      // One of an earlier version, whose identifier was its number.
      await writeFile(
        file,
        JSON.stringify([{ sid: "client-2", owner: "a", clientKey: "old", createdAt: 1 }]),
      );
      const sessions = await createClientSessions({ file });
      const label = async (key: string) =>
        sessions.describe(await sessions.acquire("a", key)).label;
      expect([await label("old"), await label("one"), await label("two")]).toEqual([
        "独立会话 2",
        "独立会话 1",
        "独立会话 3",
      ]);
      await sessions.release("a", (await sessions.acquire("a", "one")).sid);
      expect(await label("new")).toBe("独立会话 1");
      const restarted = await createClientSessions({ file });
      expect(restarted.owned("a").map(({ label }) => label)).toEqual(
        sessions.owned("a").map(({ label }) => label),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retains ownership when releasing cannot persist, and permits a later retry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-release-failure-"));
    try {
      const file = join(dir, "sessions.json");
      const sessions = await createClientSessions({ file });
      const record = await sessions.acquire("device-a", "tab-a", undefined, true);
      await sessions.setProfile("device-a", record.sid, "p-0123456789");
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, "blocks the data directory");
      await expect(sessions.release("device-a", record.sid)).rejects.toThrow();
      expect(sessions.get(record.sid)).toBe(record);
      expect(sessions.owns("device-a", record.sid)).toBe(true);
      expect(sessions.profileOf(record.sid)).toBe("p-0123456789");
      await rm(dir);
      await sessions.release("device-a", record.sid);
      expect((await createClientSessions({ file })).all()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("separates two tabs in the same authenticated browser without changing its identity", async () => {
    const sessions = await createClientSessions();
    const a = await sessions.acquire("device", "tab-a"),
      b = await sessions.acquire("device", "tab-b");
    expect(a.sid).not.toBe(b.sid);
    expect(await sessions.acquire("device", "chat-return", a.sid)).toBe(a);
  });
  it("persists both concurrent allocations across a gateway restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "client-record-test-"));
    try {
      const file = join(dir, "sessions.json"),
        sessions = await createClientSessions({ file });
      const [one, two] = await Promise.all([
        sessions.acquire("a", "one"),
        sessions.acquire("b", "two"),
      ]);
      const loaded = await createClientSessions({ file });
      expect(loaded.owns("a", one.sid)).toBe(true);
      expect(loaded.owns("b", two.sid)).toBe(true);
      expect((await loaded.acquire("a", "one")).sid).toBe(one.sid);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts legacy sleep at startup, preserves it across restarts, and starts fresh after waking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-sleep-"));
    try {
      const file = join(dir, "sessions.json");
      const beforeRestart = await createClientSessions({ file, now: () => 10 });
      const legacy = await beforeRestart.acquire("device", "tab");
      let time = 20;
      const now = () => time;
      const migrated = await createClientSessions({ file, now });
      expect(migrated.get(legacy.sid)).toMatchObject({ createdAt: 10, sleepingSince: 20 });
      time = 30;
      const restarted = await createClientSessions({ file, now });
      const restored = restarted.get(legacy.sid)!;
      expect(restored.sleepingSince).toBe(20);
      await restarted.setSleeping(restored, true);
      expect(restored.sleepingSince).toBe(20);
      await restarted.setSleeping(restored, false);
      expect(restored.sleepingSince).toBeUndefined();
      time = 40;
      await restarted.setSleeping(restored, true);
      expect(restarted.get(legacy.sid)).toBe(restored);
      time = 50;
      expect((await createClientSessions({ file, now })).get(legacy.sid)?.sleepingSince).toBe(40);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the pages of a session across restarts, until it moves to another profile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-windows-"));
    try {
      const file = join(dir, "sessions.json");
      const sessions = await createClientSessions({ file });
      const { sid } = await sessions.acquire("device", "tab");
      const windows = { urls: ["https://a.test/"], titles: ["A"], active: 0 };
      await sessions.setWindows(sessions.get(sid)!, windows);
      const restarted = await createClientSessions({ file });
      const record = restarted.get(sid)!;
      await restarted.setSleeping(record, false);
      expect(record.windows).toEqual(windows);
      await restarted.setProfile("device", sid, "p-0123456789");
      expect((await createClientSessions({ file })).get(sid)?.windows).toBeUndefined();
      await writeFile(file, JSON.stringify([{ ...record, windows: { urls: "https://a.test/" } }]));
      await expect(createClientSessions({ file })).rejects.toThrow("Invalid client session record");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("migrates device ownership without dropping sessions or repeating the user prefix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-owner-migration-"));
    try {
      const file = join(dir, "sessions.json");
      const sessions = await createClientSessions({ file });
      const record = await sessions.acquire("device-old", "tab-old");
      const mapper = (owner: string) =>
        owner.startsWith("device-") ? `user-admin/${owner}` : owner;
      await sessions.migrateOwners(mapper);
      await sessions.migrateOwners(mapper);
      expect(sessions.owns("device-old", record.sid)).toBe(false);
      expect(sessions.owns("user-admin/device-old", record.sid)).toBe(true);
      expect((await createClientSessions({ file })).get(record.sid)?.owner).toBe(
        "user-admin/device-old",
      );
      expect(sessions.all()).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rolls ownership back if the migrated store cannot be persisted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-owner-failure-"));
    try {
      const sessions = await createClientSessions({ file: join(dir, "sessions.json") });
      const record = await sessions.acquire("device-old", "tab-old");
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, "blocks the data directory");
      await expect(sessions.migrateOwners((owner) => `user-admin/${owner}`)).rejects.toThrow();
      expect(sessions.owns("device-old", record.sid)).toBe(true);
      expect(sessions.owns("user-admin/device-old", record.sid)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("remembers that a session was opened from a phone, across a later request", async () => {
    const sessions = await createClientSessions();
    const phone = await sessions.acquire("device-a", "tab-a", undefined, true);
    expect(phone.phone).toBe(true);
    expect(await sessions.acquire("device-a", "tab-a")).toBe(phone);
    expect((await sessions.acquire("device-b", "tab-b")).phone).toBeUndefined();
  });

  it("keeps the account a session uses, across restarts, and starts on the default one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clients-profile-"));
    try {
      const file = join(dir, "sessions.json");
      const sessions = await createClientSessions({ file });
      const record = await sessions.acquire("device-a", "key-a");
      expect(sessions.profileOf(record.sid)).toBe("default");
      await sessions.setProfile("device-a", record.sid, "p-0123456789");
      expect((await createClientSessions({ file })).profileOf(record.sid)).toBe("p-0123456789");
      await expect(sessions.setProfile("device-b", record.sid, "default")).rejects.toMatchObject({
        code: "CLIENT_FORBIDDEN",
      });
      await expect(sessions.setProfile("device-a", record.sid, "../x")).rejects.toMatchObject({
        code: "PROFILE_UNKNOWN",
      });
      await sessions.setProfile("device-a", record.sid, "default");
      expect(sessions.get(record.sid)?.profile).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
