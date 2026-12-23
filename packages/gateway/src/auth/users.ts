/**
 * Front-end identities and profile ownership.
 */
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { openPrivateDatabase } from "../storage/sqlite";
import { CodedError } from "../http-errors";

export type UserRole = "admin" | "user";

export interface FrontendUser {
  id: string;
  username: string;
  role: UserRole;
  enabled: boolean;
  createdAt: number;
  maxSessions?: number | null;
  /** Offline sessions kept running at once; null follows MIRROR_IDLE_KEEP_PER_USER. */
  keepOffline?: number | null;
  /** The administrator whose login this is, while it acts as this user. */
  actedBy?: string;
}

export interface UserSession {
  user: FrontendUser;
  /** Only the caller receives this value. SQLite contains its SHA-256 digest. */
  token: string;
  expiresAt: number;
}

export interface CreateUserInput {
  username: unknown;
  password: unknown;
  role?: unknown;
  maxSessions?: unknown;
  keepOffline?: unknown;
}

export interface UpdateUserInput {
  username?: unknown;
  password?: unknown;
  role?: unknown;
  enabled?: unknown;
  maxSessions?: unknown;
  keepOffline?: unknown;
}

/** An external sign-in (OIDC) attached to a user: issuer + subject identify the person. */
export interface UserIdentity {
  issuer: string;
  subject: string;
  userId: string;
  email: string | null;
  /** The user was created by this sign-in; its role follows the IdP's admin group. */
  roleManaged: boolean;
  createdAt: number;
  lastLoginAt: number;
}
export interface OidcUserInput {
  issuer: string;
  subject: string;
  email: string | null;
  /** Preferred names for the new user, best first (preferred_username, email…). */
  names: string[];
  role: UserRole;
}

export interface UserStoreOptions {
  file: string;
  /**
   * The first admin of a new database (username "admin" if unset). The gateway passes them from
   * MIRROR_ADMIN_USERNAME and MIRROR_ACCESS_PASSWORD (clients-main.ts); an existing database is
   * never re-seeded from them.
   */
  bootstrapUsername?: string;
  bootstrapPassword?: string;
  now?: () => number;
}

export class UserStoreError extends CodedError {}

export const USER_SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const HASH_PATTERN = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{128})$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PROFILE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

interface UserRow {
  id: string;
  username: string;
  username_key: string;
  password_hash: string;
  role: UserRole;
  enabled: number;
  created_at: number;
  max_sessions: number | null;
  keep_offline: number | null;
}

export interface UserStore {
  readonly bootstrapAdmin: FrontendUser;
  authenticate(username: unknown, password: unknown): Promise<FrontendUser | null>;
  issueSession(userId: string, ttlMs?: number): UserSession;
  session(token: unknown): FrontendUser | null;
  /**
   * Makes an administrator's login act as another enabled user, or as itself again (null). From
   * then on session() answers with that user. Returns whose login it is.
   */
  actAs(token: unknown, userId: unknown): FrontendUser;
  revokeSession(token: unknown): void;
  /**
   * Called synchronously after logins of userId were revoked (logout, password, role or enabled
   * change, or deletion) or one began or stopped acting. Returns an unsubscribe function.
   */
  onLoginsRevoked(listener: (userId: string) => void): () => void;
  listUsers(): FrontendUser[];
  getUser(id: string): FrontendUser | undefined;
  createUser(input: CreateUserInput): Promise<FrontendUser>;
  updateUser(id: string, input: UpdateUserInput): Promise<FrontendUser>;
  deleteUser(id: string): void;
  profileOwner(profileId: string): string | undefined;
  listOwnedProfiles(userId: string): string[];
  defaultProfile(userId: string): string | undefined;
  setDefaultProfile(userId: string, profileId: string): void;
  assignProfile(profileId: string, userId: string): void;
  unassignProfile(profileId: string): void;
  /** Imports the complete legacy profile list once; subsequent calls cannot reclaim deleted users' data. */
  claimLegacyProfiles(profileIds: readonly string[], adminId: string): void;
  /** The user of an external identity, recording this sign-in; undefined if none. */
  identityLogin(issuer: string, subject: string, email: string | null): FrontendUser | undefined;
  /** Creates a user for a first external sign-in (no local password) with its identity. */
  createIdentityUser(input: OidcUserInput): FrontendUser;
  /** Attaches an external identity to an existing user. */
  linkIdentity(userId: string, issuer: string, subject: string, email: string | null): void;
  identities(userId: string): UserIdentity[];
  identity(issuer: string, subject: string): UserIdentity | undefined;
  /** Whether the user can sign in with a local password. */
  hasPassword(userId: string): boolean;
  close(): void;
}

