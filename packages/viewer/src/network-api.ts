import type { Api, CpaInstanceInfo, ProxySourceInput } from "@mirror/protocol";
import { apiRequest as request } from "./api";

export interface CpaBrowserAuthorization {
  userId: string;
  instanceId: string;
  state: string;
  proxyId: string;
}

/** A stored CPA authorization waiting for its browser; anything else in storage is ignored. */
export function isCpaBrowserAuthorization(value: unknown): value is CpaBrowserAuthorization {
  if (value === null || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  return ["userId", "instanceId", "state", "proxyId"].every(
    (key) => typeof fields[key] === "string" && fields[key] !== "",
  );
}

export const proxyApi = {
  sources: () => request("GET /api/proxy-sources"),
  usage: (id: string) => request("GET /api/proxy-sources/:id/usage", { params: { id } }),
  proxies: () => request("GET /api/proxies"),
  check: (id: string) => request("POST /api/proxies/:id/check", { params: { id } }),
  create: (body: ProxySourceInput) => request("POST /api/proxy-sources", { body }),
  update: (id: string, body: ProxySourceInput) =>
    request("PATCH /api/proxy-sources/:id", { params: { id }, body }),
  refresh: (id: string) => request("POST /api/proxy-sources/:id/refresh", { params: { id } }),
  remove: (id: string) => request("DELETE /api/proxy-sources/:id", { params: { id } }),
};

export const cpaApi = {
  openOAuth: (sid: string, instanceId: string, state: string) =>
    request("POST /api/client/session/:sid/cpa/oauth", {
      params: { sid },
      body: { instanceId, state },
    }),
  instances: () => request("GET /api/cpa/instances"),
  create: (scope: CpaInstanceInfo["scope"]) =>
    request("POST /api/cpa/instances", { body: { scope } }),
  start: (id: string) => request("POST /api/cpa/instances/:id/start", { params: { id } }),
  stop: (id: string) => request("POST /api/cpa/instances/:id/stop", { params: { id } }),
  check: (id: string) => request("POST /api/cpa/instances/:id/check", { params: { id } }),
  cancelOAuth: (id: string) =>
    request("POST /api/cpa/instances/:id/oauth/cancel", { params: { id } }),
  credentials: (id: string) =>
    request("GET /api/cpa/instances/:id/credentials", { params: { id } }),
  credentialStatus: (id: string, name: string, disabled: boolean) =>
    request("PATCH /api/cpa/instances/:id/credentials/status", {
      params: { id },
      body: { name, disabled },
    }),
  credentialProxy: (id: string, name: string, proxyId: string) =>
    request("PATCH /api/cpa/instances/:id/credentials/proxy", {
      params: { id },
      body: { name, proxyId },
    }),
  removeCredential: (id: string, name: string) =>
    request("DELETE /api/cpa/instances/:id/credentials", { params: { id }, query: { name } }),
  oauth: (id: string, proxyId: string) =>
    request("POST /api/cpa/instances/:id/oauth", {
      params: { id },
      body: { provider: "claude", proxyId },
    }),
  pendingOAuth: (id: string) => request("GET /api/cpa/instances/:id/oauth", { params: { id } }),
  oauthStatus: (id: string, state: string) =>
    request("GET /api/cpa/instances/:id/oauth/status", { params: { id }, query: { state } }),
  oauthCallback: (id: string, body: Api["POST /api/cpa/instances/:id/oauth/callback"]["body"]) =>
    request("POST /api/cpa/instances/:id/oauth/callback", { params: { id }, body }),
  keys: (id: string) => request("GET /api/cpa/instances/:id/keys", { params: { id } }),
  createKey: (id: string, name: string) =>
    request("POST /api/cpa/instances/:id/keys", { params: { id }, body: { name } }),
  removeKey: (id: string, keyId: string) =>
    request("DELETE /api/cpa/instances/:id/keys/:keyId", { params: { id, keyId } }),
};

export const remoteCcApi = {
  tokens: () => request("GET /api/remote-cc/tokens"),
  removeToken: (id: string) => request("DELETE /api/remote-cc/tokens/:id", { params: { id } }),
  device: (code: string) => request("GET /api/remote-cc/devices/:code", { params: { code } }),
  approve: (code: string) =>
    request("POST /api/remote-cc/devices/:code/approve", { params: { code } }),
  deny: (code: string) => request("POST /api/remote-cc/devices/:code/deny", { params: { code } }),
  logins: () => request("GET /api/remote-cc/logins"),
  cancelLogin: (id: string) => request("DELETE /api/remote-cc/logins/:id", { params: { id } }),
  /** Opens the sign-in page in this browser session (a new tab). */
  openLogin: (sid: string, id: string) =>
    request("POST /api/client/session/:sid/remote-cc/logins/:id/open", { params: { sid, id } }),
};
