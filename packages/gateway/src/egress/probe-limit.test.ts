import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { FrontendUser } from "../auth/users";
import { registerErrorHandler } from "../http-errors";
import type { ProxyCatalog } from "./catalog";
import type { MihomoProxy } from "./mihomo";
import { createExitChecker, createExitCheckLimiter, MAX_CHECKED_ZONES } from "./probe-limit";
import { registerProxyRoutes } from "./routes";
import type { ExitHealth } from "./timezone";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

it("runs at most a few exit checks per user and in all, and frees a slot when one ends", async () => {
  const limiter = createExitCheckLimiter({ perUser: 2, total: 3 });
  const gate = deferred();
  const started: string[] = [];
  const check = (user: string) =>
    limiter.run(user, async () => {
      started.push(user);
      await gate.promise;
      return user;
    });
  const running = [check("a"), check("a"), check("b")];
  await expect(check("a")).rejects.toMatchObject({ statusCode: 429, code: "EXIT_CHECK_BUSY" });
  await expect(check("c")).rejects.toMatchObject({ statusCode: 429 });
  expect(started).toEqual(["a", "a", "b"]);
  gate.resolve();
  expect(await Promise.all(running)).toEqual(["a", "a", "b"]);
  expect(limiter.running).toBe(0);
  expect(await limiter.run("c", async () => "done")).toBe("done");
  await expect(
    limiter.run("c", async () => {
      throw new Error("probe failed");
    }),
  ).rejects.toThrow("probe failed");
  expect(limiter.running).toBe(0);
});

it("answers 429 on the node check route while the user's checks are running", async () => {
  const limiter = createExitCheckLimiter({ perUser: 1 });
  const gate = deferred();
  const user = { id: "u", username: "u", role: "user", enabled: true } as FrontendUser;
  const app = Fastify();
  registerErrorHandler(app, () => undefined);
  registerProxyRoutes(app, {
    catalog: { getNodeConfig: () => ({}) } as unknown as ProxyCatalog,
    currentUser: () => user,
    checkProxy: (owner) =>
      limiter.run(owner.id, async (): Promise<ExitHealth> => {
        await gate.promise;
        return { status: "healthy", checkedAt: 1 };
      }),
  });
  try {
    const first = app.inject({ method: "POST", url: "/api/proxies/n/check" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const busy = await app.inject({ method: "POST", url: "/api/proxies/n/check" });
    expect(busy.statusCode).toBe(429);
    expect(busy.json()).toMatchObject({ code: "EXIT_CHECK_BUSY" });
    gate.resolve();
    expect((await first).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

const node: MihomoProxy = {
  name: "n",
  type: "socks5",
  server: "proxy.example",
  port: 1080,
  password: "node-secret",
};
const fakeRuntime = (health: (probe: string) => Promise<ExitHealth>) => {
  const started: string[] = [];
  const stopped: string[] = [];
  return {
    started,
    stopped,
    runtime: {
      startEgress: vi.fn(async (id: string) => {
        started.push(id);
        return { proxyUrl: "", externalProxyUrl: "" };
      }),
      checkEgress: vi.fn(health),
      stopEgress: vi.fn(async (id: string) => {
        stopped.push(id);
      }),
    },
  };
};

it("checks each node through its own probe exit, which always stops again", async () => {
  let answer: () => Promise<ExitHealth> = async () => ({
    status: "healthy",
    checkedAt: 5,
    timeZone: "Asia/Tokyo",
  });
  const { runtime, started, stopped } = fakeRuntime(() => answer());
  const checker = createExitChecker({ runtime, limiter: createExitCheckLimiter() });
  expect(await checker.check("u", "n", node)).toMatchObject({ status: "healthy" });
  expect(runtime.startEgress).toHaveBeenCalledWith(started[0], node);
  expect(started[0]).toMatch(/^probe-[0-9a-f]{32}$/);
  expect(stopped).toEqual(started);
  // A failing check, or a failing start, still stops the probe and answers without node details.
  answer = async () => {
    throw new Error("socks5://n:node-secret@proxy.example refused");
  };
  const failed = await checker.check("u", "n", node);
  expect(failed).toEqual({
    status: "error",
    checkedAt: expect.any(Number),
    error: "出口检测失败，请检查节点后重试",
  });
  runtime.startEgress.mockRejectedValueOnce(new Error("node-secret"));
  expect(JSON.stringify(await checker.check("u", "n", node))).not.toContain("secret");
  const probes = runtime.startEgress.mock.calls.map(([id]) => id);
  expect(probes).toHaveLength(3);
  expect(new Set(probes).size).toBe(3);
  expect(stopped).toEqual(probes);
});

it("remembers the latest healthy zone per user and node, oldest forgotten first", async () => {
  let zone = "Asia/Tokyo";
  let checkedAt: number | undefined = 7;
  const { runtime } = fakeRuntime(async () => ({
    status: "healthy",
    timeZone: zone,
    ...(checkedAt === undefined ? {} : { checkedAt }),
  }));
  const checker = createExitChecker({ runtime, limiter: createExitCheckLimiter() });
  await checker.check("u", "n", node);
  expect(checker.checkedZone("u", "n")).toEqual({ timeZone: "Asia/Tokyo", checkedAt: 7 });
  expect(checker.checkedZone("other", "n")).toBeUndefined();
  zone = "Europe/Berlin";
  checkedAt = undefined;
  const before = Date.now();
  await checker.check("u", "n", node);
  const latest = checker.checkedZone("u", "n")!;
  expect(latest.timeZone).toBe("Europe/Berlin");
  expect(latest.checkedAt).toBeGreaterThanOrEqual(before);
  // An unhealthy result leaves the remembered zone alone.
  runtime.checkEgress.mockResolvedValueOnce({ status: "error", checkedAt: 9, error: "x" });
  await checker.check("u", "n", node);
  expect(checker.checkedZone("u", "n")?.timeZone).toBe("Europe/Berlin");
  // Fill up: rechecking u/n first keeps it as the most recent, so the next oldest goes.
  checkedAt = 1;
  await checker.check("u", "first", node);
  for (let index = 0; index < MAX_CHECKED_ZONES - 2; index++)
    await checker.check("u", `node-${index}`, node);
  await checker.check("u", "n", node);
  await checker.check("u", "overflow", node);
  expect(checker.checkedZone("u", "first")).toBeUndefined();
  expect(checker.checkedZone("u", "n")).toBeDefined();
  expect(checker.checkedZone("u", "node-0")).toBeDefined();
  expect(checker.checkedZone("u", "overflow")).toBeDefined();
});

it("bounds probe exits with the limiter and starts none when refused", async () => {
  const gate = deferred();
  const { runtime, started } = fakeRuntime(async () => {
    await gate.promise;
    return { status: "healthy", checkedAt: 1 };
  });
  const checker = createExitChecker({ runtime, limiter: createExitCheckLimiter({ perUser: 1 }) });
  const first = checker.check("u", "n", node);
  await expect(checker.check("u", "n", node)).rejects.toMatchObject({
    statusCode: 429,
    code: "EXIT_CHECK_BUSY",
  });
  expect(started).toHaveLength(1);
  gate.resolve();
  await first;
});
