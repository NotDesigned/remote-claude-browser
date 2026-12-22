import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import type { FrontendUser } from "../auth/users";
import type { MihomoProxy } from "./mihomo";
import { parseSubscription } from "./subscription";
import { createPublicOnlyAgent } from "../net/public-target";

export class ProxyCatalogError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export type ProxyVisibility = "shared" | "private";
export interface ProxySourceInfo {
  id: string;
  name: string;
  visibility: ProxyVisibility;
  ownerId: string;
  ownerName: string | null;
  nodeCount: number;
  subscription: boolean;
  canManage: boolean;
  updatedAt: number;
}
export interface ProxyNodeInfo {
  id: string;
  sourceId: string;
  name: string;
  type: MihomoProxy["type"];
  visibility: ProxyVisibility;
  ownerId: string;
}
interface ProxyNode {
  id: string;
  config: MihomoProxy;
}
interface ProxySource {
  id: string;
  name: string;
  visibility: ProxyVisibility;
  ownerId: string;
  url?: string;
  nodes: ProxyNode[];
  updatedAt: number;
}
export interface ProxySourceInput {
  name: string;
  visibility: ProxyVisibility;
  content?: string;
  url?: string;
}
export interface ProxySourceUpdate {
  name?: string;
  visibility?: ProxyVisibility;
  content?: string;
  url?: string;
}
export interface ResolvedProxy {
  id: string;
  name: string;
  url: string;
}
export interface ProxySourceUsage {
  profiles: number;
  credentials: number;
}
/** Nodes in use that a new version of their source no longer has, and what was bound to them. */
export interface LostNodes extends ProxySourceUsage {
  /** Their names. */
  nodes: string[];
}
/** A changed source, with the nodes in use it lost, if any. */
export type ProxySourceChange = ProxySourceInfo & { lost?: LostNodes };
export interface ProxyCatalogOptions {
  file: string;
  usernameFor(id: string): string | undefined;
  usageForNodes(ids: string[]): ProxySourceUsage;
  endpointForNode(id: string, node: MihomoProxy, user: FrontendUser): Promise<string>;
  onRemovedNodes?(ids: string[]): Promise<void>;
  onChangedNodes?(ids: string[]): Promise<void>;
  /** Test seam. When set, the public-address policy below is the fetcher's responsibility. */
  fetcher?: typeof fetch;
  /** MIRROR_PROXY_SUBSCRIPTION_ALLOW_PRIVATE: let subscriptions reach private/reserved hosts. */
  allowPrivateSubscriptionTargets?: boolean;
}

export const MAX_SUBSCRIPTION_BYTES = 2 * 1024 * 1024;

class SubscriptionTooLargeError extends Error {}

async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new SubscriptionTooLargeError();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new SubscriptionTooLargeError();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type ProxyCatalog = Awaited<ReturnType<typeof createProxyCatalog>>;

