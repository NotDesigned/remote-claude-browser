import type { IncomingMessage } from "node:http";
import type { FastifyInstance } from "fastify";
import type { FrontendUser } from "@mirror/protocol";
import type { Route } from "../api-route";
import { messageAnswer, type ErrorStyle } from "../http-errors";
import { ClientSessionError, type createClientSessions } from "../session/clients";
import type { createLifecycleLock } from "../session/lifecycle-lock";
import type { AttemptLimiter } from "./attempt-limiter";
import { userSessionToken } from "./user-gate";
import { usernameKey, UserStoreError, type UserStore } from "./users";

/** Account routes answer `{ error: message, code }`; anything else is Fastify's default 500. */
export const accountErrors: ErrorStyle = (error) =>
  error instanceof UserStoreError || error instanceof ClientSessionError
    ? messageAnswer(error)
    : undefined;

export function registerAccountRoutes(
  app: FastifyInstance,
  options: {
    store: UserStore;
    sessions: Awaited<ReturnType<typeof createClientSessions>>;
    lifecycle: ReturnType<typeof createLifecycleLock>;
    currentUser(request: IncomingMessage): FrontendUser | null | undefined;
    currentOwner(request: IncomingMessage): string | undefined;
    userIdForOwner(owner: string): string | undefined;
    profileName(id: string): string;
    onlineSessions(): ReadonlySet<string>;
    stopSession(owner: string, sid: string): Promise<void>;
    onPasswordChanged(userId: string): void;
    /** The sign-in page's limiter: a password change is a password check like any other. */
    attempts: AttemptLimiter;
    /** Single sign-on, when configured: shown on the account page for linking. */
    oidc?: { label: string; issuer: string };
  },
) {
  const userFor = (request: IncomingMessage) => {
    const user = options.currentUser(request);
    if (!user?.enabled) throw new UserStoreError(401, "LOGIN_REQUIRED", "请重新登录");
    return user;
  };
  const config = { errors: accountErrors };
  app.get<Route<"GET /api/me">>("/api/me", { config }, async (request, reply) => {
    const user = userFor(request.raw);
    return reply.header("cache-control", "no-store").send({
      user,
      hasPassword: options.store.hasPassword(user.id),
      sso: options.oidc
        ? {
            label: options.oidc.label,
            linked: options.store
              .identities(user.id)
              .filter((identity) => identity.issuer === options.oidc!.issuer)
              .map((identity) => ({ email: identity.email, lastLoginAt: identity.lastLoginAt })),
          }
        : null,
    });
  });
  app.post<Route<"POST /api/me/password">>(
    "/api/me/password",
    { bodyLimit: 4096, config },
    async (request, reply) => {
      const user = userFor(request.raw);
      if (request.body?.password === undefined)
        throw new UserStoreError(400, "USER_PASSWORD", "请输入新密码");
      // The check runs outside the lifecycle lock, so a slow or repeated one holds up nobody
      // else's sessions, and under the same limits as signing in.
      const attempt = options.attempts.begin({
        ip: request.ip,
        name: usernameKey(user.username),
        holder: user.id,
      });
      if (!attempt) {
        reply.header("retry-after", "2");
        throw new UserStoreError(429, "TOO_MANY_ATTEMPTS", "尝试次数较多，请稍后再试");
      }
      let verified: FrontendUser | null;
      try {
        verified = await options.store.authenticate(user.username, request.body?.currentPassword);
      } catch (error) {
        attempt.release();
        throw error;
      }
      if (verified?.id !== user.id) {
        attempt.fail();
        throw new UserStoreError(400, "CURRENT_PASSWORD", "当前密码不正确");
      }
      attempt.succeed();
      await options.lifecycle.run(async () => {
        // Still the same signed-in user: a logout or reset during the check ends this request.
        if (userFor(request.raw).id !== user.id)
          throw new UserStoreError(401, "LOGIN_REQUIRED", "请重新登录");
        await options.store.updateUser(user.id, { password: request.body?.password });
        options.onPasswordChanged(user.id);
      });
      return reply.code(204).send();
    },
  );
  // Like su: an administrator's login becomes another user's until it stops or signs out.
  app.post<Route<"POST /api/admin/acting">>(
    "/api/admin/acting",
    { bodyLimit: 4096, config },
    async (request, reply) => {
      const token = userSessionToken(request.raw);
      const admin = options.store.actAs(token, request.body?.userId ?? "");
      console.log(`acting: ${admin.username} as ${options.store.session(token)?.username}`);
      return reply.code(204).send();
    },
  );
  app.delete<Route<"DELETE /api/me/acting">>(
    "/api/me/acting",
    { config },
    async (request, reply) => {
      const user = userFor(request.raw);
      options.store.actAs(userSessionToken(request.raw), null);
      if (user.actedBy) console.log(`acting: ${user.actedBy} as ${user.username} ended`);
      return reply.code(204).send();
    },
  );
  app.get<Route<"GET /api/me/sessions">>("/api/me/sessions", { config }, async (request, reply) => {
    const user = userFor(request.raw);
    const online = options.onlineSessions();
    const sessions = options.sessions
      .all()
      .filter((record) => options.userIdForOwner(record.owner) === user.id)
      .map((record) => {
        const profileId = options.sessions.profileOf(record.sid);
        return {
          ...options.sessions.describe(record),
          profileId,
          profileName: options.profileName(profileId),
          currentDevice: record.owner === options.currentOwner(request.raw),
          online: online.has(record.sid),
          createdAt: record.createdAt,
        };
      });
    return reply.header("cache-control", "no-store").send({ sessions });
  });
  app.delete<Route<"DELETE /api/me/sessions/:sid">>(
    "/api/me/sessions/:sid",
    { config },
    async (request, reply) => {
      await options.lifecycle.run(async () => {
        const user = userFor(request.raw);
        const record = options.sessions.get(request.params.sid);
        if (!record) return; // It ended already.
        if (options.userIdForOwner(record.owner) !== user.id)
          throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个会话不属于当前用户");
        await options.stopSession(record.owner, record.sid);
      });
      return reply.code(204).send();
    },
  );
}
