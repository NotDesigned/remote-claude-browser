// @vitest-environment node
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, RouteOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_ASLEEP_CODE, type FrontendUser, type UserChanges } from "@mirror/protocol";
import type { Unchecked } from "./api-route";
import { mintInvite } from "./auth/invite";
import { SESSION_COOKIE } from "./auth/middleware";
import { createUserStore } from "./auth/users";
import { fakeChrome } from "./browser/fake-chrome.test-util";
import { startClientGateway } from "./clients-main";
import { createPasskeyStore } from "./passkey/store";
import { ClientSessionError } from "./session/clients";
import { createProfileStore } from "./session/profiles";

const hooks = vi.hoisted(() => ({
  browserMemoryBytes: 64 * 1048576,
  memoryUsedBytes: 128 * 1048576,
  closeSession: vi.fn(),
  /** Every route the gateway registered. */
  routes: [] as RouteOptions[],
  cpaStop: vi.fn(async (_instance: unknown) => {}),
  stopEgress: vi.fn(async (_scope: string) => {}),
  checkEgress: vi.fn(async (_scope: string) => ({
    status: "healthy",
    timeZone: "Asia/Tokyo",
    exitIp: "203.0.113.20",
    checkedAt: 1000,
  })),
  beforeCreate: undefined as ((name: unknown) => Promise<void>) | undefined,
  beforeRemove: undefined as ((id: unknown) => Promise<void>) | undefined,
  beforeRm: undefined as ((path: unknown) => void) | undefined,
  beforeUserUpdate: undefined as
    ((id: string, input: Unchecked<UserChanges>) => Promise<void>) | undefined,
  launch: vi.fn(async () => {
    throw new Error("management and forbidden-session requests must never start Chrome");
  }),
  brokerStop: vi.fn(async () => {}),
  brokerLaunch: vi.fn(async (..._args: unknown[]): Promise<object> => {
    throw new Error("management and forbidden-session requests must never start a broker browser");
  }),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rm: async (...args: Parameters<typeof original.rm>) => {
      hooks.beforeRm?.(args[0]);
      return original.rm(...args);
    },
  };
});
vi.mock("./cpa/broker-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cpa/broker-client")>()),
  createCpaBrokerDriver: () => ({
    ensure: async () => {},
    remove: async () => {},
    stop: hooks.cpaStop,
    status: async () => "running",
    request: async () =>
      Object.assign(
        Readable.from([
          JSON.stringify({
            status: "ok",
            state: "fixture-state",
            url: "https://claude.ai/oauth",
            files: [],
          }),
        ]),
        { statusCode: 200, headers: { "content-type": "application/json" } },
      ),
  }),
}));
vi.mock("./egress/runtime-client", () => ({
  createRuntimeClient: () => ({
    startEgress: async (scope: string) => ({
      proxyUrl: "http://fixture.invalid",
      externalProxyUrl: `http://${scope}:x@fixture.invalid`,
    }),
    stopEgress: hooks.stopEgress,
    checkEgress: hooks.checkEgress,
    timeZoneForEgress: async () => ({
      timeZone: "Asia/Tokyo",
      exitIp: "203.0.113.20",
      checkedAt: 1000,
    }),
    egressStatus: async () => ({
      status: "healthy",
      timeZone: "Asia/Tokyo",
      exitIp: "203.0.113.20",
      checkedAt: 1000,
    }),
  }),
}));

vi.mock("./browser/launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser/launch")>()),
  launchBrowser: hooks.launch,
}));
vi.mock("./browser/broker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser/broker")>()),
  launchBrokerBrowser: hooks.brokerLaunch,
  // The exit is prepared ahead of the launch; here the launch is the runtime's boundary.
  prepareBrokerBrowser: async () => {},
  stopBrokerBrowser: hooks.brokerStop,
}));
vi.mock("./session/profiles", async (importOriginal) => {
  const original = await importOriginal<typeof import("./session/profiles")>();
  return {
    ...original,
    async createProfileStore(...args: Parameters<typeof original.createProfileStore>) {
      const store = await original.createProfileStore(...args);
      return {
        ...store,
        async create(...createArgs: Parameters<typeof store.create>) {
          const [name] = createArgs;
          await hooks.beforeCreate?.(name);
          return store.create(...createArgs);
        },
        async remove(id: unknown) {
          await hooks.beforeRemove?.(id);
          return store.remove(id);
        },
      };
    },
  };
});
vi.mock("./auth/users", async (importOriginal) => {
  const original = await importOriginal<typeof import("./auth/users")>();
  return {
    ...original,
    async createUserStore(...args: Parameters<typeof original.createUserStore>) {
      const store = await original.createUserStore(...args);
      const update = store.updateUser;
      store.updateUser = async (id, input) => {
        await hooks.beforeUserUpdate?.(id, input);
        return update(id, input);
      };
      return store;
    },
  };
});
vi.mock("./http-errors", async (importOriginal) => {
  const original = await importOriginal<typeof import("./http-errors")>();
  return {
    ...original,
    registerErrorHandler(app: FastifyInstance) {
      hooks.routes = [];
      app.addHook("onRoute", (route) => void hooks.routes.push(route));
      original.registerErrorHandler(app);
    },
  };
});
vi.mock("./ws/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ws/server")>();
  return {
    ...original,
    createWsServer(...args: Parameters<typeof original.createWsServer>) {
      const server = original.createWsServer(...args);
      const close = server.closeSession.bind(server);
      server.closeSession = (...closeArgs) => {
        hooks.closeSession(...closeArgs);
        return close(...closeArgs);
      };
      return server;
    },
  };
});
vi.mock("./monitor/resources", () => ({
  createResourceSampler: () => ({
    sample: async () => ({
      sampledAt: Date.now(),
      cpuPercent: 0,
      cpuCount: 1,
      memoryUsedBytes: hooks.memoryUsedBytes,
      memoryTotalBytes: 4096 * 1048576,
      browserMemoryBytes: hooks.browserMemoryBytes,
      browserMemoryLimitBytes: 3584 * 1048576,
    }),
  }),
}));

const PASSWORD = "initial-admin-password";
const BOB_PASSWORD = "independent-bob-password";
const ORIGIN = "https://workspace.example";
const SECRET = "test-only-durable-device-secret";
const directories: string[] = [];
const gateways: Awaited<ReturnType<typeof startClientGateway>>[] = [];

interface Paths {
  profile: string;
  accounts: string;
  users: string;
  sessions: string;
}

beforeEach(() => {
  hooks.browserMemoryBytes = 64 * 1048576;
  hooks.memoryUsedBytes = 128 * 1048576;
  hooks.closeSession.mockClear();
  hooks.beforeCreate = undefined;
  hooks.beforeRemove = undefined;
  hooks.beforeUserUpdate = undefined;
  hooks.launch.mockClear();
  hooks.brokerStop.mockReset();
  hooks.brokerLaunch.mockReset();
  hooks.brokerLaunch.mockRejectedValue(
    new ClientSessionError(503, "BROWSER_TEST_BOUNDARY", "浏览器运行时边界"),
  );
  vi.stubEnv("MIRROR_E2E", undefined);
  vi.stubEnv("MIRROR_ACCESS_PASSWORD", PASSWORD);
  vi.stubEnv("MIRROR_ADMIN_USERNAME", "admin");
  vi.stubEnv("MIRROR_AUTH_SECRET", SECRET);
  vi.stubEnv("MIRROR_PUBLIC_ORIGIN", ORIGIN);
  vi.stubEnv("BROWSER_CDP_URL", undefined);
  vi.stubEnv("MIRROR_RUNTIME_SOCKET", undefined);
  vi.stubEnv("MIRROR_BROWSER_ENGINE", undefined);
  vi.stubEnv("CPA_BROKER_SOCKET", undefined);
  vi.stubEnv("RESEND_API_KEY", undefined);
  vi.stubEnv("RESEND_WEBHOOK_SECRET", undefined);
  vi.stubEnv("RESEND_RECEIVING_DOMAIN", undefined);
  vi.stubEnv("RESEND_VERIFICATION_FROM", undefined);
  vi.stubEnv("GATEWAY_PORT", "3000");
});

afterEach(async () => {
  hooks.closeSession.mockReset();
  hooks.beforeRm = undefined;
  hooks.beforeCreate = undefined;
  hooks.beforeRemove = undefined;
  hooks.beforeUserUpdate = undefined;
  for (const gateway of gateways.splice(0)) await gateway.stop();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function fixture(prepare?: (paths: Paths) => Promise<void>) {
  const profile = await mkdtemp(join(tmpdir(), "tenant-routes-"));
  directories.push(profile);
  const paths = {
    profile,
    accounts: join(profile, "accounts.json"),
    users: join(profile, "users.sqlite"),
    sessions: join(profile, "client-sessions.json"),
  };
  vi.stubEnv("CHROME_USER_DATA_DIR", profile);
  vi.stubEnv("MIRROR_ACCOUNTS_DIR", join(profile, "browsers"));
  vi.stubEnv("MIRROR_USERS_DB", paths.users);
  await prepare?.(paths);
  const gateway = await startClientGateway({ listen: false, signals: false });
  gateways.push(gateway);
  return { ...gateway, paths };
}

function api(
  app: FastifyInstance,
  cookie: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: { cookie, origin: ORIGIN },
    ...(payload === undefined ? {} : { payload }),
  });
}

async function login(app: FastifyInstance, username = "admin", password = PASSWORD) {
  const response = await app.inject({
    method: "POST",
    url: "/gate",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
    payload: new URLSearchParams({ username, password }).toString(),
  });
  expect(response.statusCode).toBe(303);
  const headers = response.headers["set-cookie"];
  if (!headers) throw new Error("missing remembered login");
  return (Array.isArray(headers) ? headers : [headers])
    .map((header) => header.split(";", 1)[0]!)
    .join("; ");
}

