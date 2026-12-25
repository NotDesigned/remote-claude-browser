/**
 * A device's workspaces: open or resume one, switch its profile, end it, its appearance, opening
 * a CPA or remote-cc sign-in in it, the status bar's numbers, and the health check.
 */
import { isViewport } from "@mirror/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { performance } from "node:perf_hooks";
import type { CheckedRoute, Route } from "../api-route";
import { isClaudeTheme } from "../claude/theme";
import { profileForbidden, type SessionAccess } from "../auth/session-access";
import { isPhoneRequest } from "../browser/phone-identity";
import { CpaError } from "../cpa/store";
import { HttpError } from "../http-errors";
import type { registerRemoteCcRoutes } from "../remote-cc/routes";
import type { ClientRuntime } from "../session/client-runtime";
import { ClientSessionError } from "../session/clients";
import { Timing, withTiming } from "../timing";
import type { GatewayContext } from "./context";

/** The guard of a route that serves one of the requester's workspaces (`:sid`). */
export const sessionRouteGuard =
  (access: Pick<SessionAccess<ClientRuntime>, "sessionGrant">) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    const requested = (request.params as { sid?: string })?.sid;
    if (!requested || !access.sessionGrant(request.raw, requested))
      await reply.code(403).send({ error: "这个独立会话不属于当前客户端" });
  };

