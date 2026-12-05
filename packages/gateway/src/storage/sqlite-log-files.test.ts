import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// chmod of the write-ahead log files fails as it would on a mount that refuses mode changes.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chmod: vi.fn(async (path: string, mode: number) => {
      if (/-(wal|shm)$/.test(String(path)))
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return actual.chmod(path, mode);
    }),
  };
});

const { openPrivateDatabase } = await import("./sqlite");
const { createRemoteCcStore } = await import("../remote-cc/store");
const { createMailboxService } = await import("../mail/mailboxes");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "mirror-sqlite-eperm-"));
  dirs.push(dir);
  return dir;
}

describe("write-ahead log files whose mode cannot be changed", () => {
  it("fail finish() by default, as users.sqlite and cpa.sqlite always did", async () => {
    const { db, finish } = await openPrivateDatabase(join(await tempDir(), "s.sqlite"));
    try {
      db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
      await expect(finish()).rejects.toMatchObject({ code: "EPERM" });
      await expect(finish({ bestEffort: true })).resolves.toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("do not stop the remote-cc and mailbox stores from opening, as before", async () => {
    const dir = await tempDir();
    const remoteCc = await createRemoteCcStore({ file: join(dir, "remote-cc.sqlite") });
    const mailbox = await createMailboxService({ file: join(dir, "mailboxes.sqlite") });
    remoteCc.close();
    mailbox.close();
  });
});