export async function createUserStore(options: UserStoreOptions): Promise<UserStore> {
  const now = options.now ?? Date.now;
  const { db, finish } = await openPrivateDatabase(options.file);
  let closed = false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_key TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        acts_as TEXT REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
      CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS profile_owners (
        profile_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS profile_owners_user ON profile_owners(user_id);
      CREATE TABLE IF NOT EXISTS user_default_profiles (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        profile_id TEXT NOT NULL UNIQUE REFERENCES profile_owners(profile_id) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO user_default_profiles (user_id, profile_id)
        SELECT user_id, MIN(profile_id) FROM profile_owners GROUP BY user_id;
      CREATE TABLE IF NOT EXISTS user_identities (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT,
        role_managed INTEGER NOT NULL DEFAULT 0 CHECK (role_managed IN (0, 1)),
        created_at INTEGER NOT NULL,
        last_login_at INTEGER NOT NULL,
        PRIMARY KEY (issuer, subject)
      );
      CREATE INDEX IF NOT EXISTS user_identities_user ON user_identities(user_id);
      CREATE TABLE IF NOT EXISTS user_store_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    if (
      !db
        .prepare("PRAGMA table_info(users)")
        .all()
        .some((column) => column.name === "max_sessions")
    )
      db.exec(
        "ALTER TABLE users ADD COLUMN max_sessions INTEGER CHECK (max_sessions IS NULL OR max_sessions >= 0)",
      );
    if (
      !db
        .prepare("PRAGMA table_info(users)")
        .all()
        .some((column) => column.name === "keep_offline")
    )
      db.exec(
        "ALTER TABLE users ADD COLUMN keep_offline INTEGER CHECK (keep_offline IS NULL OR keep_offline >= 0)",
      );
    if (
      !db
        .prepare("PRAGMA table_info(auth_sessions)")
        .all()
        .some((column) => column.name === "acts_as")
    )
      db.exec(
        "ALTER TABLE auth_sessions ADD COLUMN acts_as TEXT REFERENCES users(id) ON DELETE SET NULL",
      );

    // Dummy verification follows the same scrypt path for an unknown username.
    const dummyHash = `scrypt-v1$${randomBytes(16).toString("hex")}$${randomBytes(64).toString("hex")}`;
    const transaction = <T>(operation: () => T): T => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    const rowById = (id: string): UserRow | undefined =>
      db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    const requireUser = (id: string): UserRow => {
      const user = rowById(id);
      if (!user) throw new UserStoreError(404, "USER_UNKNOWN", "没有这个用户");
      return user;
    };
    const activeAdminCount = (): number =>
      Number(
        db.prepare("SELECT count(*) AS n FROM users WHERE role = 'admin' AND enabled = 1").get()!.n,
      );
    const protectLastAdmin = (current: UserRow, role?: UserRole, enabled?: boolean) => {
      if (
        current.role === "admin" &&
        current.enabled === 1 &&
        (role !== "admin" || enabled !== true) &&
        activeAdminCount() <= 1
      )
        throw new UserStoreError(409, "USER_LAST_ADMIN", "需要保留至少一个可用的管理员");
    };
    const pruneSessions = () => {
      db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now());
    };
    // Told after a user's logins were revoked (or the user deleted), so live connections that
    // depended on them can be closed at once instead of on the next periodic check.
    const revocationListeners = new Set<(userId: string) => void>();
    const loginsRevoked = (userId: string) => {
      for (const listener of revocationListeners) {
        try {
          listener(userId);
        } catch (error) {
          console.error("login revocation listener failed:", error);
        }
      }
    };
    /** A live login and whose it is, whoever it acts as; an expired or disabled one is deleted. */
    const loginRow = (token: unknown) => {
      if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
      const digest = tokenHash(token);
      const found = db
        .prepare(
          `
        SELECT users.*, auth_sessions.expires_at, auth_sessions.acts_as FROM auth_sessions
        JOIN users ON users.id = auth_sessions.user_id WHERE token_hash = ?
      `,
        )
        .get(digest) as (UserRow & { expires_at: number; acts_as: string | null }) | undefined;
      if (!found) return null;
      if (found.enabled !== 1 || found.expires_at <= now()) {
        db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(digest);
        return null;
      }
      return { ...found, digest };
    };

    const store: UserStore = {
      get bootstrapAdmin() {
        const initial = db
          .prepare("SELECT value FROM user_store_meta WHERE key = 'bootstrap_user_id'")
          .get();
        const original = typeof initial?.value === "string" ? rowById(initial.value) : undefined;
        const user =
          original?.role === "admin" && original.enabled === 1
            ? original
            : (db
                .prepare(
                  "SELECT * FROM users WHERE role = 'admin' AND enabled = 1 ORDER BY created_at, id LIMIT 1",
                )
                .get() as UserRow | undefined);
        if (!user) throw new UserStoreError(500, "USER_NO_ADMIN", "用户数据库没有可用的管理员");
        return publicUser(user);
      },
      async authenticate(username, password) {
        let normalized: ReturnType<typeof cleanUsername>;
        try {
          normalized = cleanUsername(username);
        } catch {
          return null;
        }
        if (!validPassword(password)) return null;
        const user = db
          .prepare("SELECT * FROM users WHERE username_key = ?")
          .get(normalized.key) as UserRow | undefined;
        // External-only users have no password: verify against the dummy for equal timing.
        const hash = user && HASH_PATTERN.test(user.password_hash) ? user.password_hash : dummyHash;
        const matched = await verifyPassword(password, hash);
        if (!matched || !user || user.enabled !== 1) return null;
        // Password verification yields to account updates. A reset, disable or deletion that
        // completed meanwhile must also invalidate this already-running login.
        const current = rowById(user.id);
        return current?.enabled === 1 &&
          current.password_hash === hash &&
          current.username_key === normalized.key
          ? publicUser(current)
          : null;
      },
      issueSession(userId, ttlMs = USER_SESSION_TTL_MS) {
        if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > USER_SESSION_TTL_MS)
          throw new UserStoreError(400, "SESSION_EXPIRY", "登录有效期无效");
        const user = requireUser(userId);
        if (user.enabled !== 1) throw new UserStoreError(403, "USER_DISABLED", "这个用户已停用");
        const createdAt = now();
        const expiresAt = createdAt + ttlMs;
        const token = randomBytes(32).toString("base64url");
        transaction(() => {
          pruneSessions();
          db.prepare(
            "INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
          ).run(tokenHash(token), userId, createdAt, expiresAt);
        });
        return { user: publicUser(user), token, expiresAt };
      },
      session(token) {
        const login = loginRow(token);
        if (!login) return null;
        const actsAs =
          login.acts_as !== null && login.role === "admin" ? rowById(login.acts_as) : undefined;
        return actsAs?.enabled === 1
          ? { ...publicUser(actsAs), actedBy: login.username }
          : publicUser(login);
      },
      actAs(token, userId) {
        const login = loginRow(token);
        if (!login) throw new UserStoreError(401, "LOGIN_REQUIRED", "请重新登录");
        if (userId !== null) {
          if (login.role !== "admin")
            throw new UserStoreError(403, "ADMIN_REQUIRED", "需要管理员权限");
          if (typeof userId !== "string" || rowById(userId)?.enabled !== 1)
            throw new UserStoreError(404, "USER_UNKNOWN", "没有这个用户，或已停用");
        }
        db.prepare("UPDATE auth_sessions SET acts_as = ? WHERE token_hash = ?").run(
          userId === login.id ? null : (userId as string | null),
          login.digest,
        );
        loginsRevoked(login.id);
        return publicUser(login);
      },
      revokeSession(token) {
        if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return;
        const digest = tokenHash(token);
        const row = db
          .prepare("SELECT user_id FROM auth_sessions WHERE token_hash = ?")
          .get(digest);
        db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(digest);
        if (typeof row?.user_id === "string") loginsRevoked(row.user_id);
      },
      onLoginsRevoked(listener) {
        revocationListeners.add(listener);
        return () => revocationListeners.delete(listener);
      },
      listUsers() {
        return (
          db.prepare("SELECT * FROM users ORDER BY created_at, id").all() as unknown as UserRow[]
        ).map(publicUser);
      },
      getUser(id) {
        const user = rowById(id);
        return user === undefined ? undefined : publicUser(user);
      },
      identityLogin(issuer, subject, email) {
        const row = db
          .prepare("SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?")
          .get(issuer, subject) as { user_id: string } | undefined;
        if (!row) return undefined;
        db.prepare(
          "UPDATE user_identities SET last_login_at = ?, email = ? WHERE issuer = ? AND subject = ?",
        ).run(now(), email, issuer, subject);
        const user = rowById(row.user_id);
        return user && publicUser(user);
      },
      createIdentityUser(input) {
        const role = cleanRole(input.role);
        const id = `user-${randomUUID()}`;
        // A first sign-in may race a second tab: the identity key decides who wins.
        return transaction(() => {
          const existing = db
            .prepare("SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?")
            .get(input.issuer, input.subject) as { user_id: string } | undefined;
          if (existing) return publicUser(requireUser(existing.user_id));
          const username = availableUsername(
            input.names,
            (key) =>
              db.prepare("SELECT 1 FROM users WHERE username_key = ?").get(key) !== undefined,
          );
          const at = now();
          db.prepare(
            "INSERT INTO users (id, username, username_key, password_hash, role, enabled, created_at, max_sessions) VALUES (?, ?, ?, ?, ?, 1, ?, NULL)",
          ).run(id, username.name, username.key, NO_PASSWORD, role, at);
          db.prepare(
            "INSERT INTO user_identities (issuer, subject, user_id, email, role_managed, created_at, last_login_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          ).run(input.issuer, input.subject, id, input.email, at, at);
          return publicUser(requireUser(id));
        });
      },
      linkIdentity(userId, issuer, subject, email) {
        transaction(() => {
          requireUser(userId);
          const existing = db
            .prepare("SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?")
            .get(issuer, subject) as { user_id: string } | undefined;
          if (existing && existing.user_id !== userId)
            throw new UserStoreError(409, "IDENTITY_TAKEN", "这个外部账号已绑定到另一个用户");
          if (existing) return;
          const at = now();
          db.prepare(
            "INSERT INTO user_identities (issuer, subject, user_id, email, role_managed, created_at, last_login_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
          ).run(issuer, subject, userId, email, at, at);
        });
      },
      identities(userId) {
        return (
          db
            .prepare("SELECT * FROM user_identities WHERE user_id = ? ORDER BY created_at")
            .all(userId) as unknown as IdentityRow[]
        ).map(publicIdentity);
      },
      identity(issuer, subject) {
        const row = db
          .prepare("SELECT * FROM user_identities WHERE issuer = ? AND subject = ?")
          .get(issuer, subject) as IdentityRow | undefined;
        return row && publicIdentity(row);
      },
      hasPassword(userId) {
        return HASH_PATTERN.test(requireUser(userId).password_hash);
      },
      async createUser(input) {
        const username = cleanUsername(input.username);
        const role = cleanRole(input.role ?? "user");
        const maxSessions = cleanSessionLimit(input.maxSessions ?? null);
        const keepOffline = cleanKeepOffline(input.keepOffline ?? null);
        const hash = await hashPassword(input.password);
        const id = `user-${randomUUID()}`;
        try {
          db.prepare(
            "INSERT INTO users (id, username, username_key, password_hash, role, enabled, created_at, max_sessions, keep_offline) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)",
          ).run(id, username.name, username.key, hash, role, now(), maxSessions, keepOffline);
        } catch (error) {
          if (isUsernameConflict(error)) throw duplicateUsername();
          throw error;
        }
        return publicUser(requireUser(id));
      },
      async updateUser(id, input) {
        requireUser(id);
        const username = input.username === undefined ? undefined : cleanUsername(input.username);
        const role = input.role === undefined ? undefined : cleanRole(input.role);
        const maxSessions =
          input.maxSessions === undefined ? undefined : cleanSessionLimit(input.maxSessions);
        const keepOffline =
          input.keepOffline === undefined ? undefined : cleanKeepOffline(input.keepOffline);
        if (input.enabled !== undefined && typeof input.enabled !== "boolean")
          throw new UserStoreError(400, "USER_ENABLED", "用户状态无效");
        const hash = input.password === undefined ? undefined : await hashPassword(input.password);
        let revoked = false;
        try {
          const updated = transaction(() => {
            const current = requireUser(id);
            const nextRole = role ?? current.role;
            const enabled =
              input.enabled === undefined ? current.enabled === 1 : (input.enabled as boolean);
            protectLastAdmin(current, nextRole, enabled);
            db.prepare(
              "UPDATE users SET username = ?, username_key = ?, password_hash = ?, role = ?, enabled = ?, max_sessions = ?, keep_offline = ? WHERE id = ?",
            ).run(
              username?.name ?? current.username,
              username?.key ?? current.username_key,
              hash ?? current.password_hash,
              nextRole,
              enabled ? 1 : 0,
              maxSessions === undefined ? current.max_sessions : maxSessions,
              keepOffline === undefined ? current.keep_offline : keepOffline,
              id,
            );
            if (hash !== undefined || nextRole !== current.role || !enabled) {
              db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(id);
              revoked = true;
            }
            if (!enabled)
              db.prepare("UPDATE auth_sessions SET acts_as = NULL WHERE acts_as = ?").run(id);
            return publicUser(requireUser(id));
          });
          if (revoked) loginsRevoked(id);
          return updated;
        } catch (error) {
          if (isUsernameConflict(error)) throw duplicateUsername();
          throw error;
        }
      },
      deleteUser(id) {
        transaction(() => {
          const user = requireUser(id);
          protectLastAdmin(user);
          db.prepare("DELETE FROM users WHERE id = ?").run(id);
        });
        loginsRevoked(id);
      },
      profileOwner(profileId) {
        const row = db
          .prepare("SELECT user_id FROM profile_owners WHERE profile_id = ?")
          .get(profileId);
        return typeof row?.user_id === "string" ? row.user_id : undefined;
      },
      listOwnedProfiles(userId) {
        return db
          .prepare("SELECT profile_id FROM profile_owners WHERE user_id = ? ORDER BY profile_id")
          .all(userId)
          .map((row) => String(row.profile_id));
      },
      defaultProfile(userId) {
        const row = db
          .prepare("SELECT profile_id FROM user_default_profiles WHERE user_id = ?")
          .get(userId);
        return typeof row?.profile_id === "string" ? row.profile_id : undefined;
      },
      setDefaultProfile(userId, profileId) {
        transaction(() => {
          if (store.profileOwner(profileId) !== userId)
            throw new UserStoreError(403, "PROFILE_FORBIDDEN", "这个浏览器不属于当前用户");
          db.prepare(
            "INSERT INTO user_default_profiles (user_id, profile_id) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET profile_id = excluded.profile_id",
          ).run(userId, profileId);
        });
      },
      assignProfile(profileId, userId) {
        checkProfileId(profileId);
        transaction(() => {
          requireUser(userId);
          const owner = store.profileOwner(profileId);
          if (owner !== undefined && owner !== userId)
            throw new UserStoreError(409, "PROFILE_OWNED", "这个浏览器已属于其他用户");
          db.prepare(
            "INSERT OR IGNORE INTO profile_owners (profile_id, user_id) VALUES (?, ?)",
          ).run(profileId, userId);
          db.prepare(
            "INSERT OR IGNORE INTO user_default_profiles (user_id, profile_id) VALUES (?, ?)",
          ).run(userId, profileId);
        });
      },
      unassignProfile(profileId) {
        db.prepare("DELETE FROM profile_owners WHERE profile_id = ?").run(profileId);
      },
      claimLegacyProfiles(profileIds, adminId) {
        for (const id of profileIds) checkProfileId(id);
        transaction(() => {
          if (
            db
              .prepare("SELECT 1 FROM user_store_meta WHERE key = 'legacy_profiles_imported_v1'")
              .get()
          )
            return;
          const admin = requireUser(adminId);
          if (admin.role !== "admin" || admin.enabled !== 1)
            throw new UserStoreError(403, "USER_ADMIN_REQUIRED", "旧浏览器需要归属到可用的管理员");
          const insert = db.prepare(
            "INSERT OR IGNORE INTO profile_owners (profile_id, user_id) VALUES (?, ?)",
          );
          for (const id of profileIds) insert.run(id, adminId);
          db.prepare(
            "INSERT OR IGNORE INTO user_default_profiles (user_id, profile_id) SELECT user_id, MIN(profile_id) FROM profile_owners WHERE user_id = ? GROUP BY user_id",
          ).run(adminId);
          db.prepare(
            "INSERT INTO user_store_meta (key, value) VALUES ('legacy_profiles_imported_v1', ?)",
          ).run(adminId);
        });
      },
      close() {
        if (closed) return;
        closed = true;
        db.close();
      },
    };

    if (store.listUsers().length === 0) {
      const admin = await store.createUser({
        username: options.bootstrapUsername ?? "admin",
        password: options.bootstrapPassword,
        role: "admin",
      });
      db.prepare(
        "INSERT OR REPLACE INTO user_store_meta (key, value) VALUES ('bootstrap_user_id', ?)",
      ).run(admin.id);
    }
    // Existing databases are never re-seeded from an environment variable after a password change.
    void store.bootstrapAdmin;
    pruneSessions();
    await finish();
    return store;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** password_hash of users who only sign in externally; it never matches a password. */
const NO_PASSWORD = "external-only";

interface IdentityRow {
  issuer: string;
  subject: string;
  user_id: string;
  email: string | null;
  role_managed: number;
  created_at: number;
  last_login_at: number;
}
function publicIdentity(row: IdentityRow): UserIdentity {
  return {
    issuer: row.issuer,
    subject: row.subject,
    userId: row.user_id,
    email: row.email,
    roleManaged: row.role_managed === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

/** The first valid, free username from the candidates, else one with a numeric suffix. */
function availableUsername(
  names: string[],
  taken: (key: string) => boolean,
): { name: string; key: string } {
  const valid: { name: string; key: string }[] = [];
  for (const raw of names) {
    const cleaned = raw
      .trim()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}._@-]+/gu, "-")
      .replace(/^[^\p{L}\p{N}]+/u, "");
    const name = [...cleaned].slice(0, 56).join("");
    if (!name) continue;
    try {
      valid.push(cleanUsername(name));
    } catch {
      continue;
    }
  }
  for (const candidate of valid) if (!taken(candidate.key)) return candidate;
  // All taken: number the preferred name (bob-2); "user" only when there is no usable name.
  const base = valid[0] ?? cleanUsername("user");
  if (!valid.length && !taken(base.key)) return base;
  for (let n = 2; ; n++) {
    const candidate = cleanUsername(`${base.name}-${n}`);
    if (!taken(candidate.key)) return candidate;
  }
}

function publicUser(row: UserRow): FrontendUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    maxSessions: row.max_sessions,
    keepOffline: row.keep_offline,
  };
}

