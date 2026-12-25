/**
 * Sign-in through an external OpenID Connect provider (e.g. SphereN Auth / authentik), next to
 * the local username and password. Authorization code flow with PKCE (S256), state and nonce;
 * openid-client verifies the ID token (signature from the provider's JWKS, issuer, audience,
 * expiry, nonce). A person is identified by issuer + subject; the email is only shown.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as client from "openid-client";
import type { FrontendUser, UserRole } from "@mirror/protocol";
import type { UserStore } from "./users";
import { UserStoreError } from "./users";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** The exact redirect URI registered with the provider. */
  redirectUri: string;
  scopes: string;
  /** Button text on the sign-in page. */
  label: string;
  /** Members of this group (groups claim) become administrators of users created by sign-in. */
  adminGroup?: string;
  /** If any are set, a first sign-in must match one (domain/email need a verified email). */
  allowedDomains: string[];
  allowedEmails: string[];
  allowedGroups: string[];
  /** Lifetime of a session started by this sign-in. */
  sessionTtlMs: number;
  /** remote-cc tokens of external-only users stop working after this long without a sign-in. */
  revalidateMs: number;
}

const DAY = 24 * 60 * 60 * 1000;
const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

/** Settings from MIRROR_OIDC_*; undefined when OIDC is not configured. */
export function oidcSettingsFromEnv(
  env: NodeJS.ProcessEnv,
  publicOrigin: string | undefined,
): OidcSettings | undefined {
  const issuer = env.MIRROR_OIDC_ISSUER?.trim();
  if (!issuer) return undefined;
  const clientId = env.MIRROR_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.MIRROR_OIDC_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret)
    throw new Error("MIRROR_OIDC_ISSUER needs MIRROR_OIDC_CLIENT_ID and MIRROR_OIDC_CLIENT_SECRET");
  if (!publicOrigin && !env.MIRROR_OIDC_REDIRECT_URI)
    throw new Error("MIRROR_OIDC_ISSUER needs MIRROR_PUBLIC_ORIGIN (or MIRROR_OIDC_REDIRECT_URI)");
  const days = (name: string, fallback: number) => {
    // Compose passes unset variables as "": treat that as unset.
    const value = Number(env[name]?.trim() || fallback);
    if (!Number.isFinite(value) || value <= 0 || value > 60)
      throw new Error(`${name} must be between 1 and 60 days`);
    return value * DAY;
  };
  return {
    issuer,
    clientId,
    clientSecret,
    redirectUri: env.MIRROR_OIDC_REDIRECT_URI?.trim() || `${publicOrigin}/gate/oidc/callback`,
    scopes: env.MIRROR_OIDC_SCOPES?.trim() || "openid profile email",
    label: env.MIRROR_OIDC_LABEL?.trim() || "使用单点登录",
    adminGroup: env.MIRROR_OIDC_ADMIN_GROUP?.trim() || undefined,
    allowedDomains: list(env.MIRROR_OIDC_ALLOWED_DOMAINS).map((d) => d.replace(/^@/, "")),
    allowedEmails: list(env.MIRROR_OIDC_ALLOWED_EMAILS),
    allowedGroups: list(env.MIRROR_OIDC_ALLOWED_GROUPS),
    sessionTtlMs: days("MIRROR_OIDC_SESSION_DAYS", 7),
    revalidateMs: days("MIRROR_OIDC_REVALIDATE_DAYS", 30),
  };
}

export class OidcError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The callback of a sign-in this browser did begin, but too long ago or before an update of the
 * gateway: beginning again loses nothing.
 */
export class OidcStaleError extends OidcError {}

const EXPIRED = "登录已过期或不是从这个浏览器发起的，请重新登录";

/** The claims this integration uses, from the ID token and the userinfo endpoint. */
export interface OidcProfile {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  names: string[];
  groups: string[];
  /** What the ID token leaves out while the userinfo endpoint failed: unknown, not empty. */
  unread: ("email" | "groups")[];
}

/** Whether a first sign-in may create an account. No allow-list = everyone the provider lets in. */
export function admitted(settings: OidcSettings, profile: OidcProfile): boolean {
  const { allowedDomains, allowedEmails, allowedGroups } = settings;
  if (!allowedDomains.length && !allowedEmails.length && !allowedGroups.length) return true;
  const groups = profile.groups.map((group) => group.toLowerCase());
  if (allowedGroups.some((group) => groups.includes(group))) return true;
  const email = profile.emailVerified ? profile.email?.toLowerCase() : undefined;
  if (!email) return false;
  return (
    allowedEmails.includes(email) ||
    allowedDomains.includes(email.slice(email.lastIndexOf("@") + 1))
  );
}

