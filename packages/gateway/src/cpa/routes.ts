import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FrontendUser } from "../auth/users";
import { codeAnswer, type ErrorStyle } from "../http-errors";
import { CpaError } from "./store";
import { PROXY_NODE_PATTERN, type CpaRuntime } from "./runtime";

interface RouteOptions {
  runtime: CpaRuntime;
  currentUser(request: IncomingMessage): FrontendUser | null | undefined;
}
const textField = { type: "string", minLength: 1, maxLength: 2048 };
const proxyNodeField = { ...textField, pattern: PROXY_NODE_PATTERN };
const bodySchema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
/** CPA routes answer `{ error: code, message }`; anything else is the instance failing. */
export const cpaErrors: ErrorStyle = (error) =>
  error instanceof CpaError
    ? codeAnswer(error)
    : { status: 502, body: { error: "CPA_OPERATION", message: "CPA 操作失败，请检查实例状态" } };

export function registerCpaRoutes(app: FastifyInstance, options: RouteOptions) {
  const root = "/api/cpa/instances";
  const route = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    operation: (user: FrontendUser, request: FastifyRequest) => unknown,
    body?: unknown,
  ) => {
    app.route({
      method,
      url: `${root}${path}`,
      schema: body ? { body } : undefined,
      config: { errors: cpaErrors },
      async handler(request, reply) {
        reply.header("cache-control", "no-store");
        const user = options.currentUser(request.raw);
        if (!user?.enabled)
          return reply.code(401).send({ error: "LOGIN_REQUIRED", message: "请先登录" });
        return await operation(user, request);
      },
    });
  };
  const id = (request: FastifyRequest) => (request.params as { id: string }).id;
  const runtime = options.runtime;
  route("GET", "", async (user) => ({ instances: await runtime.list(user) }));
  route(
    "POST",
    "",
    async (user, req) => ({
      instance: await runtime.create(user, (req.body as { scope: "user" | "shared" }).scope),
    }),
    bodySchema({ scope: { enum: ["user", "shared"] } }, ["scope"]),
  );
  route("POST", "/:id/start", async (user, req) => ({
    instance: await runtime.start(user, id(req)),
  }));
  route("POST", "/:id/stop", async (user, req) => ({
    instance: await runtime.stop(user, id(req)),
  }));
  route("POST", "/:id/check", async (user, req) => ({
    instance: await runtime.check(user, id(req)),
  }));
  route("GET", "/:id/credentials", async (user, req) => ({
    credentials: await runtime.credentials(user, id(req)),
  }));
  route(
    "PATCH",
    "/:id/credentials/status",
    async (user, req) => {
      const body = req.body as { name: string; disabled: boolean };
      await runtime.credentialStatus(user, id(req), body.name, body.disabled);
      return { ok: true };
    },
    bodySchema({ name: textField, disabled: { type: "boolean" } }, ["name", "disabled"]),
  );
  route(
    "PATCH",
    "/:id/credentials/proxy",
    async (user, req) => {
      const body = req.body as { name: string; proxyId: string };
      await runtime.credentialProxy(user, id(req), body.name, body.proxyId);
      return { ok: true };
    },
    bodySchema({ name: textField, proxyId: proxyNodeField }, ["name", "proxyId"]),
  );
  route("DELETE", "/:id/credentials", async (user, req) => {
    const name = (req.query as { name?: string }).name;
    if (!name) throw new CpaError(400, "CPA_CREDENTIAL", "需要凭据名称");
    await runtime.deleteCredential(user, id(req), name);
    return { ok: true };
  });
  route(
    "POST",
    "/:id/oauth",
    (user, req) => runtime.startOAuth(user, id(req), (req.body as { proxyId: string }).proxyId),
    bodySchema({ provider: { const: "claude" }, proxyId: proxyNodeField }, ["provider", "proxyId"]),
  );
  route("GET", "/:id/oauth", (user, req) => ({
    sessions: runtime.pendingOAuth(user, id(req)),
  }));
  route("POST", "/:id/oauth/cancel", async (user, req) => ({
    instance: await runtime.cancelOAuth(user, id(req)),
  }));
  route("GET", "/:id/oauth/status", (user, req) => {
    const state = (req.query as { state?: string }).state;
    if (!state) throw new CpaError(400, "CPA_OAUTH_STATE", "需要登录会话标识");
    return runtime.oauthStatus(user, id(req), state);
  });
  route(
    "POST",
    "/:id/oauth/callback",
    async (user, req) => {
      await runtime.oauthCallback(
        user,
        id(req),
        req.body as { state: string; code?: string; redirectUrl?: string; error?: string },
      );
      return { ok: true };
    },
    bodySchema(
      {
        state: textField,
        code: textField,
        redirectUrl: { ...textField, maxLength: 8192 },
        error: textField,
      },
      ["state"],
    ),
  );
  route("GET", "/:id/keys", (user, req) => ({ keys: runtime.listKeys(user, id(req)) }));
  route(
    "POST",
    "/:id/keys",
    (user, req) => ({ key: runtime.issueKey(user, id(req), (req.body as { name: string }).name) }),
    bodySchema({ name: { type: "string", minLength: 1, maxLength: 160 } }, ["name"]),
  );
  route("DELETE", "/:id/keys/:keyId", (user, req) => {
    runtime.revokeKey(user, id(req), (req.params as { keyId: string }).keyId);
    return { ok: true };
  });
}