function withDevice(cookie: string, device: string) {
  const token = mintInvite(
    { sid: device, role: "driver", exp: Math.floor(Date.now() / 1000) + 3600 },
    Buffer.from(SECRET),
  );
  return `${cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${SESSION_COOKIE}=`))
    .join("; ")}; ${SESSION_COOKIE}=${token}`;
}

async function createBob(app: FastifyInstance, admin: string, role = "user") {
  const response = await api(app, admin, "POST", "/api/users", {
    username: "bob",
    password: BOB_PASSWORD,
    role,
  });
  expect(response.statusCode).toBe(201);
  return response.json<FrontendUser>();
}

async function bindExit(app: FastifyInstance, cookie: string, profileId: string) {
  expect(
    (
      await api(app, cookie, "POST", "/api/proxy-sources", {
        name: "私有测试出口",
        visibility: "private",
        content: "http://fixture-user:fixture-secret@bound-exit.invalid:8080",
      })
    ).statusCode,
  ).toBe(200);
  const node = (await api(app, cookie, "GET", "/api/proxies")).json().proxies[0];
  expect(
    (await api(app, cookie, "PATCH", `/api/accounts/${profileId}/proxy`, { proxyId: node.id }))
      .statusCode,
  ).toBe(200);
}

describe("multi-user management routes", () => {
  it("lets admins inspect and end sessions across devices while enforcing per-user creation limits", async () => {
    const { app } = await fixture(async (paths) => {
      vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/fixture-runtime.sock");
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-7", owner: "device-a", clientKey: "first", createdAt: 1 },
          { sid: "client-8", owner: "device-b", clientKey: "second", createdAt: 2 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-a");
    const current = (await api(app, admin, "GET", "/api/me")).json().user;
    await bindExit(app, admin, "default");
    const bob = await createBob(app, admin);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const initial = await api(app, admin, "GET", "/api/admin/overview");
    expect(initial.statusCode).toBe(200);
    expect(
      initial.json().users.find((user: { id: string }) => user.id === current.id),
    ).toMatchObject({
      profileCount: 1,
      sessionCount: 2,
      onlineSessions: 0,
      maxSessions: null,
      keepOffline: null,
    });
    expect(initial.json().keepOfflineDefault).toBe(2);
    expect(initial.json().sessions).toHaveLength(2);
    // How page assets were fetched, counts only.
    expect(initial.json().assetLanes).toEqual({
      cdp: 0,
      blob: 0,
      direct: { range: 0, "cdp-failed": 0 },
      refused: { range: 0, "cdp-failed": 0 },
    });
    expect(initial.json().sessions[0]).toMatchObject({
      username: "admin",
      online: false,
      running: false,
    });
    expect(initial.body).not.toMatch(/clientKey|password_hash|"owner"/);
    expect((await api(app, bobCookie, "GET", "/api/admin/overview")).statusCode).toBe(403);
    expect((await api(app, bobCookie, "DELETE", "/api/admin/sessions/client-7")).statusCode).toBe(
      403,
    );
    expect(
      (await api(app, bobCookie, "PATCH", `/api/users/${bob.id}`, { maxSessions: null }))
        .statusCode,
    ).toBe(403);
    expect(
      (await api(app, bobCookie, "PATCH", `/api/users/${bob.id}`, { keepOffline: 9 })).statusCode,
    ).toBe(403);
    for (const keepOffline of [-1, 1.5, "2", true]) {
      const refused = await api(app, admin, "PATCH", `/api/users/${bob.id}`, { keepOffline });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe("USER_KEEP_OFFLINE");
    }
    const kept = await api(app, admin, "PATCH", `/api/users/${bob.id}`, { keepOffline: 1 });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().keepOffline).toBe(1);
    // Not a reason to sign the user out.
    expect((await api(app, bobCookie, "GET", "/api/me")).statusCode).toBe(200);
    expect(
      (await api(app, admin, "GET", "/api/admin/overview"))
        .json()
        .users.find((user: { id: string }) => user.id === bob.id),
    ).toMatchObject({ keepOffline: 1 });
    expect(
      (await api(app, admin, "PATCH", `/api/users/${bob.id}`, { keepOffline: null })).json()
        .keepOffline,
    ).toBeNull();
    const created = await api(app, admin, "POST", "/api/users", {
      username: "carol",
      password: BOB_PASSWORD,
      keepOffline: 2,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().keepOffline).toBe(2);
    expect(
      (
        await api(app, admin, "POST", "/api/users", {
          username: "dave",
          password: BOB_PASSWORD,
          keepOffline: -1,
        })
      ).json().code,
    ).toBe("USER_KEEP_OFFLINE");
    expect(
      (await api(app, admin, "PATCH", `/api/users/${current.id}`, { maxSessions: 1 })).statusCode,
    ).toBe(200);
    const blocked = await api(app, withDevice(admin, "device-new"), "POST", "/api/client/session", {
      clientKey: "new",
      account: "default",
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe("USER_SESSION_LIMIT");
    // Resuming an existing session still reaches the browser boundary despite a lower quota.
    const resumed = await api(app, admin, "POST", "/api/client/session", {
      clientKey: "first",
      sid: "client-7",
    });
    expect(resumed.statusCode).toBe(503);
    expect(resumed.json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect((await api(app, admin, "GET", "/api/admin/overview")).json().sessions).toHaveLength(2);
    for (const sid of ["client-7", "client-8"])
      expect((await api(app, admin, "DELETE", `/api/admin/sessions/${sid}`)).statusCode).toBe(204);
    const admitted = await api(app, admin, "POST", "/api/client/session", {
      clientKey: "new",
      account: "default",
    });
    expect(admitted.json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect((await api(app, admin, "GET", "/api/admin/overview")).json().sessions).toHaveLength(0);
  });

  it("binds remote OAuth opening to the owning session and exit, and suspends CPA with its owner", async () => {
    hooks.cpaStop.mockClear();
    hooks.stopEgress.mockClear();
    const { app } = await fixture(async (paths) => {
      vi.stubEnv("CPA_BROKER_SOCKET", "/fixture-cpa.sock");
      vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/fixture-runtime.sock");
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-7", owner: "device-oauth", clientKey: "oauth", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-oauth");
    const instance = (await api(app, admin, "POST", "/api/cpa/instances", { scope: "user" })).json()
      .instance;
    expect(
      (await api(app, admin, "POST", `/api/cpa/instances/${instance.id}/start`)).statusCode,
    ).toBe(200);
    await bindExit(app, admin, "default");
    const source = await api(app, admin, "POST", "/api/proxy-sources", {
      name: "另一个出口",
      visibility: "private",
      content: "http://fixture-user:fixture-secret@second-exit.invalid:8080",
    });
    expect(source.statusCode).toBe(200);
    const nodes = (await api(app, admin, "GET", "/api/proxies")).json().proxies;
    const second = nodes.find(
      (node: { sourceId: string }) => node.sourceId === source.json().source.id,
    );
    expect(
      (
        await api(app, admin, "POST", `/api/cpa/instances/${instance.id}/oauth`, {
          provider: "claude",
          proxyId: second.id,
        })
      ).statusCode,
    ).toBe(200);
    const payload = { instanceId: instance.id, state: "fixture-state" };
    const path = "/api/client/session/client-7/cpa/oauth";
    expect(
      (await api(app, withDevice(admin, "device-another"), "POST", path, payload)).statusCode,
    ).toBe(403);
    const mismatch = await api(app, admin, "POST", path, payload);
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error).toBe("CPA_BROWSER_EXIT");
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
    const bob = await createBob(app, admin, "admin");
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    expect((await api(app, bobCookie, "POST", path, payload)).statusCode).toBe(403);
    const user = (await api(app, admin, "GET", "/api/me")).json().user;
    expect(
      (await api(app, bobCookie, "PATCH", `/api/users/${user.id}`, { enabled: false })).statusCode,
    ).toBe(200);
    expect(hooks.cpaStop).toHaveBeenCalledWith(expect.objectContaining({ id: instance.id }));
    expect(hooks.stopEgress).toHaveBeenCalledWith(expect.stringMatching(/^scope-/));
    expect(bob.id).not.toBe(user.id);
  });

  it("persists each session's actual city independently of its timezone and owner", async () => {
    vi.stubEnv("TZ", "Europe/Berlin");
    const kaohsiung = { timeZone: "Asia/Taipei", exitCity: "高雄", exitCountry: "台湾" };
    const taipei = { timeZone: "Asia/Taipei", exitCity: "台北", exitCountry: "台湾" };
    let secondId = "";
    const gateway = await fixture(async (paths) => {
      const profiles = await createProfileStore({ file: paths.accounts });
      const second = await profiles.create("台北出口");
      secondId = second.id;
      await profiles.setExitMetadata("default", kaohsiung);
      await profiles.setExitMetadata(second.id, taipei);
      const users = await createUserStore({ file: paths.users, bootstrapPassword: PASSWORD });
      const bob = await users.createUser({ username: "bob", password: BOB_PASSWORD });
      users.assignProfile(second.id, bob.id);
      users.close();
      await writeFile(
        paths.sessions,
        JSON.stringify([
          {
            sid: "client-1",
            owner: "device-clock-kaohsiung",
            clientKey: "kaohsiung",
            createdAt: 1,
          },
          {
            sid: "client-2",
            owner: `${bob.id}/device-clock-taipei`,
            clientKey: "taipei",
            profile: second.id,
            createdAt: 2,
          },
        ]),
      );
    });
    const check = async (app: FastifyInstance) => {
      const admin = withDevice(await login(app), "device-clock-kaohsiung");
      const bob = withDevice(await login(app, "bob", BOB_PASSWORD), "device-clock-taipei");
      expect((await api(app, admin, "GET", "/api/status?sid=client-1")).json()).toMatchObject(
        kaohsiung,
      );
      expect((await api(app, bob, "GET", "/api/status?sid=client-2")).json()).toMatchObject(taipei);
      expect((await api(app, admin, "GET", "/api/status?sid=client-2")).statusCode).toBe(403);
      expect((await api(app, bob, "GET", "/api/status?sid=client-1")).statusCode).toBe(403);
      expect((await api(app, admin, "GET", "/api/accounts")).json().accounts).toEqual([
        expect.objectContaining({ id: "default", ...kaohsiung }),
      ]);
      expect((await api(app, bob, "GET", "/api/accounts")).json().accounts).toEqual([
        expect.objectContaining({ id: secondId, ...taipei }),
      ]);
      const generic = (await api(app, admin, "GET", "/api/status")).json();
      for (const field of ["timeZone", "exitCity", "exitCountry"])
        expect(generic[field]).toBeUndefined();
    };
    await check(gateway.app);
    const saved = JSON.parse(await readFile(gateway.paths.accounts, "utf8"));
    expect(saved.find((record: { id: string }) => record.id === "default")).toMatchObject(
      kaohsiung,
    );
    expect(saved.find((record: { id: string }) => record.id === secondId)).toMatchObject(taipei);
    await gateway.stop();
    const restarted = await startClientGateway({ listen: false, signals: false });
    gateways.push(restarted);
    await check(restarted.app);
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("refuses browser configurations without an exit before allocating a session", async () => {
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(paths.sessions, "[]");
    });
    const admin = await login(app);
    const only = await api(app, admin, "POST", "/api/client/session", { clientKey: "only" });
    expect([only.statusCode, only.json().code]).toEqual([409, "EXIT_REQUIRED"]);
    const created = (await api(app, admin, "POST", "/api/accounts", { name: "未分配出口" })).json();
    for (const payload of [
      { clientKey: "first", account: "default" },
      { clientKey: "new-profile", account: created.id },
    ]) {
      const response = await api(app, admin, "POST", "/api/client/session", payload);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "EXIT_REQUIRED", ownedSessions: [] });
    }
    expect(JSON.parse(await readFile(paths.sessions, "utf8"))).toEqual([]);
    expect((await api(app, admin, "GET", "/api/status")).json().clientsAllocated).toBe(0);
    await expect(stat(join(paths.profile, "browsers", created.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("keeps resumed sessions unchanged when their browser or switch destination lacks an exit", async () => {
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-existing", clientKey: "existing-key", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-existing");
    const other = (
      await api(app, admin, "POST", "/api/accounts", { name: "另一未分配配置" })
    ).json();
    const before = await readFile(paths.sessions, "utf8");
    for (const payload of [
      { clientKey: "existing-key" },
      { clientKey: "existing-key", sid: "client-1" },
      { clientKey: "existing-key", sid: "client-1", account: other.id },
    ]) {
      const response = await api(app, admin, "POST", "/api/client/session", payload);
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("EXIT_REQUIRED");
    }
    const switching = await api(app, admin, "POST", "/api/client/session/client-1/account", {
      account: other.id,
    });
    expect(switching.statusCode).toBe(409);
    expect(switching.json().code).toBe("EXIT_REQUIRED");
    expect(await readFile(paths.sessions, "utf8")).toBe(before);
    expect((await api(app, admin, "GET", "/api/status")).json().clientsAllocated).toBe(1);
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("asks for another exit when a profile's node was taken away, and closes nothing for it", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    const { app } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-here", clientKey: "here-key", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-here");
    const other = (await api(app, admin, "POST", "/api/accounts", { name: "另一个" })).json();
    await bindExit(app, admin, "default");
    const [source] = (await api(app, admin, "GET", "/api/proxy-sources")).json().sources;
    const [node] = (await api(app, admin, "GET", "/api/proxies")).json().proxies;
    await api(app, admin, "PATCH", `/api/accounts/${other.id}/proxy`, { proxyId: node.id });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const removed = await api(app, admin, "DELETE", `/api/proxy-sources/${source.id}`);
    expect(removed.statusCode).toBe(204);
    hooks.closeSession.mockClear();
    const resumed = await api(app, admin, "POST", "/api/client/session", { clientKey: "here-key" });
    expect([resumed.statusCode, resumed.json().code]).toEqual([409, "EXIT_REQUIRED"]);
    const switched = await api(app, admin, "POST", "/api/client/session/client-1/account", {
      account: other.id,
    });
    expect([switched.statusCode, switched.json().code]).toEqual([409, "EXIT_REQUIRED"]);
    expect(hooks.closeSession).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("admits an explicitly bound browser to its broker and blocks it again after unassignment", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(paths.sessions, "[]");
    });
    const admin = await login(app);
    await bindExit(app, admin, "default");
    const admitted = await api(app, admin, "POST", "/api/client/session", {
      clientKey: "bound-browser",
    });
    expect(admitted.statusCode).toBe(503);
    expect(admitted.json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect(hooks.brokerLaunch).toHaveBeenCalledTimes(1);
    expect(hooks.brokerLaunch.mock.calls[0]?.[0]).toBe("default");
    expect(JSON.parse(await readFile(paths.sessions, "utf8"))).toEqual([]);
    expect(
      (await api(app, admin, "PATCH", "/api/accounts/default/proxy", { proxyId: null })).statusCode,
    ).toBe(200);
    const refused = await api(app, admin, "POST", "/api/client/session", {
      clientKey: "unassigned-again",
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("EXIT_REQUIRED");
    expect((await api(app, admin, "GET", "/api/accounts")).json().accounts[0]).toMatchObject({
      proxyId: null,
      proxyName: null,
    });
    expect(hooks.brokerLaunch).toHaveBeenCalledTimes(1);
    expect(hooks.launch).not.toHaveBeenCalled();
  });
  it("admits sessions beyond sixteen by available memory and preserves existing sessions on refusal", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify(
          Array.from({ length: 17 }, (_, i) => ({
            sid: `client-${i + 1}`,
            owner: "device-legacy",
            clientKey: `existing-${i}`,
            createdAt: i + 1,
          })),
        ),
      );
    });
    const admin = withDevice(await login(app), "device-legacy");
    await bindExit(app, admin, "default");
    const previous = await readFile(paths.sessions, "utf8");
    for (const [browserMiB, hostUsedMiB, code] of [
      [3400, 128, "CLIENT_RESOURCES"],
      [3000, 128, "PROFILE_RESOURCES"],
      [64, 3900, "CLIENT_RESOURCES"],
    ] as const) {
      hooks.browserMemoryBytes = browserMiB * 1048576;
      hooks.memoryUsedBytes = hostUsedMiB * 1048576;
      for (const clientKey of ["new-tab", "existing-0"]) {
        const response = await api(app, admin, "POST", "/api/client/session", { clientKey });
        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe(code);
      }
      expect(hooks.brokerLaunch).not.toHaveBeenCalled();
      expect(await readFile(paths.sessions, "utf8")).toBe(previous);
    }
    hooks.browserMemoryBytes = 64 * 1048576;
    hooks.memoryUsedBytes = 128 * 1048576;
    const admitted = await api(app, admin, "POST", "/api/client/session", { clientKey: "new-tab" });
    expect(admitted.json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect(hooks.brokerLaunch).toHaveBeenCalledTimes(1);
    expect(await readFile(paths.sessions, "utf8")).toBe(previous);
  });

  it("makes room for a refused start: first a browser nobody uses closes", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    for (const line of ["log", "warn"] as const)
      vi.spyOn(console, line).mockImplementation(() => undefined);
    const chromes = new Map<string, ReturnType<typeof fakeChrome>>();
    hooks.brokerLaunch.mockImplementation(async (id) => {
      const chrome = fakeChrome();
      chrome.state.extensions = false;
      chromes.set(String(id), chrome);
      return { browser: chrome.browser, proxyUrl: "http://exit.invalid", timeZone: "Asia/Tokyo" };
    });
    const { app } = await fixture();
    const admin = await login(app);
    await bindExit(app, admin, "default");
    const [node] = (await api(app, admin, "GET", "/api/proxies")).json().proxies;
    const profile = async (name: string) =>
      (await api(app, admin, "POST", "/api/accounts", { name, proxyId: node.id })).json().id;
    const [other, wanted] = [await profile("另一个"), await profile("要打开的")];
    const open = (account: string) =>
      api(app, admin, "POST", "/api/client/session", { clientKey: account, account });
    const end = (response: Awaited<ReturnType<typeof open>>) =>
      api(app, admin, "DELETE", `/api/client/session/${response.json().sid}`);
    // One in use, one left behind by a session that ended, and that of the profile asked for.
    expect((await open("default")).statusCode).toBe(200);
    for (const account of [other, wanted]) {
      const opened = await open(account);
      expect(opened.statusCode).toBe(200);
      expect((await end(opened)).statusCode).toBe(204);
    }
    const closed = () =>
      ["default", other, wanted].map((id) => chromes.get(id)!.close.mock.calls.length);
    expect(closed()).toEqual([0, 0, 0]);
    hooks.browserMemoryBytes = 3400 * 1048576;
    expect((await open(wanted)).json().code).toBe("CLIENT_RESOURCES");
    // Its own browser stays: closing it would have the next try need more, not less.
    await vi.waitFor(() => expect(closed()).toEqual([0, 1, 0]), { timeout: 1000 });
    hooks.browserMemoryBytes = 64 * 1048576;
    expect((await open(wanted)).statusCode).toBe(200);
    expect(hooks.brokerLaunch).toHaveBeenCalledTimes(3);
  });

  it("gives up a start that a changed exit or a sign-out made pointless, and waits for none", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { app } = await fixture();
    const admin = withDevice(await login(app), "device-here");
    await api(app, admin, "POST", "/api/proxy-sources", {
      name: "出口",
      visibility: "private",
      content: "http://dead.invalid:8080\nhttp://good.invalid:8080",
    });
    const [dead, good] = (await api(app, admin, "GET", "/api/proxies")).json().proxies;
    const exit = (proxyId: string) =>
      api(app, admin, "PATCH", "/api/accounts/default/proxy", { proxyId });
    await exit(dead.id);
    // The exit never answers; only the runtime's DELETE ends such a start.
    hooks.brokerLaunch.mockImplementation(async (_id, node) => {
      if ((node as { server: string }).server === "dead.invalid")
        return new Promise((_, reject) =>
          hooks.brokerStop.mockImplementationOnce(async () => reject(new Error("cancelled"))),
        );
      const { browser, state } = fakeChrome();
      state.extensions = false;
      return { browser, proxyUrl: "http://exit.invalid", timeZone: "Asia/Tokyo" };
    });
    const open = (cookie: string) =>
      api(app, cookie, "POST", "/api/client/session", { clientKey: "tab" }).then((reply) => reply);
    const waiting = open(admin);
    await vi.waitFor(() => expect(hooks.brokerLaunch).toHaveBeenCalledTimes(1));
    expect((await exit(good.id)).statusCode).toBe(200);
    // Whoever waited gets the browser on the new exit.
    expect((await waiting).statusCode).toBe(200);
    expect(hooks.brokerLaunch).toHaveBeenCalledTimes(2);

    await exit(dead.id);
    const elsewhere = withDevice(await login(app), "device-elsewhere");
    const ended = open(elsewhere);
    await vi.waitFor(() => expect(hooks.brokerLaunch).toHaveBeenCalledTimes(3));
    const [session] = (await api(app, admin, "GET", "/api/admin/overview"))
      .json()
      .sessions.filter((item: { currentDevice: boolean }) => !item.currentDevice);
    const end = await api(app, admin, "DELETE", `/api/admin/sessions/${session.sid}`);
    expect(end.statusCode).toBe(204);
    expect((await ended).json().code).toBe("CLIENT_CLOSING");
  });

  it("offers configured platforms and creates each requested identity without exposing its seed", async () => {
    const local = await fixture();
    const localAdmin = await login(local.app);
    expect((await api(local.app, localAdmin, "GET", "/api/accounts")).json()).toMatchObject({
      platforms: ["windows"],
      defaultPlatform: "windows",
      accounts: [expect.objectContaining({ platform: "windows", browserEngine: "chromium" })],
    });
    expect(
      (
        await api(local.app, localAdmin, "POST", "/api/accounts", {
          name: "unsupported",
          platform: "macos",
        })
      ).statusCode,
    ).toBe(400);
    await local.stop();

    vi.stubEnv("MIRROR_BROWSER_ENGINE", "aliasmode");
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/fixture-runtime.sock");
    const { app, paths } = await fixture();
    const admin = await login(app);
    expect((await api(app, admin, "GET", "/api/accounts")).json()).toMatchObject({
      platforms: ["macos", "windows"],
      defaultPlatform: "macos",
      accounts: [expect.objectContaining({ platform: "windows", browserEngine: "chromium" })],
    });
    const made = [];
    for (const platform of [undefined, "windows", "macos"] as const) {
      const response = await api(app, admin, "POST", "/api/accounts", {
        name: platform ?? "default",
        ...(platform ? { platform } : {}),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        platform: platform ?? "macos",
        browserEngine: "aliasmode",
      });
      expect(response.json()).not.toHaveProperty("identity");
      made.push(response.json());
    }
    const saved = JSON.parse(await readFile(paths.accounts, "utf8"));
    for (const record of made)
      expect(
        saved.find((item: { id: string }) => item.id === record.id).identity.fingerprint.platform,
      ).toBe(record.platform);
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("changes only an owned profile platform, retains its seed and sessions, and ignores unchanged choices", async () => {
    vi.stubEnv("MIRROR_BROWSER_ENGINE", "aliasmode");
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/fixture-runtime.sock");
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-platform", clientKey: "platform-tab", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-platform");
    await createBob(app, admin);
    const bob = await login(app, "bob", BOB_PASSWORD);
    const originalSessions = await readFile(paths.sessions, "utf8");
    const before = await readFile(paths.accounts, "utf8");
    expect(
      (await api(app, bob, "PATCH", "/api/accounts/default/platform", { platform: "windows" }))
        .statusCode,
    ).toBe(403);
    for (const platform of [null, 1, "android", "Windows"])
      expect(
        (await api(app, admin, "PATCH", "/api/accounts/default/platform", { platform })).statusCode,
      ).toBe(400);
    expect(
      (await api(app, admin, "PATCH", "/api/accounts/default/platform", { platform: "linux" }))
        .statusCode,
    ).toBe(400);
    expect(hooks.closeSession).not.toHaveBeenCalled();
    expect(await readFile(paths.accounts, "utf8")).toBe(before);
    let seed;
    for (const platform of ["macos", "windows"] as const) {
      const response = await api(app, admin, "PATCH", "/api/accounts/default/platform", {
        platform,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ platform });
      const identity = JSON.parse(await readFile(paths.accounts, "utf8")).find(
        (record: { id: string }) => record.id === "default",
      ).identity;
      seed ??= identity.fingerprint.seed;
      expect(identity.fingerprint).toEqual({ engine: "aliasmode", platform, seed });
      expect(await readFile(paths.sessions, "utf8")).toBe(originalSessions);
    }
    expect(hooks.closeSession.mock.calls).toEqual([
      ["client-1", SESSION_ASLEEP_CODE, expect.any(String)],
      ["client-1", SESSION_ASLEEP_CODE, expect.any(String)],
    ]);
    expect(hooks.closeSession).toHaveBeenCalledTimes(2);
    expect((await api(app, admin, "GET", "/api/accounts")).json().accounts[0]).toMatchObject({
      platform: "windows",
      browserEngine: "aliasmode",
    });
    expect(hooks.launch).not.toHaveBeenCalled();
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
  });

  it("switches the Claude extension of an owned profile, whose browser starts again with it", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-claude", clientKey: "claude-tab", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-claude");
    await createBob(app, admin);
    const bob = await login(app, "bob", BOB_PASSWORD);
    const url = "/api/accounts/default/claude-extension";
    expect((await api(app, bob, "PATCH", url, { enabled: true })).statusCode).toBe(403);
    expect((await api(app, admin, "PATCH", url, { enabled: "yes" })).statusCode).toBe(400);
    for (const [enabled, restarts] of [
      [false, false],
      [true, true],
      [true, false],
      [false, true],
    ] as const) {
      hooks.closeSession.mockClear();
      const response = await api(app, admin, "PATCH", url, { enabled });
      expect([response.statusCode, response.json()]).toEqual([200, { enabled }]);
      expect(hooks.closeSession).toHaveBeenCalledTimes(restarts ? 1 : 0);
      expect((await api(app, admin, "GET", "/api/accounts")).json()).toMatchObject({
        claudeExtensionAvailable: true,
        accounts: [{ claudeExtension: enabled }],
      });
      const [saved] = JSON.parse(await readFile(paths.accounts, "utf8"));
      expect(saved.claudeExtension).toBe(enabled || undefined);
    }
    await bindExit(app, admin, "default");
    for (const claudeExtension of [true, false]) {
      await api(app, admin, "PATCH", url, { enabled: claudeExtension });
      await api(app, admin, "POST", "/api/client/session", {
        clientKey: `claude-${claudeExtension}`,
        account: "default",
      });
      expect(hooks.brokerLaunch.mock.calls.at(-1)?.[2]).toMatchObject({ claudeExtension });
    }
  });

  it("offers no Claude extension where no runtime could install it", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", undefined);
    const { app } = await fixture();
    const admin = await login(app);
    expect((await api(app, admin, "GET", "/api/accounts")).json()).toMatchObject({
      claudeExtensionAvailable: false,
    });
    const url = "/api/accounts/default/claude-extension";
    expect((await api(app, admin, "PATCH", url, { enabled: true })).statusCode).toBe(503);
    expect((await api(app, admin, "PATCH", url, { enabled: false })).statusCode).toBe(200);
  });

  it("launches a newly created fingerprint profile through the broker with its saved seed", async () => {
    vi.stubEnv("MIRROR_BROWSER_ENGINE", "aliasmode");
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    const { app, paths } = await fixture();
    const admin = await login(app);
    const profile = (await api(app, admin, "POST", "/api/accounts", { name: "新设备" })).json();
    await bindExit(app, admin, profile.id);
    await api(app, admin, "POST", "/api/client/session", {
      clientKey: "fingerprint-browser",
      account: profile.id,
    });
    const records = JSON.parse(await readFile(paths.accounts, "utf8"));
    const identity = records.find((record: { id: string }) => record.id === profile.id).identity;
    expect(hooks.brokerLaunch).toHaveBeenCalledWith(
      profile.id,
      expect.anything(),
      expect.objectContaining({
        engine: "aliasmode",
        executablePath: "/usr/local/lib/aliasmode/chrome",
        args: expect.arrayContaining([
          `--fingerprint=${identity.fingerprint.seed}`,
          "--fingerprint-platform=macos",
          `--fingerprint-screen-width=${identity.screen.width}`,
        ]),
      }),
      // A new profile on a node nobody has checked: no zone to start on before the lookup.
      undefined,
    );
    expect(hooks.brokerLaunch.mock.calls[0]?.[2]).not.toHaveProperty("env.FONTCONFIG_FILE");
    expect(
      records.find((record: { id: string }) => record.id === "default").identity,
    ).not.toHaveProperty("fingerprint");
  });

  it("binds only visible nodes to an owned profile, redacts secrets and preserves the exit on restart", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/unused-for-management.sock");
    const gateway = await fixture();
    const admin = await login(gateway.app);
    await createBob(gateway.app, admin);
    const bob = await login(gateway.app, "bob", BOB_PASSWORD);
    const source = async (cookie: string, name: string, visibility: string) =>
      api(gateway.app, cookie, "POST", "/api/proxy-sources", {
        name,
        visibility,
        content: `http://fixture-user:fixture-secret@${name}.invalid:8080`,
      });
    expect((await source(bob, "forbidden", "shared")).statusCode).toBe(403);
    expect((await source(admin, "admin-private", "private")).statusCode).toBe(200);
    expect((await source(admin, "shared", "shared")).statusCode).toBe(200);
    expect((await source(bob, "bob-private", "private")).statusCode).toBe(200);
    const all = await api(gateway.app, admin, "GET", "/api/proxies");
    expect(all.body).not.toContain("fixture-secret");
    const nodes = all.json().proxies as { id: string; name: string }[];
    const adminNode = nodes.find((node) => node.name === "admin-private.invalid")!;
    const privateNode = nodes.find((node) => node.name === "bob-private.invalid")!;
    const visible = (await api(gateway.app, bob, "GET", "/api/proxies")).json().proxies;
    expect(visible.map((node: { id: string }) => node.id)).not.toContain(adminNode.id);
    const profiles = (await api(gateway.app, bob, "GET", "/api/accounts")).json();
    const profileId = profiles.accounts[0].id;
    expect(
      (
        await api(gateway.app, bob, "POST", "/api/accounts", {
          name: "不可用的出口",
          proxyId: adminNode.id,
        })
      ).statusCode,
    ).toBe(404);
    expect((await api(gateway.app, bob, "GET", "/api/accounts")).json().accounts).toHaveLength(
      profiles.accounts.length,
    );
    const createdWithExit = await api(gateway.app, bob, "POST", "/api/accounts", {
      name: "新建时绑定",
      proxyId: privateNode.id,
    });
    expect(createdWithExit.statusCode).toBe(200);
    expect(createdWithExit.json()).toMatchObject({ name: "新建时绑定", proxyId: privateNode.id });
    expect((await api(gateway.app, bob, "GET", "/api/accounts")).json().accounts).toContainEqual(
      expect.objectContaining({ id: createdWithExit.json().id, proxyId: privateNode.id }),
    );
    expect(
      (await api(gateway.app, bob, "POST", `/api/proxies/${adminNode.id}/check`)).statusCode,
    ).toBe(404);
    const shared = nodes.find((node) => node.name === "shared.invalid")!;
    expect(
      (await api(gateway.app, bob, "POST", `/api/proxies/${shared.id}/check`)).json().health,
    ).toMatchObject({ status: "healthy", exitIp: "203.0.113.20" });
    expect(
      (await api(gateway.app, bob, "POST", "/api/accounts/default/exit/check")).statusCode,
    ).toBe(403);
    expect(
      (await api(gateway.app, bob, "POST", `/api/accounts/${profileId}/exit/check`)).statusCode,
    ).toBe(409);
    expect(
      (
        await api(gateway.app, bob, "PATCH", "/api/accounts/default/proxy", {
          proxyId: privateNode.id,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await api(gateway.app, bob, "PATCH", `/api/accounts/${profileId}/proxy`, {
          proxyId: adminNode.id,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await api(gateway.app, bob, "PATCH", `/api/accounts/${profileId}/proxy`, {
          proxyId: privateNode.id,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await api(gateway.app, bob, "POST", `/api/accounts/${profileId}/exit/check`)).json(),
    ).toMatchObject({ scope: "node", health: { status: "healthy", exitIp: "203.0.113.20" } });
    hooks.checkEgress.mockRejectedValueOnce(
      new Error("http://fixture-user:fixture-secret@private.invalid"),
    );
    const failedCheck = await api(gateway.app, bob, "POST", `/api/proxies/${privateNode.id}/check`);
    expect(failedCheck.json().health.status).toBe("error");
    expect(failedCheck.body).not.toContain("fixture-secret");
    expect(hooks.stopEgress).toHaveBeenCalledWith(expect.stringMatching(/^probe-/));
    let finishProbe!: (value: Awaited<ReturnType<typeof hooks.checkEgress>>) => void;
    hooks.checkEgress.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishProbe = resolve;
        }),
    );
    const checking = api(gateway.app, bob, "POST", `/api/accounts/${profileId}/exit/check`).then(
      (result) => result,
    );
    await vi.waitFor(() => expect(finishProbe).toBeTypeOf("function"));
    try {
      const unbind = api(gateway.app, bob, "PATCH", `/api/accounts/${profileId}/proxy`, {
        proxyId: null,
      }).then((result) => result.statusCode);
      expect(
        await Promise.race([
          unbind,
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 1000)),
        ]),
      ).toBe(200);
    } finally {
      finishProbe({
        status: "healthy",
        timeZone: "Asia/Tokyo",
        exitIp: "203.0.113.20",
        checkedAt: 1000,
      });
    }
    expect((await checking).statusCode).toBe(409);
    expect(
      (
        await api(gateway.app, bob, "PATCH", `/api/accounts/${profileId}/proxy`, {
          proxyId: privateNode.id,
        })
      ).statusCode,
    ).toBe(200);
    await gateway.stop();
    const restarted = await startClientGateway({ listen: false, signals: false });
    gateways.push(restarted);
    const fresh = await login(restarted.app, "bob", BOB_PASSWORD);
    expect(
      (await api(restarted.app, fresh, "GET", "/api/accounts")).json().accounts[0],
    ).toMatchObject({ proxyId: privateNode.id, proxyName: privateNode.name });
    expect(
      (
        await api(restarted.app, fresh, "PATCH", `/api/accounts/${profileId}/proxy`, {
          proxyId: null,
        })
      ).statusCode,
    ).toBe(200);
    expect(hooks.launch).not.toHaveBeenCalled();
  });
  it("renames only the user's own configurations, for good", async () => {
    const gateway = await fixture();
    const { app } = gateway;
    const admin = await login(app);
    await createBob(app, admin);
    const bob = await login(app, "bob", BOB_PASSWORD);
    const { id } = (await api(app, admin, "POST", "/api/accounts", { name: "管理工作" })).json();
    const renamed = await api(app, admin, "PATCH", `/api/accounts/${id}`, {
      name: "  工作  浏览器  ",
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().name).toBe("工作 浏览器");
    expect(
      (await api(app, bob, "PATCH", `/api/accounts/${id}`, { name: "foreign" })).statusCode,
    ).toBe(403);

    await gateway.stop();
    const restarted = await startClientGateway({ listen: false, signals: false });
    gateways.push(restarted);
    const list = (await api(restarted.app, await login(restarted.app), "GET", "/api/accounts"))
      .json()
      .accounts.map((account: { name: string }) => account.name);
    expect(list).toEqual(["浏览器 1", "工作 浏览器"]);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("asks which configuration a page whose session is gone should open, unless there is only one", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/broker-test-boundary.sock");
    vi.stubEnv("CHROME_HEADFUL", undefined);
    let used = "";
    const { app, paths } = await fixture(async (paths) => {
      used = (await (await createProfileStore({ file: paths.accounts })).create("工作")).id;
      await writeFile(
        paths.sessions,
        JSON.stringify([
          {
            sid: "client-1",
            owner: "device-here",
            clientKey: "here-key",
            profile: used,
            createdAt: 1,
            sleepingSince: 1,
          },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-here");
    await bindExit(app, admin, "default");
    await bindExit(app, admin, used);
    const open = (account?: string) =>
      api(app, admin, "POST", "/api/client/session", {
        clientKey: "here-key",
        sid: "client-1",
        account,
      });
    for (let turn = 0; turn < 2; turn++) {
      const asked = await open();
      expect([asked.statusCode, asked.json().code]).toEqual([409, "PROFILE_REQUIRED"]);
      expect(JSON.parse(await readFile(paths.sessions, "utf8"))).toEqual([]);
    }
    expect(hooks.brokerLaunch).not.toHaveBeenCalled();
    expect((await open(used)).json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect(hooks.brokerLaunch.mock.calls[0]?.[0]).toBe(used);

    expect((await api(app, admin, "DELETE", "/api/accounts/default")).statusCode).toBe(204);
    expect((await open()).json().code).toBe("BROWSER_TEST_BOUNDARY");
    expect(hooks.brokerLaunch.mock.calls[1]?.[0]).toBe(used);
    const last = await api(app, admin, "DELETE", `/api/accounts/${used}`);
    expect([last.statusCode, last.json().code]).toEqual([409, "PROFILE_LAST"]);
  });

  it("deletes the legacy Chrome state without deleting service metadata or recreating its account", async () => {
    const gateway = await fixture(async (paths) => {
      await mkdir(join(paths.profile, "Default"));
      await writeFile(join(paths.profile, "Default", "Cookies"), "private-browser-state");
      await writeFile(join(paths.profile, "Local State"), "private-browser-key");
      await writeFile(paths.sessions, "[]");
    });
    const { app, paths } = gateway;
    const admin = await login(app);
    const selected = (
      await api(app, admin, "POST", "/api/accounts", { name: "保留的配置" })
    ).json();
    expect((await api(app, admin, "DELETE", "/api/accounts/default")).statusCode).toBe(204);
    await expect(stat(join(paths.profile, "browser-default"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(paths.profile, "Default"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(paths.profile, "Local State"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await stat(paths.users)).isFile()).toBe(true);
    expect(JSON.parse(await readFile(paths.sessions, "utf8"))).toEqual([]);
    expect(
      JSON.parse(await readFile(paths.accounts, "utf8")).map(
        (account: { id: string }) => account.id,
      ),
    ).toEqual([selected.id]);
    expect((await api(app, admin, "GET", "/api/me")).statusCode).toBe(200);

    await gateway.stop();
    const restarted = await startClientGateway({ listen: false, signals: false });
    gateways.push(restarted);
    const freshAdmin = await login(restarted.app);
    const list = (await api(restarted.app, freshAdmin, "GET", "/api/accounts")).json();
    expect(list.accounts.map((account: { id: string }) => account.id)).toEqual([selected.id]);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("blocks deleting a configuration used on another device, then ends this device's session", async () => {
    vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/unused-for-management.sock");
    let removedId = "";
    const { app, paths } = await fixture(async (paths) => {
      const profiles = await createProfileStore({ file: paths.accounts });
      removedId = (await profiles.create("准备删除")).id;
      const removedDir = join(paths.profile, "browsers", removedId);
      await mkdir(removedDir, { recursive: true });
      await writeFile(join(removedDir, "browser-state"), "must-be-removed");
      await writeFile(
        paths.sessions,
        JSON.stringify([
          {
            sid: "client-1",
            owner: "device-here",
            clientKey: "here-key",
            profile: removedId,
            createdAt: 1,
          },
          {
            sid: "client-2",
            owner: "device-away",
            clientKey: "away-key",
            profile: removedId,
            createdAt: 2,
          },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-here");
    const away = withDevice(await login(app), "device-away");
    const sleeping = (await api(app, admin, "GET", "/api/accounts")).json().accounts;
    expect(sleeping.find((account: { id: string }) => account.id === removedId)).toMatchObject({
      sessions: 2,
      onlineSessions: 0,
    });
    const refused = await api(app, admin, "DELETE", `/api/accounts/${removedId}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("PROFILE_IN_USE");
    expect((await api(app, admin, "GET", "/api/accounts?sid=client-1")).json().current).toBe(
      removedId,
    );
    expect((await stat(join(paths.profile, "browsers", removedId))).isDirectory()).toBe(true);

    expect((await api(app, away, "DELETE", "/api/client/session/client-1")).statusCode).toBe(403);
    // Asked again, as when the answer was lost: it has ended, which is what was wanted.
    for (const path of ["client/session", "client/session", "me/sessions"])
      expect((await api(app, away, "DELETE", `/api/${path}/client-2`)).statusCode).toBe(204);
    expect((await api(app, admin, "DELETE", `/api/accounts/${removedId}`)).statusCode).toBe(204);
    expect(JSON.parse(await readFile(paths.sessions, "utf8"))).toEqual([]);
    const list = (await api(app, admin, "GET", "/api/accounts?sid=client-1")).json();
    expect(list.current).toBeNull();
    expect(list.accounts.some((account: { id: string }) => account.id === removedId)).toBe(false);
    await expect(stat(join(paths.profile, "browsers", removedId))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("exposes the signed Resend webhook without granting access to the inbox", async () => {
    const signingKey = Buffer.from("fixture-only-webhook-key");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${signingKey.toString("base64")}`);
    vi.stubEnv("RESEND_RECEIVING_DOMAIN", "mail.example.com");
    const { app } = await fixture();
    const url = "/api/webhooks/resend";
    const payload = JSON.stringify({ type: "email.sent" });
    const id = "msg_fixture";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", signingKey)
      .update(`${id}.${timestamp}.${payload}`)
      .digest("base64");
    const headers = {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": `v1,${signature}`,
    };
    expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "POST", url, headers, payload: payload + " " })).statusCode,
    ).toBe(401);
    expect((await app.inject({ url: "/api/me/mailboxes" })).statusCode).toBe(401);
    const admin = await login(app);
    expect((await api(app, admin, "GET", "/api/me/mailboxes")).json()).toEqual({
      enabled: true,
      domain: "mail.example.com",
      domains: ["mail.example.com"],
      addresses: [],
    });
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("allocates a named mailbox only to its owner and restricts exact address assignment to admins", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${Buffer.from("fixture-key").toString("base64")}`);
    vi.stubEnv("RESEND_RECEIVING_DOMAIN", "mail.example.com, Inbox.Example.Net");
    const { app } = await fixture();
    const admin = await login(app);
    const bob = await createBob(app, admin);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const personal = "/api/me/mailboxes";
    const managed = `/api/users/${bob.id}/mailboxes`;
    const existing = { address: "Existing@INBOX.EXAMPLE.NET", label: "原有邮箱" };
    expect((await api(app, bobCookie, "POST", managed, existing)).statusCode).toBe(403);
    const refused = await api(app, bobCookie, "GET", managed);
    expect(refused.statusCode).toBe(403);
    // Administration errors share one shape; mailbox errors keep the mailbox routes' own.
    expect(refused.json()).toEqual({
      error: "需要管理员权限",
      code: "ADMIN_REQUIRED",
      ownedSessions: [],
    });
    expect(
      (await api(app, bobCookie, "POST", personal, { localPart: existing.address })).statusCode,
    ).toBe(400);
    const created = await api(app, bobCookie, "POST", personal, { localPart: "Project-1" });
    expect(created.statusCode).toBe(201);
    const custom = created.json().address;
    expect(custom.address).toBe("project-1@mail.example.com");
    const secondary = await api(app, bobCookie, "POST", personal, {
      localPart: "Project-1",
      domain: "inbox.example.net",
    });
    expect(secondary.statusCode).toBe(201);
    const secondaryAddress = secondary.json().address;
    expect(secondaryAddress.address).toBe("project-1@inbox.example.net");
    expect(
      (await api(app, bobCookie, "POST", personal, { domain: "other.example.com" })).statusCode,
    ).toBe(400);
    expect((await api(app, admin, "POST", personal, { localPart: "project-1" })).statusCode).toBe(
      409,
    );
    const foreign = await api(app, admin, "POST", managed, { address: "other@example.com" });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json()).toMatchObject({ statusCode: 400, message: expect.any(String) });
    const assigned = await api(app, admin, "POST", managed, existing);
    expect(assigned.statusCode).toBe(201);
    const mailbox = assigned.json().address;
    expect(mailbox).toMatchObject({ address: "existing@inbox.example.net", label: existing.label });
    expect((await api(app, admin, "POST", managed, existing)).statusCode).toBe(409);
    expect((await api(app, bobCookie, "GET", personal)).json().addresses).toEqual(
      expect.arrayContaining([custom, secondaryAddress, mailbox]),
    );
    expect((await api(app, admin, "GET", managed)).json().addresses).toEqual(
      expect.arrayContaining([custom, secondaryAddress, mailbox]),
    );
    const messages = `${personal}/${mailbox.id}/messages`;
    expect((await api(app, admin, "GET", messages)).statusCode).toBe(404);
    expect((await api(app, bobCookie, "GET", messages)).json()).toEqual({ messages: [] });
  });

  it("starts without Chrome and separates each user's browser configurations and administration", async () => {
    const { app } = await fixture();
    const anonymous = await app.inject({ url: "/api/accounts" });
    expect(anonymous.statusCode).toBe(401);
    const admin = await login(app);
    expect((await api(app, admin, "GET", "/api/me/mailboxes")).json()).toEqual({
      enabled: false,
      domains: [],
      addresses: [],
    });
    const me = (await api(app, admin, "GET", "/api/me")).json().user;
    expect(me).toMatchObject({ username: "admin", role: "admin" });
    const bob = await createBob(app, admin);
    expect(Object.keys(bob).sort()).toEqual([
      "createdAt",
      "enabled",
      "id",
      "keepOffline",
      "maxSessions",
      "role",
      "username",
    ]);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const adminAccounts = (await api(app, admin, "GET", "/api/accounts")).json().accounts;
    const bobAccounts = (await api(app, bobCookie, "GET", "/api/accounts")).json().accounts;
    expect(adminAccounts).toEqual([
      expect.objectContaining({ id: "default", running: false, sessions: 0, onlineSessions: 0 }),
    ]);
    expect(bobAccounts).toHaveLength(1);
    expect(bobAccounts[0].id).not.toBe("default");
    expect(bobAccounts[0].running).toBe(false);
    expect((await api(app, bobCookie, "GET", "/api/users")).statusCode).toBe(403);
    expect(
      (
        await api(app, bobCookie, "POST", "/api/users", {
          username: "intruder",
          password: PASSWORD,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await api(app, bobCookie, "PATCH", `/api/users/${me.id}`, { role: "user" })).statusCode,
    ).toBe(403);
    expect((await api(app, bobCookie, "DELETE", `/api/users/${me.id}`)).statusCode).toBe(403);
    expect(
      (await api(app, bobCookie, "PATCH", "/api/accounts/default", { name: "foreign" })).statusCode,
    ).toBe(403);
    expect((await api(app, admin, "DELETE", `/api/accounts/${bobAccounts[0].id}`)).statusCode).toBe(
      403,
    );
    expect(
      (await api(app, bobCookie, "DELETE", `/api/accounts/${bobAccounts[0].id}`)).json(),
    ).toMatchObject({ code: "PROFILE_LAST" });
    const renamed = await api(app, bobCookie, "PATCH", `/api/accounts/${bobAccounts[0].id}`, {
      name: "Bob's own Chrome",
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().name).toBe("Bob's own Chrome");
    expect((await api(app, admin, "GET", "/api/accounts")).json().accounts).toEqual(adminAccounts);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it.each(["self-service", "admin reset"])(
    "keeps remote-cc connections and node access across a password change (%s)",
    async (method) => {
      vi.stubEnv("MIRROR_RUNTIME_SOCKET", "/fixture-runtime.sock");
      const { app } = await fixture();
      const admin = await login(app);
      await bindExit(app, admin, "default");
      const base = "/api/remote-cc";
      const connect = async (kind: "client" | "host") => {
        const { userCode, deviceCode } = (
          await api(app, "", "POST", `${base}/v1/devices`, { kind, name: kind })
        ).json();
        const approval = await api(app, admin, "POST", `${base}/devices/${userCode}/approve`);
        expect(approval.statusCode).toBe(200);
        const result = await api(app, "", "POST", `${base}/v1/devices/token`, { deviceCode });
        return { authorization: `Bearer ${result.json().token}` };
      };
      const client = await connect("client");
      const host = await connect("host");
      const grant = () =>
        app.inject({
          method: "POST",
          url: `${base}/v1/profiles/default/grant`,
          headers: client,
        });
      const first = (await grant()).json();
      const redeem = (grant: string) =>
        app.inject({
          method: "POST",
          url: `${base}/v1/egress/redeem`,
          headers: host,
          payload: { grant },
        });
      expect((await redeem(first.grant)).statusCode).toBe(200);
      const refresh = () =>
        app.inject({
          method: "GET",
          url: `${base}/v1/egress/nodes/${first.node.id}`,
          headers: host,
        });

      const password = "new-workbench-password";
      if (method === "self-service") {
        const change = await api(app, admin, "POST", "/api/me/password", {
          currentPassword: PASSWORD,
          password,
        });
        expect(change.statusCode).toBe(204);
      } else {
        const { user } = (await api(app, admin, "GET", "/api/me")).json();
        await createBob(app, admin, "admin");
        const other = await login(app, "bob", BOB_PASSWORD);
        const reset = await api(app, other, "PATCH", `/api/users/${user.id}`, { password });
        expect(reset.statusCode).toBe(200);
      }
      expect((await api(app, admin, "GET", "/api/me")).statusCode).toBe(401);
      expect((await refresh()).statusCode).toBe(200);
      const next = await grant();
      expect(next.statusCode).toBe(200);
      expect((await redeem(next.json().grant)).statusCode).toBe(200);

      const cookie = await login(app, "admin", password);
      const { tokens } = (await api(app, cookie, "GET", `${base}/tokens`)).json();
      const disconnect = async (kind: string) => {
        const { id } = tokens.find((token: { kind: string }) => token.kind === kind);
        expect((await api(app, cookie, "DELETE", `${base}/tokens/${id}`)).statusCode).toBe(204);
      };
      await disconnect("client");
      expect((await grant()).statusCode).toBe(401);
      expect((await refresh()).statusCode).toBe(200);
      await disconnect("host");
      expect((await refresh()).statusCode).toBe(401);
    },
  );

  it("knows a device somebody signed in on, and lets it in while strangers guess", async () => {
    const { app } = await fixture();
    const cookie = await login(app);
    const device = cookie.split("; ").find((part) => part.startsWith(`${SESSION_COOKIE}=`))!;
    const attempt = (password: string, remoteAddress: string, headers = {}) =>
      app.inject({
        method: "POST",
        url: "/gate",
        remoteAddress,
        headers: {
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        payload: new URLSearchParams({ username: "admin", password }).toString(),
      });
    for (let index = 0; index < 100; index++)
      expect((await attempt("wrong", `203.0.113.${index}`)).statusCode).toBe(401);
    expect((await attempt(PASSWORD, "198.51.100.1")).statusCode).toBe(429);
    const forged = { cookie: device.replace("=", "=x") };
    expect((await attempt(PASSWORD, "198.51.100.1", forged)).statusCode).toBe(429);
    expect((await attempt(PASSWORD, "198.51.100.1", { cookie: device })).statusCode).toBe(303);
  });

  it("asks for a new approval of an exit host whose user was no administrator for a while", async () => {
    const { app } = await fixture();
    const admin = await login(app);
    const bob = await createBob(app, admin, "admin");
    const base = "/api/remote-cc";
    const { userCode, deviceCode } = (
      await api(app, "", "POST", `${base}/v1/devices`, { kind: "host", name: "exit" })
    ).json();
    const cookie = await login(app, "bob", BOB_PASSWORD);
    await api(app, cookie, "POST", `${base}/devices/${userCode}/approve`);
    const { token } = (
      await api(app, "", "POST", `${base}/v1/devices/token`, { deviceCode })
    ).json();
    // A node it was never given: there is none, for a host that is still connected.
    const ask = () =>
      app.inject({
        url: `${base}/v1/egress/nodes/none`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await ask()).statusCode).toBe(404);
    for (const role of ["user", "admin"]) {
      const changed = await api(app, admin, "PATCH", `/api/users/${bob.id}`, { role });
      expect(changed.statusCode).toBe(200);
      expect((await ask()).statusCode).toBe(401);
    }
  });

  it("preserves an enabled administrator and revokes existing logins on password and role changes", async () => {
    const { app } = await fixture();
    const admin = await login(app);
    const owner = (await api(app, admin, "GET", "/api/me")).json().user;
    for (const payload of [{ role: "user" }, { enabled: false }]) {
      const response = await api(app, admin, "PATCH", `/api/users/${owner.id}`, payload);
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("USER_LAST_ADMIN");
    }
    expect((await api(app, admin, "DELETE", `/api/users/${owner.id}`)).json().code).toBe(
      "USER_SELF_DELETE",
    );
    const bob = await createBob(app, admin);
    const oldBobCookie = await login(app, "bob", BOB_PASSWORD);
    const reset = await api(app, admin, "PATCH", `/api/users/${bob.id}`, {
      username: "robert",
      password: "replacement-bob-password",
    });
    expect(reset.statusCode).toBe(200);
    expect((await api(app, oldBobCookie, "GET", "/api/me")).statusCode).toBe(401);
    const changedBobCookie = await login(app, "robert", "replacement-bob-password");
    expect((await api(app, changedBobCookie, "GET", "/api/me")).json().user.username).toBe(
      "robert",
    );
    const promoted = await api(app, admin, "PATCH", `/api/users/${bob.id}`, { role: "admin" });
    expect(promoted.statusCode).toBe(200);
    expect((await api(app, changedBobCookie, "GET", "/api/me")).statusCode).toBe(401);
    const bobAdmin = await login(app, "robert", "replacement-bob-password");
    expect(
      (await api(app, bobAdmin, "PATCH", `/api/users/${owner.id}`, { role: "user" })).statusCode,
    ).toBe(200);
    expect((await api(app, admin, "GET", "/api/users")).statusCode).toBe(401);
    expect((await api(app, bobAdmin, "GET", "/api/users")).json().users).toHaveLength(2);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("migrates legacy ownership and denies another user every scoped HTTP and WS entry", async () => {
    let bob!: FrontendUser;
    let bobProfile = "";
    const { app, paths } = await fixture(async (paths) => {
      const profiles = await createProfileStore({ file: paths.accounts });
      bobProfile = (await profiles.create("Bob browser")).id;
      const users = await createUserStore({ file: paths.users, bootstrapPassword: PASSWORD });
      bob = await users.createUser({ username: "bob", password: BOB_PASSWORD });
      users.assignProfile(bobProfile, bob.id);
      users.close();
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-legacy", clientKey: "legacy-key", createdAt: 1 },
          {
            sid: "client-2",
            owner: `${bob.id}/device-bob`,
            clientKey: "bob-key",
            profile: bobProfile,
            createdAt: 2,
          },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-legacy");
    const bobCookie = withDevice(await login(app, "bob", BOB_PASSWORD), "device-bob");
    const owner = (await api(app, admin, "GET", "/api/me")).json().user;
    const migrated = JSON.parse(await readFile(paths.sessions, "utf8"));
    expect(migrated.map((record: { owner: string }) => record.owner)).toEqual([
      `${owner.id}/device-legacy`,
      `${bob.id}/device-bob`,
    ]);
    expect((await api(app, admin, "GET", "/s/client-1/theme")).statusCode).toBe(200);
    expect((await api(app, bobCookie, "GET", "/s/client-2/theme")).statusCode).toBe(200);
    for (const [method, url, payload] of [
      ["GET", "/s/client-1/theme"],
      ["POST", "/s/client-1/theme", { theme: "dark" }],
      ["GET", "/s/client-1/downloads"],
      ["GET", "/s/client-1/d/foreign-link"],
      ["GET", "/s/client-1/a/foreign-token"],
      ["POST", "/s/client-1/uploads/prepare", { tab: "foreign-target" }],
      ["DELETE", "/s/client-1/u/foreign-key"],
      ["DELETE", "/api/client/session/client-1"],
      ["POST", "/api/client/session/client-1/account", { account: bobProfile }],
      ["POST", "/api/client/session/client-2/account", { account: "default" }],
      ["POST", "/api/client/session", { clientKey: "bob-key", sid: "client-1" }],
      ["POST", "/api/client/session", { clientKey: "new-bob-key", account: "default" }],
      ["POST", "/api/client/session", { clientKey: "new-bob-key", account: "p-0000000000" }],
    ] as const) {
      const response = await api(app, bobCookie, method, url, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
    const accounts = (await api(app, bobCookie, "GET", "/api/accounts?sid=client-1")).json();
    expect(accounts.current).toBeNull();
    expect(accounts.accounts.map((record: { id: string }) => record.id)).toEqual([bobProfile]);
    const status = (await api(app, admin, "GET", "/api/status")).json();
    expect(status.clientsAllocated).toBe(2);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("missing test server address");
    expect(await upgradeStatus(address.port, bobCookie, "client-1")).toBe(401);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("lets an administrator act as another user, closing the login's connections on every change", async () => {
    let bob!: FrontendUser;
    const { app, paths } = await fixture(async (paths) => {
      const users = await createUserStore({ file: paths.users, bootstrapPassword: PASSWORD });
      bob = await users.createUser({ username: "bob", password: BOB_PASSWORD });
      const bobProfile = (await (await createProfileStore({ file: paths.accounts })).create("B"))
        .id;
      users.assignProfile(bobProfile, bob.id);
      const adminId = users.bootstrapAdmin.id;
      users.close();
      const record = (sid: string, owner: string, profile?: string) => ({
        sid,
        owner,
        clientKey: `key-${sid}`,
        createdAt: 1,
        ...(profile ? { profile } : {}),
      });
      await writeFile(
        paths.sessions,
        JSON.stringify([
          record("client-1", `${adminId}/device-desk`),
          record("client-2", `${bob.id}/device-desk`, bobProfile),
          record("client-3", `${bob.id}/device-bob`, bobProfile),
        ]),
      );
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const admin = withDevice(await login(app), "device-desk");
    const bobCookie = withDevice(await login(app, "bob", BOB_PASSWORD), "device-bob");
    const me = async () => (await api(app, admin, "GET", "/api/me")).json().user;
    /** The session's notification feed: the status, and whether the gateway has ended it. */
    const feed = async (cookie: string, sid: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/s/${sid}/notify`, {
        headers: { cookie },
      });
      const state = { status: response.status, ended: false };
      void response.text().then(() => (state.ended = true));
      return state;
    };
    const start = (cookie: string, origin = ORIGIN) =>
      app.inject({
        method: "POST",
        url: "/api/admin/acting",
        headers: { cookie, origin },
        payload: { userId: bob.id },
      });

    expect((await start(bobCookie)).statusCode).toBe(403);
    expect((await start(admin, "https://elsewhere.example")).statusCode).toBe(403);
    expect(await me()).toMatchObject({ username: "admin" });
    const own = await feed(admin, "client-1");
    const bobs = await feed(bobCookie, "client-3");
    expect([own, bobs]).toEqual([
      { status: 200, ended: false },
      { status: 200, ended: false },
    ]);

    expect((await start(admin)).statusCode).toBe(204);
    expect(await me()).toMatchObject({ id: bob.id, role: "user", actedBy: "admin" });
    await vi.waitFor(() => expect(own.ended).toBe(true));
    expect((await api(app, admin, "GET", "/api/users")).statusCode).toBe(403);
    expect((await feed(admin, "client-1")).status).toBe(403);
    // Bob's session on his own device is not this device's.
    expect((await feed(admin, "client-3")).status).toBe(403);
    const acting = await feed(admin, "client-2");
    expect(acting).toEqual({ status: 200, ended: false });

    expect((await api(app, admin, "DELETE", "/api/me/acting")).statusCode).toBe(204);
    const returned = await me();
    expect(returned).toMatchObject({ username: "admin", role: "admin" });
    expect(returned.actedBy).toBeUndefined();
    await vi.waitFor(() => expect(acting.ended).toBe(true));
    expect((await feed(admin, "client-2")).status).toBe(403);
    expect(bobs.ended).toBe(false);

    await start(admin);
    const last = await feed(admin, "client-2");
    expect((await api(app, admin, "POST", "/logout")).statusCode).toBe(204);
    expect((await api(app, admin, "GET", "/api/me")).statusCode).toBe(401);
    await vi.waitFor(() => expect(last.ended).toBe(true));
    expect(bobs.ended).toBe(false);
    // The device is signed out: its sessions end, whoever they were opened as, and no others.
    expect(
      JSON.parse(await readFile(paths.sessions, "utf8")).map((item: { sid: string }) => item.sid),
    ).toEqual(["client-3"]);
  });

  it("restores disabled users and deletes only their private sources and browser data", async () => {
    const gateway = await fixture();
    const { app } = gateway;
    const admin = await login(app);
    const bob = await createBob(app, admin);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const bobProfile = (await api(app, bobCookie, "GET", "/api/accounts")).json().accounts[0].id;
    expect(
      (await api(app, admin, "PATCH", `/api/users/${bob.id}`, { enabled: false })).statusCode,
    ).toBe(200);
    expect((await api(app, bobCookie, "GET", "/api/accounts")).statusCode).toBe(401);
    expect(
      (await api(app, admin, "PATCH", `/api/users/${bob.id}`, { enabled: true })).statusCode,
    ).toBe(200);
    const reenabled = await login(app, "bob", BOB_PASSWORD);
    expect((await api(app, reenabled, "GET", "/api/accounts")).json().accounts[0].id).toBe(
      bobProfile,
    );
    const directory = join(gateway.paths.profile, "browsers", bobProfile);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "Cookies"), "private-site-session");
    expect((await api(app, bobCookie, "GET", "/api/accounts")).statusCode).toBe(401);
    const source = await api(app, reenabled, "POST", "/api/proxy-sources", {
      name: "Bob private source",
      visibility: "private",
      content: JSON.stringify({
        proxies: [{ name: "Bob", type: "socks5", server: "proxy.invalid", port: 1080 }],
      }),
    });
    expect(source.statusCode).toBe(200);
    expect((await api(app, admin, "DELETE", `/api/users/${bob.id}`)).statusCode).toBe(204);
    expect((await api(app, reenabled, "GET", "/api/me")).statusCode).toBe(401);
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      JSON.parse(await readFile(gateway.paths.accounts, "utf8")).some(
        (p: { id: string }) => p.id === bobProfile,
      ),
    ).toBe(false);
    expect((await api(app, admin, "GET", "/api/proxy-sources")).json().sources).toEqual([]);
    await gateway.stop();
    const restarted = await startClientGateway({ listen: false, signals: false });
    gateways.push(restarted);
    const freshAdmin = await login(restarted.app);
    expect(
      (await api(restarted.app, freshAdmin, "GET", "/api/accounts"))
        .json()
        .accounts.map((record: { id: string }) => record.id),
    ).toEqual(["default"]);
    const charlie = await api(restarted.app, freshAdmin, "POST", "/api/users", {
      username: "charlie",
      password: "independent-charlie-password",
    });
    expect(charlie.statusCode).toBe(201);
    const charlieCookie = await login(restarted.app, "charlie", "independent-charlie-password");
    const charlieProfiles = (await api(restarted.app, charlieCookie, "GET", "/api/accounts")).json()
      .accounts;
    expect(charlieProfiles).toHaveLength(1);
    expect(charlieProfiles[0].id).not.toBe(bobProfile);
    expect(
      (
        await api(restarted.app, charlieCookie, "PATCH", `/api/accounts/${bobProfile}`, {
          name: "reclaim",
        })
      ).statusCode,
    ).toBe(403);
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("keeps a failed user deletion disabled and lets the administrator retry cleanup", async () => {
    const { app } = await fixture();
    const admin = await login(app);
    const bob = await createBob(app, admin);
    const cookie = await login(app, "bob", BOB_PASSWORD);
    const profile = (await api(app, cookie, "GET", "/api/accounts")).json().accounts[0].id;
    hooks.beforeRemove = async (id) => {
      if (id === profile) throw new Error("temporary disk failure");
    };
    expect((await api(app, admin, "DELETE", `/api/users/${bob.id}`)).statusCode).toBe(503);
    expect((await api(app, cookie, "GET", "/api/me")).statusCode).toBe(401);
    expect(
      (await api(app, admin, "GET", "/api/users"))
        .json()
        .users.find((u: FrontendUser) => u.id === bob.id).enabled,
    ).toBe(false);
    hooks.beforeRemove = undefined;
    expect((await api(app, admin, "DELETE", `/api/users/${bob.id}`)).statusCode).toBe(204);
    expect(
      (await api(app, admin, "GET", "/api/users"))
        .json()
        .users.some((u: FrontendUser) => u.id === bob.id),
    ).toBe(false);
  });

  it("signs a device out and ends its other workspaces when one of them cannot be closed", async () => {
    const owner = "device-legacy";
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify(
          [1, 2, 3].map((n) => ({
            sid: `client-${n}`,
            owner,
            clientKey: `key-${n}`,
            createdAt: n,
          })),
        ),
      );
    });
    const admin = withDevice(await login(app), owner);
    hooks.closeSession.mockImplementation((sid) => {
      if (sid === "client-1") throw new Error("window stuck");
    });
    expect((await api(app, admin, "POST", "/logout")).statusCode).toBe(204);
    expect((await api(app, admin, "GET", "/api/me")).statusCode).toBe(401);
    expect(
      JSON.parse(await readFile(paths.sessions, "utf8")).map((item: { sid: string }) => item.sid),
    ).toEqual(["client-1"]);
  });

  it("keeps a configuration listed until its browser data is deleted, so deleting can be retried", async () => {
    const { app, paths } = await fixture();
    const admin = await login(app);
    const made = (await api(app, admin, "POST", "/api/accounts", { name: "临时" })).json();
    const data = join(paths.profile, "browsers", made.id);
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "Cookies"), "private-browser-state");
    hooks.beforeRm = (path) => {
      if (path === data) throw new Error("directory busy");
    };
    expect((await api(app, admin, "DELETE", `/api/accounts/${made.id}`)).statusCode).toBe(503);
    hooks.beforeRm = undefined;
    expect((await api(app, admin, "DELETE", `/api/accounts/${made.id}`)).statusCode).toBe(204);
    await expect(stat(data)).rejects.toMatchObject({ code: "ENOENT" });
    const list = (await api(app, admin, "GET", "/api/accounts")).json().accounts;
    expect(list.map((account: { id: string }) => account.id)).not.toContain(made.id);
  });

  it("lists and deletes a profile's saved passkeys for its owner only, and all with the profile", async () => {
    const gateway = await fixture();
    const { app, paths } = gateway;
    const admin = await login(app);
    const bob = await createBob(app, admin);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const own = (await api(app, admin, "POST", "/api/accounts", { name: "工作" })).json().id;
    const bobs = (await api(app, bobCookie, "GET", "/api/accounts")).json().accounts[0].id;
    const saved = (site: string) => ({
      id: randomBytes(32).toString("base64url"),
      site,
      name: "me@example.com",
      user: "dXNlci0x",
      privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey,
    });
    const store = await createPasskeyStore({
      file: join(paths.profile, "passkeys.sqlite"),
      key: createHmac("sha256", SECRET).update("passkeys").digest(),
      now: () => 1000,
    });
    try {
      const [one, two] = [saved("claude.ai"), saved("github.com")];
      store.add(own, one);
      store.add(own, two);
      store.add(bobs, saved("claude.ai"));
      const url = `/api/accounts/${own}/passkeys`;

      const listed = await api(app, admin, "GET", url);
      expect(listed.statusCode).toBe(200);
      expect(listed.headers["cache-control"]).toBe("no-store");
      const shown = ({ id, site, name }: typeof one) => ({ id, site, name, createdAt: 1000 });
      expect(listed.json().passkeys).toHaveLength(2);
      expect(listed.json().passkeys).toEqual(expect.arrayContaining([shown(one), shown(two)]));

      for (const refused of [
        await api(app, bobCookie, "GET", url),
        await api(app, bobCookie, "DELETE", `${url}/${one.id}`),
        // Another user's, administrators included.
        await api(app, admin, "GET", `/api/accounts/${bobs}/passkeys`),
      ])
        expect([refused.statusCode, refused.json().code]).toEqual([403, "PROFILE_FORBIDDEN"]);
      expect((await api(app, admin, "DELETE", `${url}/${one.id}`)).statusCode).toBe(204);
      const gone = await api(app, admin, "DELETE", `${url}/${one.id}`);
      expect([gone.statusCode, gone.json().code]).toEqual([404, "PASSKEY_UNKNOWN"]);
      expect((await api(app, admin, "GET", url)).json().passkeys).toEqual([shown(two)]);

      // What a change of the secret closed is not listed, and still goes with its profile.
      await gateway.stop();
      vi.stubEnv("MIRROR_AUTH_SECRET", "another-durable-device-secret");
      const restarted = await startClientGateway({ listen: false, signals: false });
      gateways.push(restarted);
      const again = await login(restarted.app);
      expect((await api(restarted.app, again, "GET", url)).json().passkeys).toEqual([]);
      expect(store.list(own)).toHaveLength(1);

      expect((await api(restarted.app, again, "DELETE", `/api/accounts/${own}`)).statusCode).toBe(
        204,
      );
      expect(store.list(own)).toEqual([]);
      expect(store.list(bobs)).toHaveLength(1);
      expect((await api(restarted.app, again, "DELETE", `/api/users/${bob.id}`)).statusCode).toBe(
        204,
      );
      expect(store.list(bobs)).toEqual([]);
    } finally {
      store.close();
    }
  });

  /** A gateway with every optional part, and so every route. */
  const complete = () =>
    fixture(async () => {
      vi.stubEnv("CPA_BROKER_SOCKET", "/fixture-cpa.sock");
      vi.stubEnv("RESEND_API_KEY", "re_test");
      vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${Buffer.from("k").toString("base64")}`);
      vi.stubEnv("RESEND_RECEIVING_DOMAIN", "mail.example");
    });

  // The compiler ties a handler to a name in the protocol, but not to the path beside it.
  it("serves every route the pages call at the path the protocol gives it", async () => {
    await complete();
    const served = hooks.routes.flatMap(({ method, url }) =>
      [method].flat().map((verb) => `${verb} ${url}`),
    );
    const api = await readFile(new URL("../../protocol/src/api.ts", import.meta.url), "utf8");
    const called = Array.from(api.matchAll(/^ {2}"([A-Z]+ \/.+?)": \{/gm), ([, name]) => name);
    expect(called.length).toBeGreaterThan(60);
    expect(served).toEqual(expect.arrayContaining(called));
  });

  it("asks every route for a login, and every administration route for an administrator", async () => {
    const { app } = await complete();
    const requests = hooks.routes.flatMap(({ method, url, schema }) =>
      [method].flat().map((verb) => ({
        verb,
        url,
        send: (cookie?: string) =>
          app.inject({
            method: verb as "GET",
            url: url.replace(/:\w+|\*/g, "x"),
            headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
            ...(verb === "GET" || verb === "HEAD" ? {} : { payload: validBody(schema?.body) }),
          }),
      })),
    );
    expect(requests.length).toBeGreaterThan(80);
    /** Everything else must refuse a request without a login or token of its own. */
    const open = new Set([
      "/gate",
      "/logout",
      "/healthz",
      // A computer asks to be connected here; a signed-in user approves it.
      "/api/remote-cc/v1/devices",
      "/api/remote-cc/v1/devices/token",
    ]);
    for (const { verb, url, send } of requests) {
      if (open.has(url)) continue;
      const response = await send();
      const page = (verb === "GET" || verb === "HEAD") && !/^\/(api|s|v1)\//.test(url);
      expect([verb, url, response.statusCode]).toEqual([verb, url, page ? 302 : 401]);
      if (page) expect(response.headers.location).toBe("/gate");
    }

    await createBob(app, await login(app));
    const bob = await login(app, "bob", BOB_PASSWORD);
    const administration = requests.filter(({ url }) => /^\/api\/(admin|users)(\/|$)/.test(url));
    expect(administration.length).toBeGreaterThan(6);
    for (const { verb, url, send } of administration)
      expect([verb, url, (await send(bob)).statusCode]).toEqual([verb, url, 403]);
  });

  it("finishes shutting down when a part of it fails or a client keeps a request open", async () => {
    vi.stubEnv("CHROME_USER_DATA_DIR", undefined);
    vi.stubEnv("MIRROR_ACCOUNTS_DIR", undefined);
    vi.stubEnv("MIRROR_USERS_DB", undefined);
    const gateway = await startClientGateway({ listen: false, signals: false });
    gateways.push(gateway);
    await gateway.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = gateway.app.server.address() as AddressInfo;
    // Its body never ends, so neither does the request.
    const open = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/gate" });
    open.on("error", () => {});
    open.setHeader("content-type", "application/x-www-form-urlencoded");
    open.write("username=");
    await vi.waitFor(() => expect(open.socket?.bytesWritten).toBeGreaterThan(0));
    const removed: string[] = [];
    hooks.beforeRm = (path) => {
      removed.push(String(path));
      if (removed.length === 1) throw new Error("directory busy");
    };
    await gateway.stop();
    hooks.beforeRm = undefined;
    expect(removed).toHaveLength(2);
    expect(removed[1]).toBe(`${removed[0]}-accounts`);
    directories.push(removed[0]!);
  }, 15_000);

  it("rechecks a queued request's login after an administrator disables that user", async () => {
    const { app } = await fixture();
    const admin = await login(app);
    const bob = await createBob(app, admin);
    const bobCookie = await login(app, "bob", BOB_PASSWORD);
    const entered = deferred<void>();
    const proceed = deferred<void>();
    hooks.beforeUserUpdate = async (id, input) => {
      if (id !== bob.id || input.enabled !== false) return;
      entered.resolve();
      await proceed.promise;
    };
    const disable = api(app, admin, "PATCH", `/api/users/${bob.id}`, { enabled: false });
    await entered.promise;
    const stale = api(app, bobCookie, "POST", "/api/accounts", { name: "must-not-create" });
    await nextTurn();
    proceed.resolve();
    expect((await disable).statusCode).toBe(200);
    expect((await stale).statusCode).toBe(401);
    const enabled = await api(app, admin, "PATCH", `/api/users/${bob.id}`, { enabled: true });
    expect(enabled.statusCode).toBe(200);
    const fresh = await login(app, "bob", BOB_PASSWORD);
    const profiles = (await api(app, fresh, "GET", "/api/accounts")).json().accounts;
    expect(profiles).toHaveLength(1);
    expect(profiles.some((profile: { name: string }) => profile.name === "must-not-create")).toBe(
      false,
    );
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("serializes profile deletion before a concurrent session switch to that profile", async () => {
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-legacy", clientKey: "legacy-key", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-legacy");
    const created = await api(app, admin, "POST", "/api/accounts", { name: "deleting-browser" });
    expect(created.statusCode).toBe(200);
    const profileId = created.json().id;
    const entered = deferred<void>();
    const proceed = deferred<void>();
    hooks.beforeRemove = async (id) => {
      if (id !== profileId) return;
      entered.resolve();
      await proceed.promise;
    };
    const deleting = api(app, admin, "DELETE", `/api/accounts/${profileId}`);
    await entered.promise;
    const switching = api(app, admin, "POST", "/api/client/session/client-1/account", {
      account: profileId,
    });
    await nextTurn();
    proceed.resolve();
    expect((await deleting).statusCode).toBe(204);
    const refused = await switching;
    expect(refused.statusCode).toBe(404);
    expect(refused.json().code).toBe("PROFILE_UNKNOWN");
    const sessions = JSON.parse(await readFile(paths.sessions, "utf8"));
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sid).toBe("client-1");
    expect(sessions[0].profile ?? "default").toBe("default");
    const profiles = JSON.parse(await readFile(paths.accounts, "utf8"));
    expect(profiles.some((profile: { id: string }) => profile.id === profileId)).toBe(false);
    expect((await api(app, admin, "GET", "/api/accounts?sid=client-1")).json().current).toBe(
      "default",
    );
    expect(hooks.launch).not.toHaveBeenCalled();
  });

  it("refuses queued release and profile-switch requests after their login token is revoked", async () => {
    const { app, paths } = await fixture(async (paths) => {
      await writeFile(
        paths.sessions,
        JSON.stringify([
          { sid: "client-1", owner: "device-legacy", clientKey: "legacy-key", createdAt: 1 },
        ]),
      );
    });
    const admin = withDevice(await login(app), "device-legacy");
    const owner = (await api(app, admin, "GET", "/api/me")).json().user;
    const target = await api(app, admin, "POST", "/api/accounts", { name: "switch-destination" });
    expect(target.statusCode).toBe(200);
    const entered = deferred<void>();
    const proceed = deferred<void>();
    hooks.beforeUserUpdate = async (id, input) => {
      if (id !== owner.id || input.password === undefined) return;
      entered.resolve();
      await proceed.promise;
    };
    const reset = api(app, admin, "PATCH", `/api/users/${owner.id}`, {
      password: "new-password-after-revocation",
    });
    await entered.promise;
    const releasing = api(app, admin, "DELETE", "/api/client/session/client-1");
    const switching = api(app, admin, "POST", "/api/client/session/client-1/account", {
      account: target.json().id,
    });
    await nextTurn();
    proceed.resolve();
    expect((await reset).statusCode).toBe(200);
    expect((await releasing).statusCode).toBe(401);
    expect((await switching).statusCode).toBe(401);
    const sessions = JSON.parse(await readFile(paths.sessions, "utf8"));
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sid).toBe("client-1");
    expect(sessions[0].profile ?? "default").toBe("default");
    const fresh = withDevice(
      await login(app, "admin", "new-password-after-revocation"),
      "device-legacy",
    );
    expect((await api(app, fresh, "GET", "/api/accounts?sid=client-1")).json().current).toBe(
      "default",
    );
    expect(hooks.launch).not.toHaveBeenCalled();
  });
});

/** The least a route's schema accepts, so that a refusal is about who asks. */
function validBody(schema: unknown): Record<string, unknown> {
  const { required = [], properties = {} } = (schema ?? {}) as {
    required?: string[];
    properties?: Record<string, { const?: unknown; enum?: unknown[]; type?: string }>;
  };
  return Object.fromEntries(
    required.map((name) => {
      const { const: only, enum: choices, type } = properties[name]!;
      return [name, only ?? choices?.[0] ?? (type === "boolean" ? true : "x")];
    }),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function upgradeStatus(port: number, cookie: string, sid: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: `/ws?sid=${encodeURIComponent(sid)}&connection=forbidden-upgrade`,
      headers: {
        cookie,
        origin: ORIGIN,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.alloc(16, 1).toString("base64"),
      },
    });
    request.once("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("another user's workspace accepted a WebSocket upgrade"));
    });
    request.once("error", reject);
    request.setTimeout(2000, () => request.destroy(new Error("upgrade timed out")));
    request.end();
  });
}
