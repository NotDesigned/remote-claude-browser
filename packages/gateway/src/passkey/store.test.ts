import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Passkey } from "./authenticator";
import { createPasskeyStore, type PasskeyStore } from "./store";

const KEY = randomBytes(32);
const directories: string[] = [];
const stores: { close(): void }[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function database(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "passkeys-"));
  directories.push(directory);
  return join(directory, "passkeys.sqlite");
}

async function open(file: string, key = KEY, now?: () => number) {
  const store = await createPasskeyStore({ file, key, now });
  stores.push(store);
  return store;
}

const passkey = (over: Partial<Passkey> = {}): Passkey => ({
  id: randomBytes(32).toString("base64url"),
  site: "claude.ai",
  name: "me@example.com",
  user: "dXNlci0x",
  privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey,
  ...over,
});
const pkcs8 = ({ privateKey }: Pick<Passkey, "privateKey">) =>
  privateKey.export({ type: "pkcs8", format: "der" });

describe("saved passkeys", () => {
  it("are there after a restart, newest first, each profile's own", async () => {
    const file = await database();
    let at = 1000;
    const store = await open(file, KEY, () => at++);
    const first = passkey();
    const second = passkey({ site: "github.com", name: "me" });
    store.add("default", first);
    store.add("default", second);
    store.add("p-0123456789", passkey({ name: "someone else" }));
    store.close();
    stores.length = 0;

    const again = await open(file);
    expect(again.list("default")).toEqual([
      { id: second.id, site: "github.com", name: "me", createdAt: 1001 },
      { id: first.id, site: "claude.ai", name: "me@example.com", createdAt: 1000 },
    ]);
    const [usable, ...others] = again.usable("default", "claude.ai");
    expect(others).toEqual([]);
    expect(usable).toMatchObject({ id: first.id, name: first.name, user: first.user });
    expect(pkcs8(usable!)).toEqual(pkcs8(first));
    expect(again.usable("default", "ai")).toEqual([]);
  });

  it("have no readable key in any file, and files only the gateway may read", async () => {
    const file = await database();
    const store = await open(file);
    const kept = passkey();
    store.add("default", kept);
    const secret = Buffer.from(kept.privateKey.export({ format: "jwk" }).d!, "base64url");
    const directory = join(file, "..");
    for (const name of await readdir(directory)) {
      const bytes = await readFile(join(directory, name));
      expect(bytes.includes(secret), name).toBe(false);
      expect((await stat(join(directory, name))).mode & 0o077, name).toBe(0);
    }
  });

  it("are gone once the gateway's secret changed, and there again with the old one", async () => {
    const file = await database();
    const before = await open(file);
    const old = passkey();
    before.add("default", old);

    const after = await open(file, randomBytes(32));
    expect(after.usable("default", "claude.ai")).toEqual([]);
    expect(after.list("default")).toEqual([]);
    const renewed = passkey({ site: "github.com" });
    after.add("default", renewed);
    expect(after.usable("default", "github.com").map(({ id }) => id)).toEqual([renewed.id]);

    expect((await open(file)).list("default").map(({ id }) => id)).toEqual([old.id]);
  });

  it("cannot be moved to another profile, site or account in the file", async () => {
    const file = await database();
    const store = await open(file);
    const kept = passkey();
    store.add("default", kept);
    const db = new DatabaseSync(file);
    try {
      for (const [column, value, back] of [
        ["profile_id", "p-0123456789", "default"],
        ["site", "github.com", "claude.ai"],
        ["user", "b3RoZXI", kept.user],
      ] as const) {
        db.prepare(`UPDATE passkeys SET ${column} = ?`).run(value);
        const [profile, site] = [
          column === "profile_id" ? value : "default",
          column === "site" ? value : "claude.ai",
        ];
        expect(store.usable(profile, site), column).toEqual([]);
        db.prepare(`UPDATE passkeys SET ${column} = ?`).run(back);
      }
      expect(store.usable("default", "claude.ai")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("go one by one, by the profile that has them, or all with the profile", async () => {
    const store = await open(":memory:");
    const [one, two, foreign] = [passkey(), passkey({ user: "b3RoZXI" }), passkey()];
    store.add("default", one);
    store.add("default", two);
    store.add("p-0123456789", foreign);
    expect(store.remove("default", foreign.id)).toBe(false);
    expect(store.remove("default", one.id)).toBe(true);
    expect(store.remove("default", one.id)).toBe(false);
    expect(store.list("default").map(({ id }) => id)).toEqual([two.id]);
    store.removeProfile("default");
    expect(store.list("default")).toEqual([]);
    expect(store.list("p-0123456789")).toHaveLength(1);
  });

  it.each<[string, (store: PasskeyStore, passkey: Passkey) => void]>([
    ["deleted", (store, { id }) => void store.remove("default", id)],
    [
      "replaced",
      (store, { id, ...account }) => store.replaceOlder("default", { id: "", ...account }),
    ],
    ["gone with their profile", (store) => store.removeProfile("default")],
  ])("leave nothing in any file once %s", async (_, forget) => {
    const file = await database();
    const store = await open(file);
    // Enough for the table to have several pages.
    const others = Array.from({ length: 20 }, () =>
      passkey({ user: "b3RoZXI", name: "x".repeat(400) }),
    );
    for (const other of others.slice(0, 10)) store.add("p-0123456789", other);
    const kept = passkey({ site: "bank.example" });
    store.add("default", kept);
    for (const other of others.slice(10)) store.add("p-0123456789", other);
    const db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare("SELECT sealed_key FROM passkeys WHERE id = ?").get(kept.id)!;
    db.close();
    const traces = [kept.id, kept.site, kept.name, Buffer.from(row.sealed_key as Uint8Array)];
    const found = async () => {
      const directory = join(file, "..");
      const files = await Promise.all(
        (await readdir(directory)).map((name) => readFile(join(directory, name))),
      );
      return traces.map((trace) => files.some((bytes) => bytes.includes(trace)));
    };
    expect(await found()).toEqual([true, true, true, true]);
    forget(store, kept);
    expect(await found()).toEqual([false, false, false, false]);
    expect(store.list("p-0123456789")).toHaveLength(20);
  });

  it("are one for each account of a site: a new one takes the old one's place", async () => {
    const store = await open(":memory:");
    const old = passkey();
    const others = [passkey({ user: "b3RoZXI" }), passkey({ site: "github.com" })];
    for (const kept of [old, ...others]) store.add("default", kept);
    store.add("p-0123456789", passkey());
    const renewed = passkey();
    store.add("default", renewed);
    store.replaceOlder("default", renewed);
    expect(new Set(store.list("default").map(({ id }) => id))).toEqual(
      new Set([renewed.id, ...others.map(({ id }) => id)]),
    );
    expect(store.list("p-0123456789")).toHaveLength(1);
  });
});
