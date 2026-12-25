// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { AccountList } from "@mirror/protocol";
import { createAccount, listAccounts, setAccountPlatform } from "./accounts";

const list: AccountList = {
  claudeExtensionAvailable: true,
  default: "default",
  platforms: ["windows", "macos", "linux"],
  defaultPlatform: "windows",
  accounts: [
    {
      id: "default",
      name: "默认账号",
      platform: "linux",
      browserEngine: "chromium",
      running: true,
      sessions: 2,
      onlineSessions: 1,
      signedIn: true,
      email: "a@example.com",
      unavailable: false,
      proxyId: "proxy-a",
      proxyName: "东京",
      claudeExtension: true,
    },
    {
      id: "p-0123456789",
      name: "工作",
      platform: "windows",
      browserEngine: "aliasmode",
      running: false,
      sessions: 0,
      onlineSessions: 0,
      signedIn: false,
      email: null,
      unavailable: false,
      proxyId: null,
      proxyName: null,
      claudeExtension: false,
    },
  ],
  current: "default",
};

function fetcher(responses: Record<string, unknown>) {
  const calls: { path: string; method: string; body?: unknown }[] = [];
  const fn = vi.fn(async (path: string, init: RequestInit = {}) => {
    calls.push({
      path,
      method: init.method ?? "GET",
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body as string) }),
    });
    const key = `${init.method ?? "GET"} ${path}`;
    const value = responses[key];
    if (value instanceof Error)
      return new Response(JSON.stringify({ error: value.message }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    return new Response(value === undefined ? null : JSON.stringify(value), {
      status: value === undefined ? 204 : 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("browser configuration API", () => {
  it("reads the list and which account the session uses", async () => {
    const { fn, calls } = fetcher({ "GET /api/accounts?sid=client-1": list });
    await expect(listAccounts("client-1", fn)).resolves.toEqual(list);
    await listAccounts(undefined, fn);
    expect(calls.map(({ path }) => path)).toEqual(["/api/accounts?sid=client-1", "/api/accounts"]);
  });

  it("creates an unbound account without switching to it", async () => {
    const { fn, calls } = fetcher({
      "POST /api/accounts": {
        id: "p-aaaaaaaaaa",
        name: "新号",
        platform: "windows",
        browserEngine: "aliasmode",
      },
    });
    const made = await createAccount("新号", undefined, fn);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/accounts"]);
    expect(calls[0]?.body).toEqual({ name: "新号" });
    expect(made.proxyId).toBeNull();
    expect(made.platform).toBe("windows");
  });

  it("creates with the selected system and updates the same profile", async () => {
    const { fn, calls } = fetcher({
      "POST /api/accounts": {
        id: "p-aaaaaaaaaa",
        name: "新号",
        platform: "macos",
        browserEngine: "aliasmode",
        proxyId: "proxy-a",
      },
      "PATCH /api/accounts/p-aaaaaaaaaa/platform": { platform: "linux" },
    });
    const made = await createAccount("新号", "proxy-a", fn, "macos");
    expect(made.platform).toBe("macos");
    await setAccountPlatform(made.id, "linux", fn);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/accounts",
        body: { name: "新号", proxyId: "proxy-a", platform: "macos" },
      },
      { method: "PATCH", path: "/api/accounts/p-aaaaaaaaaa/platform", body: { platform: "linux" } },
    ]);
  });

  it("reports a system change rejected by the server", async () => {
    const { fn } = fetcher({
      "PATCH /api/accounts/p-aaaaaaaaaa/platform": new Error("当前部署不支持此系统"),
    });
    await expect(setAccountPlatform("p-aaaaaaaaaa", "windows", fn)).rejects.toThrow(
      "当前部署不支持此系统",
    );
  });
});
