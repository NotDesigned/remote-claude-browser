// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrontendUser } from "@mirror/protocol";
import { createProxyCatalog, type ProxyCatalogOptions } from "./catalog";

const admin: FrontendUser = {
  id: "admin",
  username: "admin",
  role: "admin",
  enabled: true,
  createdAt: 1,
  maxSessions: null,
  keepOffline: null,
};
const alice: FrontendUser = {
  id: "alice",
  username: "alice",
  role: "user",
  enabled: true,
  createdAt: 1,
  maxSessions: null,
  keepOffline: null,
};
const bob = { ...alice, id: "bob", username: "bob" };
const node = (name: string, password = "private-password", server = "proxy.example") => ({
  name,
  type: "socks5",
  server,
  port: 1080,
  username: "private-login",
  password,
  udp: true,
});
const content = (...nodes: unknown[]) => JSON.stringify({ proxies: nodes });
const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture(extra: Partial<ProxyCatalogOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "proxy-catalog-"));
  directories.push(directory);
  const options: ProxyCatalogOptions = {
    file: join(directory, "proxies.json"),
    usernameFor: (id) => [admin, alice, bob].find((user) => user.id === id)?.username,
    usageForNodes: () => ({ profiles: 0, credentials: 0 }),
    endpointForNode: vi.fn(async () => "http://internal-token:x@runtime-egress:8781"),
    ...extra,
  };
  return { store: await createProxyCatalog(options), options };
}