export async function createProxyCatalog(options: ProxyCatalogOptions) {
  let sources: ProxySource[];
  try {
    sources = JSON.parse(await readFile(options.file, "utf8")).sources;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    sources = [];
  }
  let tail = Promise.resolve();
  // Any signed-in user can make the gateway fetch a subscription, so by default only public
  // addresses are reachable, pinned at connect time against DNS rebinding.
  const subscriptionAgent = options.fetcher
    ? undefined
    : options.allowPrivateSubscriptionTargets
      ? new Agent()
      : createPublicOnlyAgent();
  const subscriptionFetch: typeof fetch =
    options.fetcher ??
    ((input, init) =>
      undiciFetch(input as string, {
        ...(init as UndiciRequestInit),
        dispatcher: subscriptionAgent,
      }) as unknown as Promise<Response>);
  const enabled = (user: FrontendUser) => {
    if (!user.enabled) throw new ProxyCatalogError(403, "USER_DISABLED", "这个用户已停用");
  };
  const visible = (user: FrontendUser, source: ProxySource) =>
    source.visibility === "shared" || source.ownerId === user.id || user.role === "admin";
  const managed = (user: FrontendUser, source: ProxySource) =>
    user.role === "admin" || (source.visibility === "private" && source.ownerId === user.id);
  const sourceFor = (user: FrontendUser, id: string, write = false) => {
    enabled(user);
    const source = sources.find((item) => item.id === id);
    if (!source || !visible(user, source))
      throw new ProxyCatalogError(404, "PROXY_SOURCE_UNKNOWN", "没有这个代理源");
    if (write && !managed(user, source))
      throw new ProxyCatalogError(403, "PROXY_SOURCE_FORBIDDEN", "无权管理这个代理源");
    return source;
  };
  const info = (user: FrontendUser, source: ProxySource): ProxySourceInfo => ({
    id: source.id,
    name: source.name,
    visibility: source.visibility,
    ownerId: source.ownerId,
    ownerName: options.usernameFor(source.ownerId) ?? null,
    nodeCount: source.nodes.length,
    subscription: !!source.url,
    canManage: managed(user, source),
    updatedAt: source.updatedAt,
  });
  /** Changes the saved sources, one change at a time: `operation` must not wait for anything. */
  const save = <T>(operation: () => { next: ProxySource[]; result: T }): Promise<T> => {
    const result = tail.then(async () => {
      const { next, result } = operation();
      await mkdir(dirname(options.file), { recursive: true, mode: 0o700 });
      await writeFile(options.file + ".next", JSON.stringify({ version: 1, sources: next }), {
        mode: 0o600,
      });
      await rename(options.file + ".next", options.file);
      const replacements = new Map(
        next.flatMap((source) => source.nodes).map((node) => [node.id, node]),
      );
      const removed = sources
        .flatMap((source) => source.nodes)
        .filter((node) => !replacements.has(node.id))
        .map((node) => node.id);
      const changedVisibility = new Set(
        sources
          .filter((source) => {
            const replacement = next.find((item) => item.id === source.id);
            return replacement && replacement.visibility !== source.visibility;
          })
          .flatMap((source) => source.nodes.map((node) => node.id)),
      );
      const changed = sources
        .flatMap((source) => source.nodes)
        .filter((node) => {
          const replacement = replacements.get(node.id);
          const { name: _oldName, ...oldConfig } = node.config;
          const { name: _newName, ...newConfig } = replacement?.config ?? {};
          return (
            replacement &&
            (changedVisibility.has(node.id) || canonical(newConfig) !== canonical(oldConfig))
          );
        })
        .map((node) => node.id);
      sources = next;
      // The new list is saved: trouble with the removed nodes must not leave the changed ones on
      // their old configuration.
      try {
        if (removed.length) await options.onRemovedNodes?.(removed);
      } finally {
        if (changed.length) await options.onChangedNodes?.(changed);
      }
      return result;
    });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  /** The answer for a source changed from `before` to `after`. Counted now, while still bound. */
  const changeOf = (
    user: FrontendUser,
    before: ProxySource,
    after: ProxySource,
  ): ProxySourceChange => {
    const kept = new Set(after.nodes.map((node) => node.id));
    const gone = before.nodes.filter((node) => !kept.has(node.id));
    const inUse = gone.filter((node) => {
      const usage = options.usageForNodes([node.id]);
      return usage.profiles + usage.credentials > 0;
    });
    if (!inUse.length) return info(user, after);
    const lost: LostNodes = {
      nodes: inUse.map((node) => node.config.name),
      ...options.usageForNodes(inUse.map((node) => node.id)),
    };
    return { ...info(user, after), lost };
  };
  const loadSubscription = async (value: string) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ProxyCatalogError(400, "PROXY_SOURCE_URL", "订阅地址需要 HTTP 或 HTTPS");
    }
    if (!["http:", "https:"].includes(url.protocol))
      throw new ProxyCatalogError(400, "PROXY_SOURCE_URL", "订阅地址需要 HTTP 或 HTTPS");
    let response: Response;
    const signal = AbortSignal.timeout(20_000);
    try {
      response = await subscriptionFetch(url.href, { signal, redirect: "error" });
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } };
      const code = failure.cause?.code ?? failure.code;
      if (code === "EPRIVATETARGET")
        throw new ProxyCatalogError(
          400,
          "PROXY_SUBSCRIPTION_PRIVATE",
          "订阅地址指向内网或保留地址，已拒绝",
        );
      if (code === "ENOTFOUND" || code === "EAI_AGAIN")
        throw new ProxyCatalogError(
          502,
          "PROXY_SUBSCRIPTION_DNS",
          "订阅域名解析失败，请检查部署网络的 DNS",
        );
      throw new ProxyCatalogError(502, "PROXY_SUBSCRIPTION_NETWORK", "无法读取订阅地址");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProxyCatalogError(502, "PROXY_SUBSCRIPTION_HTTP", "订阅地址没有返回可用内容");
    }
    let text: string;
    try {
      text = await readBounded(response, MAX_SUBSCRIPTION_BYTES);
    } catch (error) {
      if (error instanceof SubscriptionTooLargeError)
        throw new ProxyCatalogError(
          502,
          "PROXY_SUBSCRIPTION_TOO_LARGE",
          `订阅内容超过 ${MAX_SUBSCRIPTION_BYTES / 1024 / 1024} MB`,
        );
      throw new ProxyCatalogError(502, "PROXY_SUBSCRIPTION_NETWORK", "无法读取订阅地址");
    }
    return parseSubscription(text);
  };
  /** Saves what `revise` makes of a source, with these nodes when they were read anew. */
  const replaceSource = (
    user: FrontendUser,
    id: string,
    revise: (current: ProxySource) => ProxySource,
    proxies: MihomoProxy[] | undefined,
  ): Promise<ProxySourceChange> =>
    save(() => {
      const current = sourceFor(user, id, true);
      const source = {
        ...revise(current),
        ...(proxies ? { nodes: matchNodes(id, current.nodes, proxies) } : {}),
        updatedAt: Date.now(),
      };
      return {
        next: sources.map((item) => (item.id === id ? source : item)),
        result: changeOf(user, current, source),
      };
    });
  const nodeFor = (user: FrontendUser, id: string) => {
    enabled(user);
    for (const source of sources) {
      const node = source.nodes.find((item) => item.id === id);
      if (node && visible(user, source)) return node;
    }
    throw new ProxyCatalogError(404, "PROXY_UNKNOWN", "代理节点已移除或不属于当前用户");
  };
  return {
    sourceUsage(user: FrontendUser, id: string): ProxySourceUsage {
      const source = sourceFor(user, id, true);
      return options.usageForNodes(source.nodes.map((node) => node.id));
    },
    listSources(user: FrontendUser): ProxySourceInfo[] {
      enabled(user);
      return sources.filter((source) => visible(user, source)).map((source) => info(user, source));
    },
    listNodes(user: FrontendUser): ProxyNodeInfo[] {
      enabled(user);
      return sources
        .filter((source) => visible(user, source))
        .flatMap((source) =>
          source.nodes.map((node) => ({
            id: node.id,
            sourceId: source.id,
            name: node.config.name,
            type: node.config.type,
            visibility: source.visibility,
            ownerId: source.ownerId,
          })),
        );
    },
    async importSource(user: FrontendUser, input: ProxySourceInput): Promise<ProxySourceInfo> {
      enabled(user);
      checkSourceInput(user, input);
      if ((input.content === undefined) === (input.url === undefined))
        throw new ProxyCatalogError(
          400,
          "PROXY_SOURCE_CONTENT",
          "请提供订阅地址或节点内容其中一项",
        );
      const proxies =
        input.url === undefined
          ? parseSubscription(input.content!)
          : await loadSubscription(input.url);
      return save(() => {
        const id = `source-${randomUUID()}`;
        const source: ProxySource = {
          id,
          name: input.name.trim(),
          visibility: input.visibility,
          ownerId: user.id,
          ...(input.url === undefined ? {} : { url: input.url }),
          nodes: matchNodes(id, [], proxies),
          updatedAt: Date.now(),
        };
        return { next: [...sources, source], result: info(user, source) };
      });
    },
    async updateSource(
      user: FrontendUser,
      id: string,
      input: ProxySourceUpdate,
    ): Promise<ProxySourceChange> {
      const revise = (current: ProxySource): ProxySource => {
        const source = {
          ...current,
          name: input.name ?? current.name,
          visibility: input.visibility ?? current.visibility,
          ...(input.url === undefined ? {} : { url: input.url }),
        };
        checkSourceInput(user, source);
        return { ...source, name: source.name.trim() };
      };
      // Refused before anything is read, and checked again when the change is saved.
      const current = sourceFor(user, id, true);
      if (input.content !== undefined && input.url !== undefined)
        throw new ProxyCatalogError(
          400,
          "PROXY_SOURCE_CONTENT",
          "请提供订阅地址或节点内容其中一项",
        );
      revise(current);
      const proxies =
        input.url !== undefined
          ? await loadSubscription(input.url)
          : input.content !== undefined
            ? parseSubscription(input.content)
            : undefined;
      return replaceSource(user, id, revise, proxies);
    },
    async refreshSource(user: FrontendUser, id: string): Promise<ProxySourceChange> {
      const { url } = sourceFor(user, id, true);
      if (!url)
        throw new ProxyCatalogError(400, "PROXY_SOURCE_LOCAL", "手动导入的代理源没有订阅地址");
      const proxies = await loadSubscription(url);
      return replaceSource(
        user,
        id,
        (current) => {
          if (current.url !== url)
            throw new ProxyCatalogError(
              409,
              "PROXY_SOURCE_CHANGED",
              "订阅地址在读取期间已变化，请重新刷新",
            );
          return current;
        },
        proxies,
      );
    },
    removeSource(user: FrontendUser, id: string): Promise<void> {
      return save(() => {
        sourceFor(user, id, true);
        return { next: sources.filter((source) => source.id !== id), result: undefined };
      });
    },
    removePrivateSources(userId: string): Promise<void> {
      return save(() => ({
        next: sources.filter(
          (source) => source.ownerId !== userId || source.visibility === "shared",
        ),
        result: undefined,
      }));
    },
    getNodeConfig(user: FrontendUser, id: string): MihomoProxy {
      return structuredClone(nodeFor(user, id).config);
    },
    async resolveProxyForUser(user: FrontendUser, id: string): Promise<ResolvedProxy> {
      const node = nodeFor(user, id);
      return {
        id,
        name: node.config.name,
        url: await options.endpointForNode(id, structuredClone(node.config), user),
      };
    },
  };
}

