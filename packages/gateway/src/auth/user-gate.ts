/** Persisted service logins; a remembered device alone never grants another user's browser. */
import type { FastifyInstance, FastifyReply, preHandlerAsyncHookHandler } from "fastify";
import type { IncomingMessage } from "node:http";
import type { FrontendUser } from "@mirror/protocol";
import type { Route } from "../api-route";
import { createAttemptLimiter } from "./attempt-limiter";
import { clearCookie, readCookie, secureCookie } from "./cookies";
import { renderGatePage } from "./gate-page";
import { isOwnOrigin } from "./origin";
import { SESSION_COOKIE } from "./middleware";
import { OidcError, OidcStaleError, type Oidc } from "./oidc";
import { USER_SESSION_TTL_MS, usernameKey, UserStoreError, type UserStore } from "./users";

export const USER_COOKIE = "__Host-mirror-user";
const FORM_TYPE = "application/x-www-form-urlencoded";

export function userSessionToken(request: IncomingMessage): string | undefined {
  return readCookie(request, USER_COOKIE);
}

const OIDC_STATE_COOKIE = "mirror-oidc-state";
function oidcMessage(error: unknown): string {
  if (error instanceof OidcError) return error.message;
  console.error("OIDC sign-in failed:", error instanceof Error ? error.message : error);
  return "单点登录失败，请重试";
}

/** A remote-cc approval code carried across the login page. */
const REMOTE_CC_COOKIE = "mirror-remote-cc";
const REMOTE_CC_CODE = /^[A-Z2-9]{4}-?[A-Z2-9]{4}$/;
function remoteCcCode(request: IncomingMessage): string | undefined {
  const value = readCookie(request, REMOTE_CC_COOKIE);
  return value !== undefined && REMOTE_CC_CODE.test(value) ? value : undefined;
}

/**
 * Where to go after signing in again (/gate?return=, from a page whose sign-in expired): only a
 * path on this site, never the gate itself. Anything else is ignored.
 */
const RETURN_COOKIE = "mirror-return";
export function gateReturnPath(value: string | null | undefined): string | undefined {
  if (!value || value.length > 2048 || !value.startsWith("/")) return;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return;
  let url: URL;
  try {
    url = new URL(value, "http://gate.invalid");
  } catch {
    return;
  }
  if (url.origin !== "http://gate.invalid") return;
  // Judged on what is returned: "/.//evil.example" has lost its dot segment here, and a browser
  // would read the rest as another site.
  if (url.pathname.startsWith("//")) return;
  if (/^\/(gate|logout)(\/|$)/.test(url.pathname)) return;
  return url.pathname + url.search;
}
function returnPath(request: IncomingMessage): string | undefined {
  const value = readCookie(request, RETURN_COOKIE);
  if (!value) return;
  try {
    return gateReturnPath(decodeURIComponent(value));
  } catch {
    return;
  }
}