describe("proxy directory", () => {
  it("deletes a user's private sources and invalidates only their nodes", async () => {
    const onRemovedNodes = vi.fn();
    const { store } = await fixture({ onRemovedNodes });
    await store.importSource(alice, {
      name: "Alice",
      visibility: "private",
      content: content(node("Alice")),
    });
    await store.importSource(bob, {
      name: "Bob",
      visibility: "private",
      content: content(node("Bob")),
    });
    await store.importSource(admin, {
      name: "Team",
      visibility: "shared",
      content: content(node("Team")),
    });
    const own = store.listNodes(alice).find((node) => node.name === "Alice")!.id;
    await store.removePrivateSources(alice.id);
    expect(store.listSources(admin).map((source) => source.name)).toEqual(["Bob", "Team"]);
    expect(onRemovedNodes).toHaveBeenCalledExactlyOnceWith([own]);
  });

  it("separates shared and private sources without exposing server settings or subscription credentials", async () => {
    const { store } = await fixture({
      fetcher: vi.fn(async () => Response.json({ proxies: [node("Shared")] })),
    });
    const shared = await store.importSource(admin, {
      name: "Shared source",
      visibility: "shared",
      url: "https://subscribe.example/private-token",
    });
    const privateSource = await store.importSource(alice, {
      name: "Alice source",
      visibility: "private",
      content: content(node("Alice")),
    });
    expect(store.listNodes(alice).map((item) => item.name)).toEqual(["Shared", "Alice"]);
    expect(store.listNodes(bob).map((item) => item.name)).toEqual(["Shared"]);
    expect(store.listSources(bob)[0]).toMatchObject({
      id: shared.id,
      ownerName: "admin",
      subscription: true,
      canManage: false,
    });
    expect(
      store.listSources(alice).find((source) => source.id === privateSource.id)?.canManage,
    ).toBe(true);
    const exposed = JSON.stringify([store.listSources(admin), store.listNodes(admin)]);
    for (const secret of ["proxy.example", "private-password", "private-login", "private-token"])
      expect(exposed).not.toContain(secret);
    const privateNode = store.listNodes(alice).find((item) => item.sourceId === privateSource.id)!;
    expect(() => store.getNodeConfig(bob, privateNode.id)).toThrow("不属于当前用户");
    await expect(
      store.importSource(alice, {
        name: "forbidden",
        visibility: "shared",
        content: content(node("x")),
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(store.removeSource(bob, shared.id)).rejects.toMatchObject({ statusCode: 403 });
    expect(() => store.listNodes({ ...alice, enabled: false })).toThrow("停用");
    await store.removeSource(admin, privateSource.id);
    expect(store.listNodes(alice)).toHaveLength(1);
  });

  it("only source managers can inspect binding counts, including a deleted owner's retained source", async () => {
    const usageForNodes = vi.fn(() => ({ profiles: 2, credentials: 3 }));
    const { store } = await fixture({ usageForNodes });
    const shared = await store.importSource(admin, {
      name: "Team",
      visibility: "shared",
      content: content(node("Shared")),
    });
    const privateSource = await store.importSource(alice, {
      name: "Alice",
      visibility: "private",
      content: content(node("Private")),
    });
    expect(() => store.sourceUsage(bob, shared.id)).toThrow("无权管理");
    expect(() => store.sourceUsage(bob, privateSource.id)).toThrow("没有这个代理源");
    expect(usageForNodes).not.toHaveBeenCalled();
    expect(store.sourceUsage(admin, privateSource.id)).toEqual({ profiles: 2, credentials: 3 });
    expect(usageForNodes).toHaveBeenCalledWith([
      store.listNodes(alice).find((item) => item.sourceId === privateSource.id)!.id,
    ]);
    expect(store.sourceUsage(alice, privateSource.id)).toEqual({ profiles: 2, credentials: 3 });
    expect(() => store.sourceUsage({ ...alice, enabled: false }, privateSource.id)).toThrow("停用");
    const { store: retired } = await fixture({ usernameFor: () => undefined });
    const source = await retired.importSource(alice, {
      name: "Retained source",
      visibility: "private",
      content: content(node("Retained")),
    });
    expect(retired.listSources(admin)[0]).toMatchObject({ id: source.id, ownerName: null });
  });

  it("persists privately, retains IDs across reorder and credential rotation, and invalidates removed nodes", async () => {
    const onRemovedNodes = vi.fn(async () => {}),
      onChangedNodes = vi.fn(async () => {});
    const { store, options } = await fixture({ onRemovedNodes, onChangedNodes });
    const source = await store.importSource(alice, {
      name: "mine",
      visibility: "private",
      content: content(node("A"), node("B", "b-password", "b.example")),
    });
    const before = store.listNodes(alice);
    await store.updateSource(alice, source.id, {
      content: content(node("B", "b-password", "b.example"), node("A", "rotated-password")),
    });
    const rotated = store.listNodes(alice).find((item) => item.name === "A")!;
    expect(rotated.id).toBe(before.find((item) => item.name === "A")!.id);
    expect(onChangedNodes).toHaveBeenCalledExactlyOnceWith([rotated.id]);
    expect(onRemovedNodes).not.toHaveBeenCalled();
    await store.updateSource(alice, source.id, {
      content: content(node("Renamed", "rotated-password"), node("B", "b-password", "b.example")),
    });
    expect(store.listNodes(alice).find((item) => item.name === "Renamed")!.id).toBe(rotated.id);
    expect(onChangedNodes).toHaveBeenCalledTimes(1);
    await store.updateSource(alice, source.id, {
      content: content(node("Renamed", "rotated-password")),
    });
    expect(onRemovedNodes).toHaveBeenCalledWith([before.find((item) => item.name === "B")!.id]);
    await expect(
      store.resolveProxyForUser(alice, before.find((item) => item.name === "B")!.id),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect((await stat(options.file)).mode & 0o777).toBe(0o600);
    const reopened = await createProxyCatalog(options);
    expect(reopened.listNodes(alice)).toEqual(store.listNodes(alice));
    expect(JSON.parse(await readFile(options.file, "utf8")).version).toBe(1);
    await expect(reopened.resolveProxyForUser(alice, rotated.id)).resolves.toEqual({
      id: rotated.id,
      name: "Renamed",
      url: "http://internal-token:x@runtime-egress:8781",
    });
    expect(options.endpointForNode).toHaveBeenCalledWith(
      rotated.id,
      expect.objectContaining({ password: "rotated-password" }),
      alice,
    );
  });

  it("keeps a node's ID when its address changes under a name only it has", async () => {
    const onRemovedNodes = vi.fn(async () => {}),
      onChangedNodes = vi.fn(async () => {});
    const { store } = await fixture({ onRemovedNodes, onChangedNodes });
    const at = (name: string, port: number) => ({ ...node(name, "p", "relay.example"), port });
    const source = await store.importSource(alice, {
      name: "mine",
      visibility: "private",
      content: content(at("US-LA", 443), at("Home 1", 12481), at("Home 2", 32881)),
    });
    const before = new Map(store.listNodes(alice).map((item) => [item.name, item.id]));
    // Both home nodes move behind the listener US-LA already has.
    await store.updateSource(alice, source.id, {
      content: content(at("US-LA", 443), at("Home 1", 443), at("Home 2", 443)),
    });
    expect(new Map(store.listNodes(alice).map((item) => [item.name, item.id]))).toEqual(before);
    expect(onRemovedNodes).not.toHaveBeenCalled();
    expect(onChangedNodes).toHaveBeenCalledExactlyOnceWith([
      before.get("Home 1"),
      before.get("Home 2"),
    ]);

    // A name that two new nodes share names neither of them.
    await store.updateSource(alice, source.id, {
      content: content(at("US-LA", 443), at("Home 1", 9001), at("Home 1", 9002)),
    });
    const after = store.listNodes(alice);
    expect(after.find((item) => item.name === "US-LA")!.id).toBe(before.get("US-LA"));
    expect(after.filter((item) => item.name === "Home 1").map((item) => item.id)).not.toContain(
      before.get("Home 1"),
    );
    expect(onRemovedNodes).toHaveBeenCalledWith([before.get("Home 1"), before.get("Home 2")]);
  });

  it("gives a new node an ID of its own when a kept or lost node has the one it would get", async () => {
    const { store } = await fixture();
    const at = (name: string, server: string) => node(name, "p", server);
    const idOf = (name: string) => store.listNodes(alice).find((item) => item.name === name)!.id;
    const input = { name: "mine", visibility: "private" as const };
    // The kept node was renamed, and the old name comes back behind the same server.
    const renamed = await store.importSource(alice, { ...input, content: content(at("LA", "s")) });
    const la = idOf("LA");
    await store.updateSource(alice, renamed.id, { content: content(at("LA 1", "s")) });
    await store.updateSource(alice, renamed.id, {
      content: content(at("LA 1", "s"), at("LA", "s")),
    });
    expect(idOf("LA 1")).toBe(la);
    expect(idOf("LA")).not.toBe(la);
    // It keeps that ID from then on.
    const second = idOf("LA");
    await store.updateSource(alice, renamed.id, {
      content: content(at("LA", "s"), at("LA 1", "s")),
    });
    expect([idOf("LA 1"), idOf("LA")]).toEqual([la, second]);
    await store.removeSource(alice, renamed.id);

    // The kept node moved, and another one takes its old place: what is bound to it stays on it.
    const moved = await store.importSource(alice, { ...input, content: content(at("HK", "a")) });
    const hk = idOf("HK");
    await store.updateSource(alice, moved.id, { content: content(at("HK", "b")) });
    await store.updateSource(alice, moved.id, { content: content(at("HK 2", "b"), at("HK", "a")) });
    expect(idOf("HK 2")).toBe(hk);
    expect(idOf("HK")).not.toBe(hk);
    // Also when it goes in the same change.
    await store.updateSource(alice, moved.id, { content: content(at("HK 2", "b")) });
    await store.updateSource(alice, moved.id, { content: content(at("HK", "a"), at("X", "x")) });
    expect(store.listNodes(alice).map((item) => item.id)).not.toContain(hk);
    // A node that was away for one refresh is the same one again.
    const x = idOf("X");
    await store.updateSource(alice, moved.id, { content: content(at("HK", "a")) });
    await store.updateSource(alice, moved.id, { content: content(at("HK", "a"), at("X", "x")) });
    expect(idOf("X")).toBe(x);
  });

  it("refreshes the nodes it can use when the provider adds one it cannot", async () => {
    const tuic = { name: "New", type: "tuic", server: "new.example", port: 443 };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockResolvedValueOnce(Response.json({ proxies: [node("A", "rotated"), tuic] }))
      .mockResolvedValueOnce(Response.json({ proxies: [tuic] }));
    const { store } = await fixture({ fetcher });
    const input = { name: "subscription", visibility: "private" as const };
    const url = "https://subscription.example/list";
    const source = await store.importSource(alice, { ...input, url });
    expect(source).not.toHaveProperty("skipped");
    const id = store.listNodes(alice)[0]!.id;
    const skipped = [{ name: "New", reason: expect.stringContaining("不支持的代理类型") }];
    expect(await store.refreshSource(alice, source.id)).toMatchObject({ nodeCount: 1, skipped });
    expect(store.getNodeConfig(alice, id).password).toBe("rotated");
    // With nothing left to use, the old nodes stay.
    await expect(store.refreshSource(alice, source.id)).rejects.toThrow("「New」：不支持");
    expect(store.getNodeConfig(alice, id).password).toBe("rotated");
    expect(
      await store.importSource(alice, { ...input, content: content(node("B"), tuic) }),
    ).toMatchObject({ nodeCount: 1, skipped });
  });

  it("says which nodes in use a refresh lost, and stays quiet about unused ones", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          proxies: [node("A"), node("B", "b", "b.example"), node("C", "c", "c.example")],
        }),
      )
      .mockResolvedValueOnce(Response.json({ proxies: [node("A"), node("C", "c", "c.example")] }))
      .mockResolvedValueOnce(Response.json({ proxies: [node("C", "c", "c.example")] }));
    const bound = new Set<string>();
    const { store } = await fixture({
      fetcher,
      usageForNodes: (ids) => ({
        profiles: ids.filter((id) => bound.has(id)).length * 2,
        credentials: ids.filter((id) => bound.has(id)).length,
      }),
    });
    const source = await store.importSource(alice, {
      name: "subscription",
      visibility: "private",
      url: "https://subscription.example/secret",
    });
    bound.add(store.listNodes(alice).find((item) => item.name === "A")!.id);
    expect(await store.refreshSource(alice, source.id)).not.toHaveProperty("lost");
    const lost = { nodes: ["A"], profiles: 2, credentials: 1 };
    expect(await store.refreshSource(alice, source.id)).toMatchObject({ nodeCount: 1, lost });
  });

  it("applies changed nodes even when cleaning up the removed ones fails", async () => {
    const onChangedNodes = vi.fn();
    const { store } = await fixture({
      onRemovedNodes: vi.fn().mockRejectedValue(new Error("cleanup failed")),
      onChangedNodes,
    });
    const source = await store.importSource(alice, {
      name: "local",
      visibility: "private",
      content: content(node("A"), node("B", "b", "b.example")),
    });
    const id = store.listNodes(alice).find((item) => item.name === "A")!.id;
    await expect(
      store.updateSource(alice, source.id, { content: content(node("A", "new-password")) }),
    ).rejects.toThrow("cleanup failed");
    expect(onChangedNodes).toHaveBeenCalledWith([id]);
  });

  it("refreshes subscriptions explicitly and leaves the existing source intact on an invalid response", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockResolvedValueOnce(Response.json({ rules: ["MATCH,DIRECT"] }))
      .mockResolvedValueOnce(Response.json({ proxies: [node("A", "new-password")] }));
    const { store } = await fixture({ fetcher });
    const source = await store.importSource(alice, {
      name: "subscription",
      visibility: "private",
      url: "https://subscription.example/secret",
    });
    const id = store.listNodes(alice)[0]!.id;
    await expect(store.refreshSource(alice, source.id)).rejects.toThrow("proxies");
    expect(store.getNodeConfig(alice, id).password).toBe("private-password");
    await store.refreshSource(alice, source.id);
    expect(store.getNodeConfig(alice, id).password).toBe("new-password");
    expect(fetcher).toHaveBeenCalledWith(
      "https://subscription.example/secret",
      expect.objectContaining({ redirect: "error" }),
    );
    await expect(
      store.importSource(alice, {
        name: "invalid-url",
        visibility: "private",
        url: "file:///etc/passwd",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("lets others change their sources while one subscription is slow to answer", async () => {
    let answer!: (response: Response) => void;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { store } = await fixture({ fetcher });
    const slow = await store.importSource(alice, {
      name: "slow",
      visibility: "private",
      url: "https://subscription.example/slow",
    });
    const own = await store.importSource(bob, {
      name: "Bob",
      visibility: "private",
      content: content(node("Bob")),
    });
    const refreshing = store.refreshSource(alice, slow.id);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await store.removeSource(bob, own.id);
    expect(store.listSources(bob)).toEqual([]);
    answer(Response.json({ proxies: [node("A", "rotated")] }));
    await refreshing;
    expect(store.getNodeConfig(alice, store.listNodes(alice)[0]!.id).password).toBe("rotated");
  });

  it("does not put back a source removed, or nodes of an address replaced, while it was read", async () => {
    let answer!: (response: Response) => void;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { store } = await fixture({ fetcher });
    const source = await store.importSource(alice, {
      name: "source",
      visibility: "private",
      url: "https://subscription.example/old",
    });
    const refreshing = store.refreshSource(alice, source.id);
    refreshing.catch(() => {});
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    const answerOld = answer;
    const updating = store.updateSource(alice, source.id, {
      url: "https://subscription.example/new",
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    answer(Response.json({ proxies: [node("A", "new")] }));
    await updating;
    answerOld(Response.json({ proxies: [node("A", "old")] }));
    await expect(refreshing).rejects.toMatchObject({ statusCode: 409 });
    expect(store.getNodeConfig(alice, store.listNodes(alice)[0]!.id).password).toBe("new");

    const again = store.refreshSource(alice, source.id);
    again.catch(() => {});
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
    await store.removeSource(alice, source.id);
    answer(Response.json({ proxies: [node("A")] }));
    await expect(again).rejects.toMatchObject({ statusCode: 404 });
    expect(store.listSources(alice)).toEqual([]);
  });

  it("does not overwrite nodes pasted into a source while its subscription was read", async () => {
    let answer!: (response: Response) => void;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { store } = await fixture({ fetcher });
    const source = await store.importSource(alice, {
      name: "source",
      visibility: "private",
      url: "https://subscription.example/list",
    });
    const refreshing = store.refreshSource(alice, source.id);
    refreshing.catch(() => {});
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await store.updateSource(alice, source.id, { content: content(node("A", "pasted")) });
    answer(Response.json({ proxies: [node("A", "subscribed")] }));
    await expect(refreshing).rejects.toMatchObject({
      statusCode: 409,
      code: "PROXY_SOURCE_CHANGED",
    });
    expect(store.getNodeConfig(alice, store.listNodes(alice)[0]!.id).password).toBe("pasted");

    // A new name is no reason to refuse what was read.
    const again = store.refreshSource(alice, source.id);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await store.updateSource(alice, source.id, { name: "renamed" });
    answer(Response.json({ proxies: [node("A", "subscribed")] }));
    expect((await again).name).toBe("renamed");
    expect(store.getNodeConfig(alice, store.listNodes(alice)[0]!.id).password).toBe("subscribed");
  });

  it("replaces a subscription URL and refreshes its nodes while retaining matching bindings", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }))
      .mockResolvedValueOnce(Response.json({ proxies: [node("A", "rotated-password")] }))
      .mockResolvedValueOnce(Response.json({ proxies: [node("A", "refreshed-password")] }));
    const onChangedNodes = vi.fn(async () => {});
    const { store, options } = await fixture({ fetcher, onChangedNodes });
    const source = await store.importSource(alice, {
      name: "subscription",
      visibility: "private",
      url: "https://subscription.example/old",
    });
    const id = store.listNodes(alice)[0]!.id;
    await store.updateSource(alice, source.id, { url: "https://subscription.example/new" });
    expect(store.listNodes(alice)[0]!.id).toBe(id);
    expect(store.getNodeConfig(alice, id).password).toBe("rotated-password");
    expect(onChangedNodes).toHaveBeenCalledExactlyOnceWith([id]);
    expect(fetcher.mock.calls[1]![0]).toBe("https://subscription.example/new");
    await store.updateSource(alice, source.id, { name: "renamed" });
    const reopened = await createProxyCatalog(options);
    await reopened.refreshSource(alice, source.id);
    expect(fetcher.mock.calls[2]![0]).toBe("https://subscription.example/new");
    expect(reopened.listNodes(alice)[0]!.id).toBe(id);
    expect(reopened.getNodeConfig(alice, id).password).toBe("refreshed-password");
  });

  it("checks subscription update permissions and retains the old URL and nodes on failure", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proxies: [node("A")] }));
    const { store, options } = await fixture({ fetcher });
    const source = await store.importSource(alice, {
      name: "subscription",
      visibility: "private",
      url: "https://subscription.example/old",
    });
    const previous = await readFile(options.file, "utf8");
    await expect(
      store.updateSource(bob, source.id, { url: "https://subscription.example/forbidden" }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      store.updateSource(alice, source.id, { url: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      store.updateSource(alice, source.id, {
        url: "https://subscription.example/new",
        content: content(node("B")),
      }),
    ).rejects.toMatchObject({ code: "PROXY_SOURCE_CONTENT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({ rules: ["MATCH,DIRECT"] }));
    await expect(
      store.updateSource(alice, source.id, {
        name: "failed rename",
        url: "https://subscription.example/invalid",
      }),
    ).rejects.toThrow("proxies");
    expect(await readFile(options.file, "utf8")).toBe(previous);
    expect(store.listSources(alice)[0]!.name).toBe("subscription");
    expect(store.getNodeConfig(alice, store.listNodes(alice)[0]!.id).password).toBe(
      "private-password",
    );
    fetcher.mockResolvedValueOnce(Response.json({ proxies: [node("A")] }));
    await store.refreshSource(alice, source.id);
    expect(fetcher.mock.calls.at(-1)![0]).toBe("https://subscription.example/old");
  });

  it.each(["ENOTFOUND", "EAI_AGAIN"])(
    "reports %s without exposing subscription credentials",
    async (code) => {
      const { store } = await fixture({
        fetcher: vi.fn(async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("https://subscription.example/private-token"), { code }),
          });
        }),
      });
      await expect(
        store.importSource(alice, {
          name: "subscription",
          visibility: "private",
          url: "https://subscription.example/private-token",
        }),
      ).rejects.toMatchObject({
        statusCode: 502,
        code: "PROXY_SUBSCRIPTION_DNS",
        message: "订阅域名解析失败，请检查部署网络的 DNS",
      });
    },
  );

  it("invalidates running connections when a shared source becomes private", async () => {
    const onChangedNodes = vi.fn(async () => {});
    const { store } = await fixture({ onChangedNodes });
    const source = await store.importSource(admin, {
      name: "Team",
      visibility: "shared",
      content: content(node("Node")),
    });
    const id = store.listNodes(alice)[0]!.id;
    await store.resolveProxyForUser(alice, id);
    await store.updateSource(admin, source.id, { visibility: "private" });
    expect(onChangedNodes).toHaveBeenCalledExactlyOnceWith([id]);
    expect(store.listNodes(alice)).toEqual([]);
    await expect(store.resolveProxyForUser(alice, id)).rejects.toMatchObject({ statusCode: 404 });
    expect(store.listNodes(admin)[0]!.id).toBe(id);
  });
});

