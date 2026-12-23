import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import type { Api, ApiRoute, FrontendUser } from "@mirror/protocol";
import type { CheckedRoute } from "../api-route";
import { codeAnswer, type ErrorStyle } from "../http-errors";
import { CpaError } from "./store";
import { PROXY_NODE_PATTERN, type CpaRuntime } from "./runtime";

interface RouteOptions {
  runtime: CpaRuntime;
  currentUser(request: IncomingMessage): FrontendUser | null | undefined;
}
const textField = { type: "string", minLength: 1, maxLength: 2048 };
const proxyNodeField = { ...textField, pattern: PROXY_NODE_PATTERN };
/** CPA routes answer `{ error: code, message }`; anything else is the instance failing. */
export const cpaErrors: ErrorStyle = (error) =>
  error instanceof CpaError
    ? codeAnswer(error)
    : { status: 502, body: { error: "CPA_OPERATION", message: "CPA 操作失败，请检查实例状态" } };

export function registerCpaRoutes(app: FastifyInstance, options: RouteOptions) {
  type Request<R extends ApiRoute> = FastifyRequest<CheckedRoute<R>>;
  /** `body` is the JSON schema of each field, and `required` the fields that must be there. */
  const route = <R extends ApiRoute>(
    name: R,
    operation: (
      user: FrontendUser,
      request: Request<R>,
    ) => Api[R]["reply"] | Promise<Api[R]["reply"]>,
    body?: Record<keyof Request<R>["body"], unknown>,
    required = Object.keys(body ?? {}) as (keyof Request<R>["body"])[],
  ) => {
    const [method, url] = name.split(" ") as [HTTPMethods, string];
    app.route({
      method,
      url,
      schema: body && {
        body: { type: "object", properties: body, required, additionalProperties: false },
      },
      config: { errors: cpaErrors },
      async handler(request, reply) {
        reply.header("cache-control", "no-store");
        const user = options.currentUser(request.raw);
        if (!user?.enabled) throw new CpaError(401, "LOGIN_REQUIRED", "请先登录");
        return await operation(user, request as Request<R>);
      },
    });
  };
  const runtime = options.runtime;
  route("GET /api/cpa/instances", async (user) => ({ instances: await runtime.list(user) }));
  route(
    "POST /api/cpa/instances",
    async (user, { body }) => ({ instance: await runtime.create(user, body.scope) }),
    { scope: { enum: ["user", "shared"] } },
  );
  route("POST /api/cpa/instances/:id/start", async (user, { params }) => ({
    instance: await runtime.start(user, params.id),
  }));
  route("POST /api/cpa/instances/:id/stop", async (user, { params }) => ({
    instance: await runtime.stop(user, params.id),
  }));
  route("POST /api/cpa/instances/:id/check", async (user, { params }) => ({
    instance: await runtime.check(user, params.id),
  }));
  route("GET /api/cpa/instances/:id/credentials", async (user, { params }) => ({
    credentials: await runtime.credentials(user, params.id),
  }));
  route(
    "PATCH /api/cpa/instances/:id/credentials/status",
    async (user, { params, body }) => {
      await runtime.credentialStatus(user, params.id, body.name, body.disabled);
      return { ok: true };
    },
    { name: textField, disabled: { type: "boolean" } },
  );
  route(
    "PATCH /api/cpa/instances/:id/credentials/proxy",
    async (user, { params, body }) => {
      await runtime.credentialProxy(user, params.id, body.name, body.proxyId);
      return { ok: true };
    },
    { name: textField, proxyId: proxyNodeField },
  );
  route("DELETE /api/cpa/instances/:id/credentials", async (user, { params, query }) => {
    if (!query.name) throw new CpaError(400, "CPA_CREDENTIAL", "需要凭据名称");
    await runtime.deleteCredential(user, params.id, query.name);
    return { ok: true };
  });
  route(
    "POST /api/cpa/instances/:id/oauth",
    (user, { params, body }) => runtime.startOAuth(user, params.id, body.proxyId),
    { provider: { const: "claude" }, proxyId: proxyNodeField },
  );
  route("GET /api/cpa/instances/:id/oauth", (user, { params }) => ({
    sessions: runtime.pendingOAuth(user, params.id),
  }));
  route("POST /api/cpa/instances/:id/oauth/cancel", async (user, { params }) => ({
    instance: await runtime.cancelOAuth(user, params.id),
  }));
  route("GET /api/cpa/instances/:id/oauth/status", (user, { params, query }) => {
    if (!query.state) throw new CpaError(400, "CPA_OAUTH_STATE", "需要登录会话标识");
    return runtime.oauthStatus(user, params.id, query.state);
  });
  route(
    "POST /api/cpa/instances/:id/oauth/callback",
    async (user, { params, body }) => {
      await runtime.oauthCallback(user, params.id, body);
      return { ok: true };
    },
    {
      state: textField,
      code: textField,
      redirectUrl: { ...textField, maxLength: 8192 },
      error: textField,
    },
    ["state"],
  );
  route("GET /api/cpa/instances/:id/keys", (user, { params }) => ({
    keys: runtime.listKeys(user, params.id),
  }));
  route(
    "POST /api/cpa/instances/:id/keys",
    (user, { params, body }) => ({ key: runtime.issueKey(user, params.id, body.name) }),
    { name: { type: "string", minLength: 1, maxLength: 160 } },
  );
  route("DELETE /api/cpa/instances/:id/keys/:keyId", (user, { params }) => {
    runtime.revokeKey(user, params.id, params.keyId);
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
