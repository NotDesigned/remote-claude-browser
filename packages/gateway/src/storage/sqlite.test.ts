import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCpaStore } from "../cpa/store";
import { createMailboxService } from "../mail/mailboxes";
import { createRemoteCcStore } from "../remote-cc/store";
import { openPrivateDatabase } from "./sqlite";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("private SQLite stores", () => {
  it("opens an owner-only file in an owner-only directory, with its log files owner-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mirror-sqlite-"));
    dirs.push(dir);
    const file = join(dir, "private", "store.sqlite");
    const { db, finish } = await openPrivateDatabase(file);
    try {
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA trusted_schema").get()).toEqual({ trusted_schema: 0 });
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
      await finish();
      expect(await mode(join(dir, "private"))).toBe(0o700);
      for (const path of [file, `${file}-wal`, `${file}-shm`]) expect(await mode(path)).toBe(0o600);
    } finally {
      db.close();
    }
  });

  it("touches no file for an in-memory database", async () => {
    const { db, finish } = await openPrivateDatabase(":memory:");
    try {
      await finish();
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    } finally {
      db.close();
    }
  });

  it("keeps the CPA, mailbox and remote-cc stores owner-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mirror-sqlite-stores-"));
    dirs.push(dir);
    const cpa = await createCpaStore({ file: join(dir, "cpa", "cpa.sqlite") });
    const mailbox = await createMailboxService({ file: join(dir, "mail", "mailboxes.sqlite") });
    const remoteCc = await createRemoteCcStore({ file: join(dir, "rcc", "remote-cc.sqlite") });
    try {
      for (const file of [
        join(dir, "cpa", "cpa.sqlite"),
        join(dir, "mail", "mailboxes.sqlite"),
        join(dir, "rcc", "remote-cc.sqlite"),
      ]) {
        expect(await mode(join(file, ".."))).toBe(0o700);
        for (const path of [file, `${file}-wal`, `${file}-shm`])
          expect(await mode(path)).toBe(0o600);
      }
    } finally {
      cpa.close();
      mailbox.close();
      remoteCc.close();
    }
  });
});