describe("very large lists", () => {
  // Reading and matching run on the gateway's only thread: while they do, nobody's page is answered.
  // Comparing every node (or key) with every other took 20 s and more for these.
  const bounded = async (work: () => Promise<unknown> | unknown) => {
    const before = performance.now();
    await work();
    expect(performance.now() - before).toBeLessThan(6_000);
  };

  it.each([
    ["at one address each", (name: string) => node(name, "p", `${name}.example`)],
    ["behind one relay", (name: string) => node(name, "p", "relay.example")],
  ])(
    "takes in and replaces 12,000 nodes %s without a long halt",
    async (_, at) => {
      const { store } = await fixture();
      const list = (tag: string) =>
        content(...Array.from({ length: 12_000 }, (_, index) => at(`${tag}${index}`)));
      let id = "";
      await bounded(async () => {
        const input = { name: "large", visibility: "private" as const, content: list("a") };
        id = (await store.importSource(alice, input)).id;
      });
      await bounded(() => store.updateSource(alice, id, { content: list("b") }));
      expect(store.listNodes(alice)).toHaveLength(12_000);
    },
    120_000,
  );

  it("answers for a mapping of 40,000 keys without a long halt", async () => {
    const { store } = await fixture();
    const keys = Array.from({ length: 40_000 }, (_, index) => `k${index}: 1\n`).join("");
    await bounded(() =>
      expect(
        store.importSource(alice, { name: "keys", visibility: "private", content: keys }),
      ).rejects.toThrow("proxies"),
    );
  }, 120_000);
});