export function roleFor(settings: OidcSettings, profile: OidcProfile): UserRole {
  return settings.adminGroup && profile.groups.includes(settings.adminGroup) ? "admin" : "user";
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Builds the profile from ID token claims merged with userinfo, or null when that failed. */
export function profileFrom(
  claims: Record<string, unknown>,
  read: Record<string, unknown> | null = {},
): OidcProfile {
  const userinfo = read ?? {};
  const unread: OidcProfile["unread"] = [];
  if (!read && claims.groups === undefined) unread.push("groups");
  if (!read && (claims.email === undefined || claims.email_verified === undefined))
    unread.push("email");
  const all = { ...userinfo, ...claims };
  const email = text(all.email);
  return {
    issuer: String(claims.iss),
    subject: String(claims.sub),
    email,
    emailVerified: all.email_verified === true,
    names: [
      text(all.preferred_username),
      text(all.nickname),
      email?.split("@")[0] ?? null,
      text(all.name),
    ].filter((name): name is string => name !== null),
    groups: [...new Set([...strings(claims.groups), ...strings(userinfo.groups)])],
    unread,
  };
}

const PENDING_TTL_MS = 10 * 60_000;

interface Pending {
  purpose: "login" | "link";
  /** Who links an account. */
  userId?: string;
}

/**
 * A sign-in under way is not kept here, where anybody could fill the room for it and a restart
 * would lose it: its state says what it is for, under the gateway's signature, and the nonce and
 * the PKCE verifier are made from the state with the same key.
 */
function createStates(key: Buffer, now: () => number) {
  const mac = (use: string, value: string) =>
    createHmac("sha256", key).update(`${use}\0${value}`).digest("base64url");
  return {
    issue({ purpose, userId = "" }: Pending): string {
      const expires = now() + PENDING_TTL_MS;
      const said = [randomBytes(24).toString("base64url"), expires, purpose, userId].join(".");
      return `${said}.${mac("state", said)}`;
    },
    /** What the sign-in is for, or undefined when it is not one of this gateway's, or too old. */
    read(state: string): Pending | undefined {
      const end = state.lastIndexOf(".");
      const signature = Buffer.from(state.slice(end + 1));
      const expected = Buffer.from(mac("state", state.slice(0, Math.max(end, 0))));
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return;
      const [, expires, purpose, userId] = state.split(".");
      if (Number(expires) <= now()) return;
      return { purpose: purpose as Pending["purpose"], userId };
    },
    nonce: (state: string) => mac("nonce", state),
    verifier: (state: string) => mac("verifier", state),
  };
}

export type Oidc = ReturnType<typeof createOidc>;

export function createOidc(
  settings: OidcSettings,
  options: {
    store: UserStore;
    /** Signs the states of sign-ins under way; the same after a restart, they go on. */
    key: Buffer;
    now?: () => number;
    /** Tests reach a local provider over plain HTTP. */
    insecure?: boolean;
  },
) {
  const now = options.now ?? Date.now;
  const states = createStates(options.key, now);
  let discovered: Promise<client.Configuration> | undefined;
  const configuration = () => {
    discovered ??= client
      .discovery(new URL(settings.issuer), settings.clientId, settings.clientSecret, undefined, {
        // Also verify the ID token's signature against the provider's JWKS (by default it
        // is trusted on the strength of TLS alone when it comes from the token endpoint).
        execute: [
          client.enableNonRepudiationChecks,
          ...(options.insecure ? [client.allowInsecureRequests] : []),
        ],
      })
      .catch((error: unknown) => {
        // Retry discovery on the next sign-in instead of caching the failure.
        discovered = undefined;
        console.error("OIDC discovery failed:", error instanceof Error ? error.message : error);
        throw new OidcError(502, "暂时无法连接单点登录服务，请稍后重试");
      });
    return discovered;
  };
  const store = options.store;

  return {
    settings,
    /** The provider's authorization URL and the state to bind to this browser (cookie). */
    async start(purpose: "login" | "link", userId?: string) {
      const config = await configuration();
      const state = states.issue({ purpose, userId });
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: settings.redirectUri,
        scope: settings.scopes,
        state,
        nonce: states.nonce(state),
        code_challenge: await client.calculatePKCECodeChallenge(states.verifier(state)),
        code_challenge_method: "S256",
      });
      return { url: url.href, state };
    },
    /**
     * Completes the provider's callback. browserState is the state this browser started with
     * (from its cookie): a callback carried to another browser is refused.
     */
    async finish(callbackUrl: URL, browserState: string | undefined) {
      const state = callbackUrl.searchParams.get("state");
      if (!state || browserState !== state) throw new OidcError(400, EXPIRED);
      const pending = states.read(state);
      if (!pending) throw new OidcStaleError(400, EXPIRED);
      const providerError = callbackUrl.searchParams.get("error");
      if (providerError)
        throw new OidcError(
          403,
          providerError === "access_denied" ? "单点登录拒绝了这次登录" : "单点登录未完成，请重试",
        );
      const config = await configuration();
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: states.verifier(state),
          expectedState: state,
          expectedNonce: states.nonce(state),
          idTokenExpected: true,
        });
      } catch (error) {
        console.error(
          "OIDC token exchange failed:",
          error instanceof Error ? error.message : error,
        );
        throw new OidcError(400, "单点登录校验失败，请重新登录");
      }
      const claims = tokens.claims() as Record<string, unknown> | undefined;
      if (!claims?.sub) throw new OidcError(400, "单点登录没有返回身份信息");
      let userinfo: Record<string, unknown> | null = {};
      // Optional: groups and email usually come in the ID token too.
      if (config.serverMetadata().userinfo_endpoint)
        try {
          userinfo = await client.fetchUserInfo(config, tokens.access_token, String(claims.sub));
        } catch (error) {
          console.error("OIDC userinfo failed:", error instanceof Error ? error.message : error);
          userinfo = null;
        }
      return { profile: profileFrom(claims, userinfo), ...pending };
    },
    /**
     * The local user for a completed sign-in, provided the allow-list (still) admits the person:
     * an existing identity, or a new account (auto-provisioning). Keeps the role of users
     * created by sign-in in step with the admin group.
     */
    async signIn(profile: OidcProfile): Promise<FrontendUser> {
      const { allowedDomains, allowedEmails, allowedGroups } = settings;
      const unreadable = () =>
        new OidcError(502, "暂时无法从单点登录读取你的用户组或邮箱，请稍后重试");
      // The allow-list applies to every sign-in, not only the first: someone removed from the
      // allowed groups or domains must not keep signing in through an identity created earlier.
      // Checked before identityLogin so a refused attempt does not count as a recent sign-in.
      if (!admitted(settings, profile)) {
        if (
          (allowedGroups.length && profile.unread.includes("groups")) ||
          (allowedDomains.length + allowedEmails.length && profile.unread.includes("email"))
        )
          throw unreadable();
        throw new OidcError(
          403,
          store.identity(profile.issuer, profile.subject)
            ? "你的单点登录账号已不在这个工作台的允许范围内（用户组或邮箱域名），请联系管理员"
            : "你的单点登录账号没有使用这个工作台的权限，请联系管理员",
        );
      }
      let user = store.identityLogin(profile.issuer, profile.subject, profile.email);
      if (!user) {
        user = store.createIdentityUser({
          issuer: profile.issuer,
          subject: profile.subject,
          email: profile.email,
          names: profile.names,
          role: roleFor(settings, profile),
        });
      } else if (
        settings.adminGroup &&
        store.identity(profile.issuer, profile.subject)?.roleManaged
      ) {
        const role = roleFor(settings, profile);
        // An administrator: without the groups, neither to keep the role nor to lose it.
        if (role !== user.role && profile.unread.includes("groups")) throw unreadable();
        if (role !== user.role)
          try {
            user = await store.updateUser(user.id, { role });
          } catch (error) {
            // The last administrator keeps the role; anything else is a real failure.
            if (!(error instanceof UserStoreError && error.code === "USER_LAST_ADMIN")) throw error;
          }
      }
      if (!user.enabled) throw new OidcError(403, "这个账户已停用，请联系管理员");
      return user;
    },
    /** Whether an external-only user still has a recent sign-in (remote-cc tokens depend on it). */
    recentlySignedIn(userId: string): boolean {
      const identities = store.identities(userId);
      if (!identities.length || store.hasPassword(userId)) return true;
      const last = Math.max(...identities.map((identity) => identity.lastLoginAt));
      return now() - last < settings.revalidateMs;
    },
  };
}