export function createUserGate(options: {
  store: UserStore;
  publicOrigin?: string;
  cookiesOnSuccess?(request: IncomingMessage): readonly string[];
  /** The device the request proves to be, when somebody has signed in on it before. */
  knownDevice?(request: IncomingMessage): string | undefined;
  onLogout?(request: IncomingMessage, user: FrontendUser | null): Promise<void> | void;
  /** Sign-in through an OpenID Connect provider, next to username and password. */
  oidc?: Oidc;
  now?: () => number;
}) {
  /** Shared by every password check (sign-in, password change). */
  const attempts = createAttemptLimiter({ now: options.now });
  const currentUser = (request: IncomingMessage) =>
    options.store.session(userSessionToken(request));
  // A request without Origin is not a browser's cross-site form or fetch. Otherwise the Origin
  // must be the configured public origin, or this request's own host when none is configured.
  const allowedOrigin = (
    origin: string | undefined,
    site: string | undefined,
    host: string | undefined,
  ) => site !== "cross-site" && (!origin || isOwnOrigin(origin, host, options.publicOrigin));
  const page = (reply: FastifyReply, code = 200, error?: string) =>
    reply
      .code(code)
      .header("cache-control", "no-store")
      // no-referrer turns a browser's native form-navigation Origin into "null".
      // Keep same-origin form submissions verifiable without sending referrers to other sites.
      .header("referrer-policy", "same-origin")
      .type("text/html; charset=utf-8")
      .send(renderGatePage(error, options.oidc?.settings.label));
  /** Starts a workbench session for user and leaves the gate (keeping a remote-cc code). */
  const signedIn = (
    request: IncomingMessage,
    reply: FastifyReply,
    user: FrontendUser,
    ttlMs = USER_SESSION_TTL_MS,
    extraCookies: string[] = [],
  ) => {
    const session = options.store.issueSession(user.id, ttlMs);
    const pending = remoteCcCode(request);
    const back = returnPath(request);
    reply.header("set-cookie", [
      secureCookie(USER_COOKIE, session.token, { maxAge: Math.floor(ttlMs / 1000) }),
      ...(options.cookiesOnSuccess?.(request) ?? []),
      ...extraCookies,
      ...(pending ? [clearCookie(REMOTE_CC_COOKIE)] : []),
      ...(readCookie(request, RETURN_COOKIE) !== undefined
        ? [clearCookie(RETURN_COOKIE, "/gate")]
        : []),
    ]);
    return reply
      .code(303)
      .header("cache-control", "no-store")
      .header("location", pending ? `/?new=1&remote-cc=${pending}` : (back ?? "/?new=1"))
      .send();
  };
  const preHandler: preHandlerAsyncHookHandler = async (request, reply) => {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      !allowedOrigin(
        request.headers.origin,
        request.headers["sec-fetch-site"] as string | undefined,
        request.headers.host,
      )
    )
      return reply.code(403).send({ error: "请求来源不受信任" });
    const url = new URL(request.raw.url ?? "/", "http://local");
    const path = url.pathname;
    if (
      ["/gate", "/healthz", "/logout"].includes(path) ||
      (options.oidc && path.startsWith("/gate/oidc/")) ||
      currentUser(request.raw)
    )
      return;
    if ((request.method === "GET" || request.method === "HEAD") && !/^\/(api|s)\//.test(path)) {
      // A remote-cc approval link survives the login (?remote-cc=CODE).
      const code = url.searchParams.get("remote-cc");
      if (code && REMOTE_CC_CODE.test(code))
        reply.header("set-cookie", secureCookie(REMOTE_CC_COOKIE, code, { maxAge: 600 }));
      return reply.code(302).header("location", "/gate").send();
    }
    return reply
      .code(401)
      .header("cache-control", "no-store")
      .send({ error: "请登录工作台", gate: "/gate" });
  };
  /** Whether the request carries a live service login. */
  const isSignedIn = (request: IncomingMessage) => currentUser(request) !== null;
  return {
    currentUser,
    preHandler,
    attempts,
    isSignedIn,
    /** A viewer's WebSocket upgrade needs the same live login. */
    authorizeUpgrade: isSignedIn,
    registerRoutes(app: FastifyInstance) {
      if (!app.hasContentTypeParser(FORM_TYPE))
        app.addContentTypeParser(FORM_TYPE, { parseAs: "string" }, (_request, body, done) => {
          const form = new URLSearchParams(String(body));
          done(null, { username: form.get("username"), password: form.get("password") });
        });
      app.get("/gate", async (request, reply) => {
        const back = gateReturnPath(
          new URL(request.raw.url ?? "/gate", "http://local").searchParams.get("return"),
        );
        if (currentUser(request.raw))
          return reply
            .code(302)
            .header("location", back ?? "/")
            .send();
        // Kept for the sign-in that follows, by password or single sign-on (both under /gate).
        if (back)
          reply.header(
            "set-cookie",
            secureCookie(RETURN_COOKIE, encodeURIComponent(back), { path: "/gate", maxAge: 600 }),
          );
        return page(reply);
      });
      app.post<{ Body: { username?: unknown; password?: unknown } }>(
        "/gate",
        { bodyLimit: 8192 },
        async (request, reply) => {
          const attempt = attempts.begin({
            ip: request.ip,
            name: usernameKey(request.body?.username),
            holder: options.knownDevice?.(request.raw),
          });
          if (!attempt) {
            reply.header("retry-after", "2");
            return page(reply, 429, "尝试次数较多，请稍后再试。");
          }
          let user: FrontendUser | null;
          try {
            user = await options.store.authenticate(request.body?.username, request.body?.password);
          } catch (error) {
            attempt.release();
            throw error;
          }
          if (!user) {
            attempt.fail();
            return page(reply, 401, "用户名或密码不正确。");
          }
          attempt.succeed();
          return signedIn(request.raw, reply, user);
        },
      );
      const oidc = options.oidc;
      if (oidc) {
        // The state cookie binds a callback to the browser that started the sign-in.
        const stateCookie = (state: string, maxAge: number) =>
          secureCookie(OIDC_STATE_COOKIE, state, { path: "/gate/oidc", maxAge });
        const begin = async (reply: FastifyReply, purpose: "login" | "link", userId?: string) => {
          try {
            const started = await oidc.start(purpose, userId);
            return reply
              .code(302)
              .header("cache-control", "no-store")
              .header("set-cookie", stateCookie(started.state, 600))
              .header("location", started.url)
              .send();
          } catch (error) {
            return page(
              reply,
              error instanceof OidcError ? error.statusCode : 502,
              oidcMessage(error),
            );
          }
        };
        app.get("/gate/oidc/start", async (_request, reply) => begin(reply, "login"));
        // A signed-in user attaches their external account (then may sign in either way).
        app.get("/gate/oidc/link", async (request, reply) => {
          const user = currentUser(request.raw);
          if (!user) return reply.code(302).header("location", "/gate").send();
          // The provider knows the administrator, not the user acted as: it would be their account.
          if (user.actedBy)
            return page(reply, 403, "以别人的身份操作时不能绑定单点登录账号，请由本人登录后绑定");
          return begin(reply, "link", user.id);
        });
        app.get("/gate/oidc/callback", async (request, reply) => {
          const clear = stateCookie("", 0);
          try {
            const url = new URL(request.raw.url ?? "/", oidc.settings.redirectUri);
            const done = await oidc.finish(url, readCookie(request.raw, OIDC_STATE_COOKIE));
            if (done.purpose === "link") {
              const user = currentUser(request.raw);
              if (!user || user.id !== done.userId)
                throw new OidcError(400, "绑定已过期，请登录后重新绑定");
              options.store.linkIdentity(
                user.id,
                done.profile.issuer,
                done.profile.subject,
                done.profile.email,
              );
              return reply
                .code(303)
                .header("cache-control", "no-store")
                .header("set-cookie", clear)
                .header("location", "/?account=linked")
                .send();
            }
            const user = await oidc.signIn(done.profile);
            return signedIn(request.raw, reply, user, oidc.settings.sessionTtlMs, [clear]);
          } catch (error) {
            // The provider still knows the person, so this takes them in without a word. Somebody
            // signed in was linking an account, which starts only where they ask for it.
            if (error instanceof OidcStaleError && !currentUser(request.raw))
              return begin(reply, "login");
            reply.header("set-cookie", clear);
            if (error instanceof UserStoreError)
              return page(reply, error.statusCode, error.message);
            return page(
              reply,
              error instanceof OidcError ? error.statusCode : 500,
              oidcMessage(error),
            );
          }
        });
      }
      app.post<Route<"POST /logout">>("/logout", async (request, reply) => {
        const user = currentUser(request.raw);
        options.store.revokeSession(userSessionToken(request.raw));
        try {
          await options.onLogout?.(request.raw, user);
        } finally {
          reply.header(
            "set-cookie",
            [USER_COOKIE, SESSION_COOKIE].map((name) => clearCookie(name)),
          );
        }
        return reply.code(204).header("cache-control", "no-store").send();
      });
    },
  };
}