export function registerSessionRoutes(
  app: FastifyInstance,
  ctx: GatewayContext,
  remoteCc: Pick<ReturnType<typeof registerRemoteCcRoutes>, "openLoginIn">,
): void {
  const {
    access,
    accounts,
    accountStore,
    clientSessions,
    cpaRuntime,
    hub,
    idleReaper,
    lock,
    registry,
    userStore,
    workspace,
    report,
  } = ctx;
  const { currentOwner, requireLiveOwner, userIdForOwner } = access;
  const requireSession = ctx.requireSession;

  /** Where there is nothing to choose, nobody is asked. */
  const onlyProfile = (userId: string): string => {
    const owned = userStore.listOwnedProfiles(userId);
    if (owned.length !== 1)
      throw new ClientSessionError(409, "PROFILE_REQUIRED", "请选择浏览器配置");
    return owned[0]!;
  };

  /** A new session whose browser did not start is given up. */
  const rollBack = (owner: string, sid: string): Promise<void> =>
    registry
      .releaseLocked(owner, sid)
      .catch((error: unknown) => report("new workspace rollback failed", error));

  app.get<Route<"GET /api/status">>("/api/status", async (request, reply) => {
    if (!currentOwner(request.raw)) throw new HttpError(401, { error: "请重新输入访问密码" });
    const sid = request.query.sid;
    if (sid && !access.ownsSession(request.raw, sid))
      throw new HttpError(403, { error: "这个会话不属于当前客户端" });
    return reply.header("cache-control", "no-store").send(ctx.status(sid));
  });
  app.post<Route<"POST /api/client/session">>(
    "/api/client/session",
    { config: workspace.config },
    async (request, reply) => {
      const owner = workspace.owner(request, 401, "请重新输入访问密码");
      const timing = new Timing();
      const queued = performance.now();
      const { record, existing, started } = await withTiming(timing, () =>
        lock.run(async () => {
          timing.add("queue", performance.now() - queued);
          const user = requireLiveOwner(request.raw, owner);
          const chosen = request.body?.account;
          if (
            chosen !== undefined &&
            (typeof chosen !== "string" ||
              !accountStore.has(chosen) ||
              !access.ownsProfile(user.id, chosen))
          )
            throw profileForbidden();
          let previous = clientSessions.findExisting(
            owner,
            request.body?.clientKey,
            request.body?.sid,
          );
          if (previous && (await registry.expireSleepingLocked(previous))) previous = undefined;
          const existing = previous !== undefined;
          if (
            !existing &&
            user.maxSessions != null &&
            clientSessions.all().filter((record) => userIdForOwner(record.owner) === user.id)
              .length >= user.maxSessions
          )
            throw new ClientSessionError(
              409,
              "USER_SESSION_LIMIT",
              `已达到会话上限（${user.maxSessions} 个），请先结束不再使用的会话`,
            );
          const before = previous && clientSessions.profileOf(previous.sid);
          const profileId =
            before !== undefined && access.ownsProfile(user.id, before)
              ? before
              : (chosen ?? onlyProfile(user.id));
          accounts.requireBrowserExit(profileId);
          const record = await clientSessions.acquire(
            owner,
            request.body?.clientKey,
            request.body?.sid,
            isPhoneRequest(request.headers["user-agent"]),
          );
          try {
            if (!existing || !access.ownsProfile(user.id, clientSessions.profileOf(record.sid))) {
              if (registry.has(record.sid))
                throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "浏览器不属于当前用户");
              await clientSessions.setProfile(owner, record.sid, profileId);
            }
            if (isViewport(request.body?.view)) record.view = request.body.view;
            idleReaper.touch(record.sid);
            hub.broadcastStatus();
            return { record, existing, ...(await registry.beginLocked(record.sid)) };
          } catch (error) {
            if (!existing) await rollBack(owner, record.sid);
            throw error;
          }
        }),
      );
      try {
        // Outside the lock, which others need while a browser starts.
        await started;
      } catch (error) {
        if (!existing)
          await lock.run(async () => {
            // Unless the same page has asked again meanwhile.
            if (clientSessions.get(record.sid) === record && !registry.isStarted(record.sid))
              await rollBack(owner, record.sid);
          });
        throw error;
      }
      if (clientSessions.get(record.sid) !== record)
        throw new ClientSessionError(409, "CLIENT_CLOSING", "会话正在结束");
      reply.header("server-timing", timing.header());
      return {
        ...clientSessions.describe(record.sid),
        account: clientSessions.profileOf(record.sid),
        sharedAccount: true,
      };
    },
  );
  /** Moves a session to another profile. Its windows close; the viewer reconnects to new ones. */
  app.post<Route<"POST /api/client/session/:sid/account">>(
    "/api/client/session/:sid/account",
    { bodyLimit: 1024, config: workspace.config },
    async (request) => {
      const owner = workspace.owner(request, 403, "这个会话不属于当前客户端");
      const id = request.body?.account;
      if (typeof id !== "string")
        throw new ClientSessionError(404, "PROFILE_UNKNOWN", "没有这个账号");
      const { sid } = request.params;
      await lock.run(async () => {
        const user = requireLiveOwner(request.raw, owner);
        if (!clientSessions.owns(owner, sid))
          throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个会话已结束");
        if (!accountStore.has(id))
          throw new ClientSessionError(404, "PROFILE_UNKNOWN", "没有这个账号");
        access.requireOwnProfile(user.id, id);
        accounts.requireBrowserExit(id);
        await registry.switchProfileLocked(owner, sid, id);
      });
      return { account: clientSessions.profileOf(sid) };
    },
  );
  app.delete<Route<"DELETE /api/client/session/:sid">>(
    "/api/client/session/:sid",
    { config: workspace.config },
    async (request, reply) => {
      const owner = workspace.owner(request, 403, "这个会话不属于当前客户端");
      await lock.run(() => {
        requireLiveOwner(request.raw, owner);
        return registry.releaseLocked(owner, request.params.sid);
      });
      return reply.code(204).send();
    },
  );
  app.get<Route<"GET /s/:sid/theme">>(
    "/s/:sid/theme",
    { preHandler: requireSession() },
    async (request) => ({
      theme:
        (await registry
          .get(request.params.sid)
          ?.theme.read()
          .catch(() => null)) ?? null,
    }),
  );
  app.post<Route<"POST /s/:sid/theme">>(
    "/s/:sid/theme",
    { preHandler: requireSession(), bodyLimit: 1024 },
    async (request) => {
      const { theme, systemDark } = request.body ?? {};
      if (!isClaudeTheme(theme)) throw new HttpError(400, { error: "未知的外观" });
      const applied =
        (await registry.get(request.params.sid)?.theme.set(theme, systemDark === true)) ?? false;
      return { applied };
    },
  );
  app.post<CheckedRoute<"POST /api/client/session/:sid/cpa/oauth">>(
    "/api/client/session/:sid/cpa/oauth",
    {
      config: workspace.config,
      preHandler: requireSession(),
      bodyLimit: 4096,
      schema: {
        body: {
          type: "object",
          required: ["instanceId", "state"],
          additionalProperties: false,
          properties: {
            instanceId: { type: "string", minLength: 1 },
            state: { type: "string", minLength: 1 },
          },
        },
      },
    },
    async (request) => {
      return await lock.run(async () => {
        // Again inside the lock: the session may have changed hands while this waited.
        const { owner } = access.authorizeSession(request.raw, request.params.sid);
        const user = requireLiveOwner(request.raw, owner);
        if (!cpaRuntime) throw new CpaError(503, "CPA_DISABLED", "CPA 未启用");
        const oauth = cpaRuntime.oauthPage(user, request.body.instanceId, request.body.state);
        const profileId = clientSessions.profileOf(request.params.sid);
        accounts.requireBrowserExit(profileId);
        if (accountStore.get(profileId)?.proxyId !== oauth.proxyId)
          throw new CpaError(
            409,
            "CPA_BROWSER_EXIT",
            "当前浏览器出口与授权节点不同，请选择出口一致的浏览器配置",
          );
        const runtime = await registry.ensureLocked(request.params.sid);
        requireLiveOwner(request.raw, owner);
        await runtime.tabs.handle({
          t: "nav",
          tab: runtime.tabs.activeTabId ?? "",
          action: "newtab",
          url: oauth.url,
        });
        return { ok: true };
      });
    },
  );
  app.post<Route<"POST /api/client/session/:sid/remote-cc/logins/:id/open">>(
    "/api/client/session/:sid/remote-cc/logins/:id/open",
    { preHandler: requireSession(), bodyLimit: 1024, config: workspace.config },
    async (request) => {
      return await lock.run(async () => {
        // Again inside the lock: the session may have changed hands while this waited.
        const { owner } = access.authorizeSession(request.raw, request.params.sid);
        const user = requireLiveOwner(request.raw, owner);
        const sid = request.params.sid;
        const runtime = await registry.ensureLocked(sid);
        requireLiveOwner(request.raw, owner);
        await remoteCc.openLoginIn(
          user.id,
          request.params.id,
          clientSessions.profileOf(sid),
          sid,
          async (login) => {
            await runtime.tabs.handle({
              t: "nav",
              tab: runtime.tabs.activeTabId ?? "",
              action: "newtab",
              url: login.url,
            });
          },
        );
        return { ok: true };
      });
    },
  );
  /** Whether the server works: one person's crashed page, listed in `pages`, is theirs to reload. */
  app.get("/healthz", async (_request, reply) => {
    const alive = accounts.allAlive();
    return reply.code(alive ? 200 : 503).send({
      ok: alive,
      browser: alive,
      pages: [...registry.values()].flatMap((runtime) =>
        runtime.recovery.status().map(({ state }) => state),
      ),
      clients: registry.size,
    });
  });
}
