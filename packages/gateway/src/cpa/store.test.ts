import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { FrontendUser } from "@mirror/protocol";
import { createCpaStore } from "./store";

const admin: FrontendUser = {
  id: "admin",
  username: "admin",
  role: "admin",
  enabled: true,
  createdAt: 1,
  maxSessions: null,
  keepOffline: null,
};
describe("CPA caller keys", () => {
  it("migrates private and shared caller keys to named users without changing tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cpa-key-owner-migration-"));
    const file = join(dir, "cpa.sqlite");
    try {
      const before = await createCpaStore({ file });
      const owner = { ...admin, id: "member", username: "member", role: "user" as const };
      const privateInstance = before.create(owner);
      const sharedInstance = before.create(admin, "shared");
      const privateKey = before.issueKey(privateInstance.id, "Private client", owner.id);
      const sharedKey = before.issueKey(sharedInstance.id, "Existing shared client", admin.id);
      before.close();
      const oldDb = new DatabaseSync(file);
      oldDb.exec("ALTER TABLE cpa_api_keys DROP COLUMN user_id");
      oldDb.close();
      await expect(createCpaStore({ file })).rejects.toThrow("NOT NULL");
      const migrated = await createCpaStore({ file, legacySharedKeyOwnerId: admin.id });
      expect(migrated.resolveKey(privateKey.token)).toEqual({
        instance: privateInstance,
        userId: owner.id,
      });
      expect(migrated.resolveKey(sharedKey.token)).toEqual({
        instance: sharedInstance,
        userId: admin.id,
      });
      expect(migrated.listKeys(sharedInstance.id)).toEqual([
        expect.objectContaining({ id: sharedKey.id, userId: admin.id }),
      ]);
      migrated.close();
      const reopened = await createCpaStore({ file });
      expect(reopened.resolveKey(sharedKey.token)?.userId).toBe(admin.id);
      reopened.removeUser(admin.id);
      expect(reopened.resolveKey(sharedKey.token)).toBeUndefined();
      expect(reopened.resolveKey(privateKey.token)?.userId).toBe(owner.id);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves a key after restart while persisting only its hash and display prefix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cpa-key-"));
    const file = join(dir, "cpa.sqlite");
    try {
      const store = await createCpaStore({ file, now: () => 42 });
      const target = store.create(admin);
      const { token, ...key } = store.issueKey(target.id, "  客户端  ", admin.id);
      expect(key).toMatchObject({
        instanceId: target.id,
        name: "客户端",
        prefix: token.slice(0, 12),
        createdAt: 42,
      });
      store.close();

      const reopened = await createCpaStore({ file });
      try {
        expect(reopened.resolveKey(token)).toEqual({ instance: target, userId: admin.id });
        expect(reopened.listKeys(target.id)).toEqual([key]);
      } finally {
        reopened.close();
      }

      const db = new DatabaseSync(file, { readOnly: true });
      try {
        expect(db.prepare("SELECT token_hash,prefix FROM cpa_api_keys").get()).toEqual({
          token_hash: createHash("sha256").update(token).digest("hex"),
          prefix: token.slice(0, 12),
        });
      } finally {
        db.close();
      }
      expect((await readFile(file)).includes(Buffer.from(token))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