describe("subscription fetch policy", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });
  async function serve(handler: (response: ServerResponse) => void) {
    const hits = { count: 0 };
    const server = createServer((_request, response) => {
      hits.count++;
      handler(response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, hits };
  }

  it.each(["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"])(
    "refuses a subscription on a private host (%s) without contacting it",
    async (host) => {
      const { port, hits } = await serve((response) => response.end(content(node("A"))));
      const { store } = await fixture();
      await expect(
        store.importSource(alice, {
          name: "internal",
          visibility: "private",
          url: `http://${host}:${port}/sub`,
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: "PROXY_SUBSCRIPTION_PRIVATE" });
      expect(hits.count).toBe(0);
    },
  );

  it("caps the subscription body at 2 MB and hides the upstream status", async () => {
    let mode: "large" | "chunked" | "error" | "ok" = "large";
    const { port } = await serve((response) => {
      if (mode === "error") {
        response.statusCode = 418;
        return response.end("teapot");
      }
      if (mode === "ok") return response.end(content(node("Allowed")));
      const chunk = Buffer.alloc(256 * 1024, 0x20);
      if (mode === "large") response.setHeader("content-length", String(chunk.length * 12));
      for (let index = 0; index < 12; index++) response.write(chunk);
      response.end();
    });
    const { store } = await fixture({ allowPrivateSubscriptionTargets: true });
    const url = `http://127.0.0.1:${port}/sub`;
    const input = { name: "local", visibility: "private" as const, url };
    for (const next of ["large", "chunked"] as const) {
      mode = next;
      await expect(store.importSource(alice, input)).rejects.toMatchObject({
        code: "PROXY_SUBSCRIPTION_TOO_LARGE",
      });
    }
    mode = "error";
    const failure = await store.importSource(alice, input).catch((error: Error) => error);
    expect(failure).toMatchObject({ code: "PROXY_SUBSCRIPTION_HTTP" });
    expect((failure as Error).message).not.toContain("418");
    mode = "ok";
    await store.importSource(alice, input);
    expect(store.listNodes(alice).map((item) => item.name)).toEqual(["Allowed"]);
  });
});
