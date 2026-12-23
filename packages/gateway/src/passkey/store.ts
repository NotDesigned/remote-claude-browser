/**
 * The passkeys the gateway keeps for its browser profiles. The private keys are sealed with
 * AES-256-GCM under a key derived from MIRROR_AUTH_SECRET, so the database alone signs nobody in.
 * After that secret changed the old passkeys cannot sign; they stay listed, to be deleted, and work
 * again with the old secret. The sites and account names are as readable as the profile's cookies.
 */
import type { SavedPasskey } from "@mirror/protocol";
import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes } from "node:crypto";
import { openPrivateDatabase } from "../storage/sqlite";
import type { Passkey } from "./authenticator";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type PasskeyStore = Awaited<ReturnType<typeof createPasskeyStore>>;

export async function createPasskeyStore(options: {
  file: string;
  /** 32 bytes. */
  key: Buffer;
  now?: () => number;
}) {
  const { key, now = Date.now } = options;
  const { db, finish } = await openPrivateDatabase(options.file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL,
      site TEXT NOT NULL, name TEXT NOT NULL, user TEXT NOT NULL,
      created_at INTEGER NOT NULL, sealed_key BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS passkeys_profile ON passkeys(profile_id, site);`);
  await finish();

  /** What a sealed key belongs to: moved to another row, it does not open. */
  const belonging = (profile: string, { id, site, user }: Pick<Passkey, "id" | "site" | "user">) =>
    Buffer.from(JSON.stringify([profile, id, site, user]));
  const seal = (profile: string, passkey: Passkey): Buffer => {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(belonging(profile, passkey));
    const plain = passkey.privateKey.export({ type: "pkcs8", format: "der" });
    const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  };
  const unseal = (profile: string, row: Record<string, unknown>): Passkey | undefined => {
    const about = {
      id: String(row.id),
      site: String(row.site),
      name: String(row.name),
      user: String(row.user),
    };
    const sealed = Buffer.from(row.sealed_key as Uint8Array);
    try {
      const nonce = sealed.subarray(0, NONCE_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES })
        .setAAD(belonging(profile, about))
        .setAuthTag(sealed.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(sealed.subarray(NONCE_BYTES + TAG_BYTES)),
        decipher.final(),
      ]);
      return {
        ...about,
        privateKey: createPrivateKey({ key: plain, format: "der", type: "pkcs8" }),
      };
    } catch {
      return undefined;
    }
  };

  return {
    /** All of a profile's, newest first, also those that cannot sign any more. */
    list(profile: string): SavedPasskey[] {
      return db
        .prepare(
          "SELECT id, site, name, created_at FROM passkeys WHERE profile_id = ? ORDER BY created_at DESC, id",
        )
        .all(profile)
        .map((row) => ({
          id: String(row.id),
          site: String(row.site),
          name: String(row.name),
          createdAt: Number(row.created_at),
        }));
    },
    /** Those that can sign in to a site, newest first. */
    usable(profile: string, site: string): Passkey[] {
      return db
        .prepare(
          "SELECT * FROM passkeys WHERE profile_id = ? AND site = ? ORDER BY created_at DESC, id",
        )
        .all(profile, site)
        .flatMap((row) => unseal(profile, row) ?? []);
    },
    add(profile: string, passkey: Passkey): void {
      const { id, site, name, user } = passkey;
      db.prepare(
        "INSERT INTO passkeys (id, profile_id, site, name, user, created_at, sealed_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(id, profile, site, name, user, now(), seal(profile, passkey));
    },
    /** An account of a site has one passkey in a profile, as in any authenticator. */
    replaceOlder(profile: string, { id, site, user }: Pick<Passkey, "id" | "site" | "user">): void {
      db.prepare(
        "DELETE FROM passkeys WHERE profile_id = ? AND site = ? AND user = ? AND id <> ?",
      ).run(profile, site, user, id);
    },
    /** Whether the profile had it. */
    remove(profile: string, id: string): boolean {
      const { changes } = db
        .prepare("DELETE FROM passkeys WHERE profile_id = ? AND id = ?")
        .run(profile, id);
      return Number(changes) > 0;
    },
    removeProfile(profile: string): void {
      db.prepare("DELETE FROM passkeys WHERE profile_id = ?").run(profile);
    },
    close: () => db.close(),
  };
}
