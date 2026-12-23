/**
 * The passkeys the gateway keeps for its browser profiles. The private keys are sealed with
 * AES-256-GCM under a key derived from MIRROR_AUTH_SECRET, so the database alone signs nobody in.
 * Those sealed under another secret do not count: they are in the file until the profile goes, and
 * are back with the old secret. The sites and account names are as readable as the profile's cookies.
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
    PRAGMA secure_delete = ON;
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
  type Kept = Passkey & SavedPasskey;
  const unseal = (profile: string, row: Record<string, unknown>): Kept | undefined => {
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
        createdAt: Number(row.created_at),
        privateKey: createPrivateKey({ key: plain, format: "der", type: "pkcs8" }),
      };
    } catch {
      return undefined;
    }
  };

  const kept = (profile: string): Kept[] =>
    db
      .prepare("SELECT * FROM passkeys WHERE profile_id = ? ORDER BY created_at DESC, id")
      .all(profile)
      .flatMap((row) => unseal(profile, row) ?? []);
  /** Whether there was any. Neither the file (secure_delete) nor its log keeps what is deleted. */
  const forget = (which: string, ...values: string[]): boolean => {
    const { changes } = db.prepare(`DELETE FROM passkeys WHERE ${which}`).run(...values);
    if (Number(changes) > 0) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return Number(changes) > 0;
  };

  return {
    /** A profile's, newest first. */
    list: (profile: string): SavedPasskey[] =>
      kept(profile).map(({ id, site, name, createdAt }) => ({ id, site, name, createdAt })),
    /** Those for a site, newest first. */
    usable: (profile: string, site: string): Passkey[] =>
      kept(profile).filter((passkey) => passkey.site === site),
    add(profile: string, passkey: Passkey): void {
      const { id, site, name, user } = passkey;
      db.prepare(
        "INSERT INTO passkeys (id, profile_id, site, name, user, created_at, sealed_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(id, profile, site, name, user, now(), seal(profile, passkey));
    },
    /** An account of a site has one passkey in a profile, as in any authenticator. */
    replaceOlder(profile: string, { id, site, user }: Pick<Passkey, "id" | "site" | "user">): void {
      forget("profile_id = ? AND site = ? AND user = ? AND id <> ?", profile, site, user, id);
    },
    /** Whether the profile had it. */
    remove: (profile: string, id: string): boolean =>
      forget("profile_id = ? AND id = ?", profile, id),
    removeProfile(profile: string): void {
      forget("profile_id = ?", profile);
    },
    close: () => db.close(),
  };
}
