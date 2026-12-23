import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import type { ExitHealth, FrontendUser } from "@mirror/protocol";
import type { CheckedRoute, Route } from "../api-route";
import { messageAnswer, type ErrorStyle } from "../http-errors";
import { SubscriptionFormatError } from "./subscription";
import { MAX_SUBSCRIPTION_BYTES, ProxyCatalogError, type ProxyCatalog } from "./catalog";

/**
 * Proxy routes answer `{ error: message, code }`. Unusable subscription text is the person's to
 * fix; anything else is left to the gateway's generic answer, which does not repeat its message.
 */
export const proxyErrors: ErrorStyle = (error) =>
  error instanceof ProxyCatalogError
    ? messageAnswer(error)
    : error instanceof SubscriptionFormatError
      ? { status: 400, body: { error: error.message, code: "PROXY_SOURCE_INVALID" } }
      : undefined;

export function registerProxyRoutes(
  app: FastifyInstance,
  options: {
    catalog: ProxyCatalog;
    currentUser(request: IncomingMessage): FrontendUser | null;
    checkProxy(user: FrontendUser, id: string): Promise<ExitHealth>;
  },
) {
  const userFor = (request: IncomingMessage) => {
    const user = options.currentUser(request);
    if (!user) throw new ProxyCatalogError(401, "LOGIN_REQUIRED", "请重新登录");
    return user;
  };
  const config = { errors: proxyErrors };
  const text = { type: "string" };
  const sourceBody = {
    bodyLimit: MAX_SUBSCRIPTION_BYTES,
    config,
    schema: {
      body: {
        type: "object",
        properties: { name: text, visibility: text, content: text, url: text },
      },
    },
  };
  app.get<Route<"GET /api/proxy-sources">>(
    "/api/proxy-sources",
    { config },
    async (request, reply) =>
      reply
        .header("cache-control", "no-store")
        .send({ sources: options.catalog.listSources(userFor(request.raw)) }),
  );
  app.get<Route<"GET /api/proxies">>("/api/proxies", { config }, async (request, reply) =>
    reply
      .header("cache-control", "no-store")
      .send({ proxies: options.catalog.listNodes(userFor(request.raw)) }),
  );
  app.post<Route<"POST /api/proxies/:id/check">>(
    "/api/proxies/:id/check",
    { config },
    async (request, reply) => {
      const user = userFor(request.raw);
      options.catalog.getNodeConfig(user, request.params.id);
      return reply.header("cache-control", "no-store").send({
        health: await options.checkProxy(user, request.params.id),
      });
    },
  );
  app.get<Route<"GET /api/proxy-sources/:id/usage">>(
    "/api/proxy-sources/:id/usage",
    { config },
    async (request, reply) =>
      reply.header("cache-control", "no-store").send({
        usage: options.catalog.sourceUsage(userFor(request.raw), request.params.id),
      }),
  );
  app.post<CheckedRoute<"POST /api/proxy-sources">>(
    "/api/proxy-sources",
    sourceBody,
    async (request) => ({
      source: await options.catalog.importSource(userFor(request.raw), request.body),
    }),
  );
  app.patch<CheckedRoute<"PATCH /api/proxy-sources/:id">>(
    "/api/proxy-sources/:id",
    sourceBody,
    async (request) => ({
      source: await options.catalog.updateSource(
        userFor(request.raw),
        request.params.id,
        request.body,
      ),
    }),
  );
  app.post<Route<"POST /api/proxy-sources/:id/refresh">>(
    "/api/proxy-sources/:id/refresh",
    { config },
    async (request) => ({
      source: await options.catalog.refreshSource(userFor(request.raw), request.params.id),
    }),
  );
  app.delete<Route<"DELETE /api/proxy-sources/:id">>(
    "/api/proxy-sources/:id",
    { config },
    async (request, reply) => {
      await options.catalog.removeSource(userFor(request.raw), request.params.id);
      return reply.code(204).send();
    },
  );
}
