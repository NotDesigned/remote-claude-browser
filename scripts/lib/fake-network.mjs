// What 「网络与接入」 manages: proxy sources and their nodes, CPA instances with their credentials
// and keys, and the remote-cc connections. `serve` is a service of startWorkbench.
import { readJson, sendJson } from "../viewer-dist.mjs";
import { signedInAs } from "./workbench.mjs";

export function fakeNetwork({
  sources = [],
  proxies = [],
  instances = [],
  credentials = new Map(),
  keys = new Map(),
  tokens = [],
  logins = [],
  device = null,
} = {}) {
  /** Every change the page asked for: { type, id?, input? }. */
  const operations = [];
  const network = {
    sources,
    proxies,
    instances,
    credentials,
    keys,
    logins,
    operations,
    /** What checking a node finds. */
    exitHealth: (_proxyId) => ({
      status: "healthy",
      exitIp: "203.0.113.30",
      timeZone: "Asia/Tokyo",
    }),
    serve,
  };
  const oauthProxies = new Map();
  let serial = 0;

  async function serve(url, request, response) {
    const { pathname } = url;
    const user = signedInAs(request);
    const manage = (item) => user.role === "admin" || item.ownerId === user.id;
    const manageCpa = (item) =>
      item.ownerId === user.id || (item.scope === "shared" && user.role === "admin");
    const visibleProxy = (id) =>
      typeof id === "string" &&
      proxies.some((item) => item.id === id && (item.visibility === "shared" || manage(item)));
    if (/^\/api\/client\/session\/[^/]+\/cpa\/oauth$/.test(pathname)) {
      const input = await readJson(request, { allowEmpty: true });
      operations.push({ type: "oauth-open-remote", input });
      return sendJson(response, { ok: true });
    }
    if (pathname === "/api/remote-cc/tokens") return sendJson(response, { tokens });
    if (pathname === "/api/remote-cc/logins") return sendJson(response, { logins });
    if (pathname.startsWith("/api/remote-cc/devices/") && device)
      return sendJson(response, { request: device });
    if (pathname === "/api/proxies")
      return sendJson(response, {
        proxies: proxies.filter((item) => item.visibility === "shared" || manage(item)),
      });
    if (/^\/api\/proxies\/[^/]+\/check$/.test(pathname) && request.method === "POST") {
      const id = pathname.split("/")[3];
      operations.push({ type: "proxy-check", id });
      return sendJson(response, { health: { checkedAt: Date.now(), ...network.exitHealth(id) } });
    }
    if (pathname === "/api/proxy-sources") {
      if (request.method === "GET")
        return sendJson(response, {
          sources: sources
            .filter((item) => item.visibility === "shared" || manage(item))
            .map((item) => ({ ...item, canManage: manage(item) })),
        });
      const input = await readJson(request, { allowEmpty: true });
      operations.push({ type: "source-create", input });
      const source = {
        id: `source-${++serial}`,
        name: input.name,
        visibility: input.visibility,
        ownerId: user.id,
        ownerName: user.username,
        nodeCount: 1,
        subscription: !!input.url,
        updatedAt: Date.now(),
      };
      sources.push(source);
      return sendJson(response, { source: { ...source, canManage: true } });
    }
    if (pathname.startsWith("/api/proxy-sources/")) {
      const id = pathname.split("/")[3];
      const source = sources.find((item) => item.id === id);
      if (!manage(source)) return sendJson(response, { error: "没有管理来源的权限" }, 403);
      if (pathname.endsWith("/usage"))
        return sendJson(response, { usage: { profiles: 2, credentials: 1 } });
      operations.push({
        type:
          request.method === "DELETE"
            ? "source-delete"
            : pathname.endsWith("/refresh")
              ? "source-refresh"
              : "source-update",
        id,
      });
      if (request.method === "DELETE") {
        sources.splice(sources.indexOf(source), 1);
        return response.writeHead(204).end();
      }
      const changes = {};
      if (request.method === "PATCH") {
        const input = await readJson(request, { allowEmpty: true });
        operations.at(-1).input = input;
        // The list at the new address has an entry the workbench does not know.
        if (input.url) changes.skipped = [{ name: "新协议", reason: "不支持的代理类型" }];
        const { url: subscriptionUrl, content: _content, ...metadata } = input;
        Object.assign(source, metadata);
        if (subscriptionUrl) source.subscription = true;
      }
      // The refreshed subscription no longer has a node in use.
      if (pathname.endsWith("/refresh"))
        changes.lost = { nodes: ["家宽 1"], profiles: 2, credentials: 1 };
      return sendJson(response, { source: { ...source, canManage: true, ...changes } });
    }
    if (pathname === "/api/cpa/instances") {
      if (request.method === "GET")
        return sendJson(response, {
          instances: instances
            .filter((item) => item.scope === "shared" || item.ownerId === user.id)
            .map((item) => ({ ...item, canManage: manageCpa(item) })),
        });
      const input = await readJson(request, { allowEmpty: true });
      const instance = {
        id: `cpa-${++serial}`,
        ownerId: user.id,
        scope: input.scope,
        desiredState: "stopped",
        status: "stopped",
        authorization: "needs-binding",
        egress: "unchecked",
        authorizing: false,
        createdAt: Date.now(),
      };
      instances.push(instance);
      credentials.set(instance.id, [
        {
          name: "legacy-claude.json",
          provider: "claude",
          email: "legacy@example.com",
          disabled: true,
          needsBinding: true,
          unavailable: false,
          proxyId: null,
        },
      ]);
      keys.set(instance.id, []);
      return sendJson(response, { instance: { ...instance, canManage: true } });
    }
    if (pathname.startsWith("/api/cpa/instances/")) {
      const [, , , , id, action, detail] = pathname.split("/");
      const instance = instances.find((item) => item.id === id);
      if (!(manageCpa(instance) || (action === "keys" && instance.scope === "shared")))
        return sendJson(response, { error: "CPA_FORBIDDEN", message: "没有管理此实例的权限" }, 403);
      const input =
        request.method === "GET" || request.method === "DELETE"
          ? {}
          : await readJson(request, { allowEmpty: true });
      operations.push({ type: `cpa-${action}${detail ? "-" + detail : ""}`, id, input });
      if (action === "start" || action === "stop") {
        instance.status = action === "start" ? "running" : "stopped";
        instance.desiredState = instance.status;
        return sendJson(response, { instance: { ...instance, canManage: true } });
      }
      if (action === "check") {
        const health = {
          status: "healthy",
          exitIp: "203.0.113.40",
          timeZone: "Asia/Tokyo",
          checkedAt: Date.now(),
        };
        for (const credential of credentials.get(id) ?? [])
          if (credential.proxyId)
            Object.assign(credential, { timeZone: health.timeZone, exitHealth: health });
        instance.egress = "healthy";
        return sendJson(response, { instance: { ...instance, canManage: true } });
      }
      if (action === "credentials") {
        const saved = credentials.get(id) ?? [];
        if (request.method === "GET") return sendJson(response, { credentials: saved });
        if (request.method === "DELETE") {
          credentials.set(
            id,
            saved.filter((item) => item.name !== url.searchParams.get("name")),
          );
          return sendJson(response, { ok: true });
        }
        if (detail === "proxy" && !visibleProxy(input.proxyId))
          return sendJson(response, { error: "CPA_EXIT_REQUIRED", message: "请选择代理节点" }, 400);
        Object.assign(
          saved.find((item) => item.name === input.name),
          detail === "status"
            ? { disabled: input.disabled }
            : { proxyId: input.proxyId, needsBinding: false, timeZone: "Asia/Tokyo" },
        );
        return sendJson(response, { ok: true });
      }
      if (action === "oauth") {
        if (!detail && request.method === "GET")
          return sendJson(response, {
            sessions: instance.authorizing
              ? [
                  {
                    url: "https://example.com/fixture-oauth",
                    state: "fixture-state",
                    proxyId: oauthProxies.get(id),
                  },
                ]
              : [],
          });
        if (detail === "cancel") {
          instance.authorizing = false;
          return sendJson(response, { instance: { ...instance, canManage: true } });
        }
        if (detail === "callback") {
          credentials.set(id, [
            {
              name: "fixture-claude.json",
              provider: "claude",
              email: "fixture@example.com",
              disabled: false,
              unavailable: false,
              proxyId: oauthProxies.get(id),
              needsBinding: false,
              timeZone: "Asia/Tokyo",
            },
          ]);
          return sendJson(response, { ok: true });
        }
        if (detail === "status") {
          instance.authorizing = false;
          instance.authorization = "ready";
          return sendJson(response, { status: "ok" });
        }
        if (!visibleProxy(input.proxyId))
          return sendJson(response, { error: "CPA_EXIT_REQUIRED", message: "请选择代理节点" }, 400);
        oauthProxies.set(id, input.proxyId);
        instance.authorizing = true;
        return sendJson(response, {
          url: "https://example.com/fixture-oauth",
          state: "fixture-state",
          status: "ok",
        });
      }
      if (action === "keys") {
        const saved = keys.get(id) ?? [];
        if (request.method === "GET")
          return sendJson(response, {
            keys: saved.filter((item) => user.role === "admin" || item.userId === user.id),
          });
        if (request.method === "DELETE") {
          keys.set(
            id,
            saved.filter((item) => item.id !== detail),
          );
          return sendJson(response, { ok: true });
        }
        const key = {
          id: `key-${++serial}`,
          instanceId: id,
          userId: user.id,
          username: user.username,
          name: input.name,
          prefix: "rcpa_fixture",
          createdAt: Date.now(),
        };
        saved.push(key);
        keys.set(id, saved);
        return sendJson(response, { key: { ...key, token: "rcpa_fixture-once-only-token" } });
      }
    }
  }
  return network;
}