function checkSourceInput(
  user: FrontendUser,
  input: { name: string; visibility: ProxyVisibility },
) {
  if (typeof input.name !== "string" || !input.name.trim() || [...input.name.trim()].length > 80)
    throw new ProxyCatalogError(400, "PROXY_SOURCE_NAME", "代理源名称需要 1 到 80 个字");
  if (!["shared", "private"].includes(input.visibility))
    throw new ProxyCatalogError(400, "PROXY_SOURCE_VISIBILITY", "代理源需要选择共享或私有");
  if (input.visibility === "shared" && user.role !== "admin")
    throw new ProxyCatalogError(403, "PROXY_SOURCE_SHARED", "只有管理员可以管理共享代理源");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function endpoint(node: MihomoProxy) {
  return `${node.type}\0${node.server}\0${node.port}`;
}
/**
 * Gives each node of a new subscription the ID it had before, so that the profiles and CPA
 * credentials bound to it keep it. A node is the same one when it has the same address (type,
 * server and port), preferring the same name; or, when its address changed (a server moved, a port
 * went behind a shared listener), when it alone has that name on both sides. Anything else is a
 * new node with an ID of its own.
 */
function matchNodes(sourceId: string, before: ProxyNode[], proxies: MihomoProxy[]): ProxyNode[] {
  const used = new Set<string>();
  const byAddress = proxies.map((config) => {
    const candidates = before.filter(
      (node) => !used.has(node.id) && endpoint(node.config) === endpoint(config),
    );
    const old =
      candidates.find((node) => node.config.name === config.name) ??
      (candidates.length === 1 &&
      proxies.filter((node) => endpoint(node) === endpoint(config)).length === 1
        ? candidates[0]
        : undefined);
    if (old) used.add(old.id);
    return old;
  });
  const ids = new Set<string>();
  return proxies.map((config, index) => {
    let old = byAddress[index];
    if (!old && proxies.filter((node) => node.name === config.name).length === 1) {
      const named = before.filter((node) => !used.has(node.id) && node.config.name === config.name);
      if (named.length === 1) {
        old = named[0]!;
        used.add(old.id);
      }
    }
    const id =
      old?.id ??
      `proxy-${createHash("sha256")
        .update(`${sourceId}\0${endpoint(config)}\0${config.name}`)
        .digest("hex")
        .slice(0, 24)}`;
    if (ids.has(id))
      throw new ProxyCatalogError(
        400,
        "PROXY_NODE_DUPLICATE",
        "同一代理源不能包含同名且服务器相同的重复节点",
      );
    ids.add(id);
    return { id, config };
  });
}
