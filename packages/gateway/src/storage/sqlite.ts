import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface PrivateDatabase {
  db: DatabaseSync;
  /**
   * Makes the write-ahead log files owner-only as well. They appear with the first write, so each
   * store calls this once its schema and migrations ran. A missing file is fine; any other chmod
   * failure rejects, unless `bestEffort` is set: the mailbox and remote-cc stores never failed to
   * start over these files' mode, and still do not (for example on a mount that refuses chmod).
   */
  finish(options?: { bestEffort?: boolean }): Promise<void>;
}

/**
 * Opens one of the gateway's SQLite stores (users, CPA, mailboxes, remote-cc, passkeys) for its
 * owner only: the file is 0600 and a directory it creates is 0700, ":memory:" aside. Each store
 * keeps its own schema and migrations.
 */
export async function openPrivateDatabase(file: string): Promise<PrivateDatabase> {
  const persistent = file !== ":memory:";
  if (persistent) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await (await open(file, "a", 0o600)).close();
    await chmod(file, 0o600);
  }
  const db = new DatabaseSync(file);
  try {
    // The busy timeout comes first: switching to WAL waits for a lock another connection may hold.
    // trusted_schema = OFF keeps functions named in the file's schema from running with privileges.
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA trusted_schema = OFF;
      PRAGMA journal_mode = WAL;
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    db,
    async finish({ bestEffort = false } = {}) {
      if (!persistent) return;
      for (const sidecar of [`${file}-wal`, `${file}-shm`])
        await chmod(sidecar, 0o600).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && !bestEffort) throw error;
        });
    },
  };
}