const HOP_HEADERS = new Set([
  "connection",
  "transfer-encoding",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);
/**
 * The upstream path for an inference request: dot segments resolved the way the broker and CPA
 * see them, and still under /v1/. Encoded separators and dots are refused outright, since a
 * server that decodes before routing would see a different path than the one checked here.
 */
export function cpaInferencePath(raw: string): string | undefined {
  return cpaUpstreamPath(raw, /^\/v1\//);
}

/** The same rule for the native management API, which lives under /v0/management/ and /v8/management/. */
export function cpaManagementPath(raw: string): string | undefined {
  return cpaUpstreamPath(raw, /^\/v[08]\/management\//);
}

function cpaUpstreamPath(raw: string, allowed: RegExp): string | undefined {
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return undefined;
  let url: URL;
  try {
    url = new URL(raw, "http://cpa.invalid");
  } catch {
    return undefined;
  }
  if (url.origin !== "http://cpa.invalid") return undefined;
  if (/%(2f|5c|2e)/i.test(url.pathname) || !allowed.test(url.pathname)) return undefined;
  return url.pathname + url.search;
}

// CPA passes request headers through to the upstream provider. Nothing that names the caller's
// address or the proxies in front of the gateway may leave this host.
const CLIENT_ADDRESS_HEADERS = new Set([
  "forwarded",
  "via",
  "x-real-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "x-original-forwarded-for",
  "true-client-ip",
  "fastly-client-ip",
  "fly-client-ip",
  "client-ip",
  "remote-addr",
  "x-appengine-user-ip",
  "x-azure-clientip",
  "x-azure-socketip",
  "akamai-origin-hop",
]);
const CLIENT_ADDRESS_PREFIXES = ["x-forwarded-", "cf-", "x-envoy-", "x-amzn-"];
export function stripClientAddressHeaders(headers: IncomingHttpHeaders) {
  for (const name of Object.keys(headers))
    if (
      CLIENT_ADDRESS_HEADERS.has(name) ||
      CLIENT_ADDRESS_PREFIXES.some((prefix) => name.startsWith(prefix))
    )
      delete headers[name];
  return headers;
}
/** Aborts when the caller hangs up before its answer, so CPA does not go on with it for nobody. */
export function callerGone(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  // "close" also follows every answer that was sent whole.
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) gone.abort();
  });
  return gone.signal;
}
export function registerCpaInferenceRoutes(app: FastifyInstance, runtime: CpaRuntime) {
  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    url: "/v1/*",
    bodyLimit: 33_554_432,
    config: { errors: cpaErrors },
    async handler(request, reply) {
      const path = cpaInferencePath(request.raw.url ?? "");
      if (path === undefined) return reply.code(400).send({ error: "请求路径无效" });
      const auth = request.headers.authorization;
      const token =
        typeof auth === "string" && auth.startsWith("Bearer ")
          ? auth.slice(7)
          : request.headers["x-api-key"];
      const instance = runtime.inference(typeof token === "string" ? token : "");
      const headers: IncomingHttpHeaders = {
        ...request.headers,
        authorization: `Bearer ${instance.apiKey}`,
      };
      delete headers.host;
      delete headers["x-api-key"];
      delete headers.cookie;
      delete headers["content-length"];
      for (const name of HOP_HEADERS) delete headers[name];
      stripClientAddressHeaders(headers);
      const body =
        request.body === undefined
          ? undefined
          : Buffer.isBuffer(request.body)
            ? request.body
            : JSON.stringify(request.body);
      const response = await runtime.driver.request(instance, {
        method: request.method,
        path,
        headers,
        body,
        signal: callerGone(reply),
      });
      reply.code(response.statusCode ?? 502);
      for (const [name, value] of Object.entries(response.headers))
        if (value !== undefined && !HOP_HEADERS.has(name) && name !== "set-cookie")
          reply.header(name, value);
      return reply.send(response);
    },
  });
}