function cleanUsername(value: unknown): { name: string; key: string } {
  const name = typeof value === "string" ? value.trim().normalize("NFKC") : "";
  if ([...name].length > 64 || !/^[\p{L}\p{N}][\p{L}\p{N}._@-]*$/u.test(name))
    throw new UserStoreError(
      400,
      "USER_NAME",
      "用户名需要 1 到 64 个字，可使用字母、数字、点、下划线、@ 和连字符",
    );
  return { name, key: name.toLowerCase() };
}

function cleanRole(role: unknown): UserRole {
  if (role !== "admin" && role !== "user")
    throw new UserStoreError(400, "USER_ROLE", "用户权限无效");
  return role;
}

/** A whole number of zero or more, or null for none; anything else is refused with code. */
function cleanNonNegative(value: unknown, code: string, message: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new UserStoreError(400, code, message);
  return value;
}

const cleanSessionLimit = (value: unknown) =>
  cleanNonNegative(value, "USER_SESSION_LIMIT", "会话上限需要填写非负整数，或留空表示不限");

const cleanKeepOffline = (value: unknown) =>
  cleanNonNegative(value, "USER_KEEP_OFFLINE", "离线保留数需要填写非负整数，或留空使用默认值");

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && Buffer.byteLength(value, "utf8") <= 1024;
}

async function hashPassword(value: unknown): Promise<string> {
  if (!validPassword(value))
    throw new UserStoreError(400, "USER_PASSWORD", "密码至少需要 8 个字符，且不能超过 1024 字节");
  const salt = randomBytes(16);
  const key = await deriveKey(value, salt);
  return `scrypt-v1$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const match = HASH_PATTERN.exec(hash);
  if (!match) return false;
  const key = await deriveKey(password, Buffer.from(match[1]!, "hex"));
  return timingSafeEqual(key, Buffer.from(match[2]!, "hex"));
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, SCRYPT_OPTIONS, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function checkProfileId(id: string) {
  if (!PROFILE_PATTERN.test(id)) throw new UserStoreError(400, "PROFILE_ID", "浏览器标识无效");
}

function duplicateUsername() {
  return new UserStoreError(409, "USER_EXISTS", "这个用户名已经存在");
}

function isUsernameConflict(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes("UNIQUE constraint failed: users.username_key")
  );
}
