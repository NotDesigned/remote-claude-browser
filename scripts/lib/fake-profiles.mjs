// The browser configurations of the picker (/api/accounts), and opening one of them. `serve` is a
// service of startWorkbench; the arrays record what the page asked for.
import { readJson, sendJson } from "../viewer-dist.mjs";

/** A configuration nobody has opened; `proxies` below names its exit. */
export function profile(id, name, fields = {}) {
  return {
    id,
    name,
    platform: "windows",
    browserEngine: "aliasmode",
    running: false,
    sessions: 0,
    onlineSessions: 0,
    signedIn: false,
    email: null,
    proxyId: null,
    claudeExtension: false,
    ...fields,
  };
}

export function fakeProfiles({
  accounts = [profile("default", "默认配置")],
  proxies = [],
  defaultPlatform = "windows",
  passkeys = [],
} = {}) {
  const profiles = {
    accounts,
    /** What sites saved: SavedPasskey, each with the `profile` it is in. */
    passkeys,
    defaultAccount: "default",
    /** The configuration of the session in use. */
    current: "default",
    /** What checking the exit of a configuration finds. */
    exitHealth: (_account) => ({ status: "healthy", exitIp: "203.0.113.20" }),
    admissions: [],
    switches: [],
    creations: [],
    renames: [],
    deletions: [],
    defaultChanges: [],
    proxyChanges: [],
    platformChanges: [],
    claudeExtensionChanges: [],
    serve,
  };
  /** The configuration each client key opened. */
  const opened = new Map();
  let currentKey;

  const named = (account) => {
    const proxy = proxies.find((item) => item.id === account.proxyId);
    return { ...account, proxyName: proxy?.name ?? null, proxyVisibility: proxy?.visibility };
  };

  async function serve(url, request, response) {
    const { pathname } = url;
    if (pathname === "/api/client/session" && request.method === "POST") {
      const admission = await readJson(request);
      profiles.admissions.push(admission);
      currentKey = admission.clientKey;
      profiles.current = opened.get(currentKey) ?? admission.account ?? profiles.defaultAccount;
      opened.set(currentKey, profiles.current);
      return sendJson(response, { sid: "client-1", label: "Fixture", sharedAccount: true });
    }
    if (pathname === "/api/client/session/client-1/account") {
      const body = await readJson(request);
      profiles.current = body.account;
      opened.set(currentKey, profiles.current);
      profiles.switches.push(body);
      return sendJson(response, { account: profiles.current });
    }
    if (pathname === "/api/accounts" && request.method === "POST") {
      const { name, proxyId, platform } = await readJson(request);
      if (!proxies.some((item) => item.id === proxyId))
        return sendJson(response, { error: "请选择出口节点" }, 400);
      profiles.creations.push({ name, proxyId, platform });
      const account = profile("p-9876543210", name, { platform, proxyId });
      accounts.push(account);
      return sendJson(response, named(account));
    }
    if (pathname === "/api/accounts")
      return sendJson(response, {
        claudeExtensionAvailable: true,
        platforms: ["macos", "windows", "linux"],
        defaultPlatform,
        accounts: accounts
          .map(named)
          .sort(
            (a, b) =>
              Number(b.id === profiles.defaultAccount) - Number(a.id === profiles.defaultAccount),
          ),
        current: url.searchParams.has("sid") ? profiles.current : null,
        default: profiles.defaultAccount,
      });

    const [, id, action = ""] = /^\/api\/accounts\/([^/]+)(\/.+)?$/.exec(pathname) ?? [];
    const account = accounts.find((item) => item.id === id);
    if (!account) return;
    const saved = passkeys.findIndex((item) => action === `/passkeys/${item.id}`);
    if (saved >= 0 && request.method === "DELETE") {
      passkeys.splice(saved, 1);
      return response.writeHead(204).end();
    }
    switch (`${request.method} ${action}`) {
      case "POST /exit/check":
        return sendJson(response, {
          scope: account.running ? "browser" : "node",
          health: { checkedAt: Date.now(), ...profiles.exitHealth(account) },
        });
      case "PATCH /proxy": {
        const { proxyId } = await readJson(request);
        account.proxyId = proxyId;
        profiles.proxyChanges.push({ id, proxyId });
        return sendJson(response, named(account));
      }
      case "PATCH /platform": {
        const { platform } = await readJson(request);
        Object.assign(account, { platform, browserEngine: "aliasmode" });
        profiles.platformChanges.push({ id, platform });
        return sendJson(response, { platform });
      }
      case "PATCH /claude-extension": {
        const { enabled } = await readJson(request);
        account.claudeExtension = enabled;
        profiles.claudeExtensionChanges.push({ id, enabled });
        return sendJson(response, { enabled });
      }
      case "GET /passkeys":
        return sendJson(response, {
          passkeys: passkeys
            .filter((item) => item.profile === id)
            .map(({ profile: _, ...passkey }) => passkey),
        });
      case "PATCH ": {
        const { name } = await readJson(request);
        account.name = name.trim().replace(/\s+/g, " ");
        profiles.renames.push({ id, name: account.name });
        return sendJson(response, named(account));
      }
      case "POST /default":
        profiles.defaultAccount = id;
        profiles.defaultChanges.push(id);
        return sendJson(response, { account: id });
      case "DELETE ":
        if (id === profiles.defaultAccount)
          return sendJson(response, { error: "默认配置不能删除" }, 409);
        accounts.splice(accounts.indexOf(account), 1);
        profiles.deletions.push(id);
        return response.writeHead(204).end();
    }
  }
  return profiles;
}
