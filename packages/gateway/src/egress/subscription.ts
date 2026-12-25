import type { SkippedProxyNode } from "@mirror/protocol";
import { isScalar, parseDocument, visit } from "yaml";
import type { MihomoProxy, MihomoProxyType } from "./mihomo";

const fields: Record<MihomoProxyType, readonly string[]> = {
  socks5: [
    "username",
    "password",
    "tls",
    "udp",
    "skip-cert-verify",
    "name-cert-verify",
    "fingerprint",
  ],
  http: [
    "username",
    "password",
    "tls",
    "sni",
    "skip-cert-verify",
    "name-cert-verify",
    "fingerprint",
  ],
  ss: ["cipher", "password", "udp", "udp-over-tcp"],
  vmess: [
    "uuid",
    "alterId",
    "cipher",
    "tls",
    "udp",
    "servername",
    "skip-cert-verify",
    "client-fingerprint",
    "alpn",
    "network",
    "ws-opts",
    "grpc-opts",
    "packet-encoding",
  ],
  vless: [
    "uuid",
    "flow",
    "encryption",
    "tls",
    "udp",
    "servername",
    "skip-cert-verify",
    "client-fingerprint",
    "alpn",
    "network",
    "ws-opts",
    "grpc-opts",
    "xhttp-opts",
    "reality-opts",
    "packet-encoding",
  ],
  trojan: [
    "password",
    "udp",
    "sni",
    "skip-cert-verify",
    "client-fingerprint",
    "alpn",
    "network",
    "ws-opts",
    "grpc-opts",
  ],
  hysteria2: ["password", "obfs", "obfs-password", "sni", "skip-cert-verify", "up", "down", "alpn"],
};
const common = new Set(["name", "type", "server", "port", "ip-version"]);

/** A subscription or share link the person supplied is not usable; the message says why. */
export class SubscriptionFormatError extends Error {}

/** Anything else that goes wrong while reading supplied text is still about that text. */
function asFormatError<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof SubscriptionFormatError) throw error;
    throw new SubscriptionFormatError("代理节点格式无效");
  }
}

export interface Subscription {
  /** No two of them have the same name at the same address. */
  nodes: MihomoProxy[];
  /** The ones left out. The person cannot edit a provider's list: one must not cost all others. */
  skipped: SkippedProxyNode[];
}

/** What makes two entries of one list the same node. */
export const nodeAddress = (node: MihomoProxy) => `${node.type}\0${node.server}\0${node.port}`;
export const nodeIdentity = (node: MihomoProxy) => `${nodeAddress(node)}\0${node.name}`;

/**
 * Subscription globals are never imported: no remote rules, listeners, scripts or providers.
 * Refused as a whole only when it is no list of nodes, or has none that can be used.
 */
export function parseSubscription(content: string): Subscription {
  const nodes: MihomoProxy[] = [];
  const skipped: SkippedProxyNode[] = [];
  const listed = new Set<string>();
  asFormatError(() => readEntries(content)).forEach(({ name, read }, index) => {
    try {
      const node = asFormatError(() => validateProxy(read()));
      if (listed.has(nodeIdentity(node)))
        throw new SubscriptionFormatError("和前面的一个节点同名、同服务器");
      listed.add(nodeIdentity(node));
      nodes.push(node);
    } catch (error) {
      skipped.push({ name: name || `第 ${index + 1} 个节点`, reason: (error as Error).message });
    }
  });
  if (!nodes.length)
    throw new SubscriptionFormatError(
      `没有可用的节点。「${skipped[0]!.name}」：${skipped[0]!.reason}`,
    );
  return { nodes, skipped };
}

/** The entries of a list, read one by one, with the names they go by if they cannot be. */
function readEntries(content: string): { name?: string; read(): unknown }[] {
  let text = content.trim();
  if (!text) throw new SubscriptionFormatError("代理源内容不能为空");
  if (/^[A-Za-z0-9+/_=\s-]+$/.test(text)) {
    const decoded = Buffer.from(text.replace(/\s/g, ""), "base64url").toString("utf8").trim();
    if (decoded.includes("://")) text = decoded;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text))
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => ({ name: linkName(line.trim()), read: () => parseShareLink(line.trim()) }));
  let data: { proxies?: unknown } | unknown[];
  try {
    data = readYaml(text);
  } catch {
    throw new SubscriptionFormatError("订阅格式错误；请提供 Mihomo YAML/JSON 或代理分享链接");
  }
  const nodes = Array.isArray(data) ? data : data?.proxies;
  if (!Array.isArray(nodes) || nodes.length === 0)
    throw new SubscriptionFormatError("订阅需要包含 proxies 节点列表");
  return nodes.map((node: { name?: unknown } | null) => ({
    name: typeof node?.name === "string" ? node.name.trim() : undefined,
    read: () => node,
  }));
}

function linkName(link: string): string | undefined {
  try {
    return decodeURIComponent(link.split("#")[1] ?? "");
  } catch {
    return undefined;
  }
}

/** Settings whose value is a text even when it is written like a number, as many lists do. */
const texts = new Set<unknown>(["name", "username", "password", "obfs-password", "short-id"]);

/** YAML (and so JSON) without aliases or keys given twice. */
function readYaml(text: string) {
  // The library compares every key with every other one of its mapping: minutes for a large file.
  const document = parseDocument(text, { uniqueKeys: false });
  if (document.errors[0]) throw document.errors[0];
  visit(document, {
    Map(_, { items }) {
      const keys = items.map(({ key }) => (isScalar(key) ? key.value : key));
      if (new Set(keys).size < keys.length) throw new Error("a key is given twice");
    },
    Pair(_, { key, value }) {
      if (isScalar(key) && texts.has(key.value) && isScalar(value))
        if (typeof value.value === "number") value.value = value.source;
    },
  });
  return document.toJS({ maxAliasCount: 0 });
}

export function validateProxy(value: unknown): MihomoProxy {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SubscriptionFormatError("代理节点必须是对象");
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string" || !Object.hasOwn(fields, node.type))
    throw new SubscriptionFormatError(
      "不支持的代理类型；支持 socks5、http、ss、vmess、vless、trojan、hysteria2",
    );
  const type = node.type as MihomoProxyType;
  if (
    typeof node.server !== "string" ||
    !node.server.trim() ||
    !Number.isInteger(node.port) ||
    Number(node.port) < 1 ||
    Number(node.port) > 65535
  )
    throw new SubscriptionFormatError("代理节点需要有效的服务器和端口");
  if (typeof node.name !== "string" || !node.name.trim())
    throw new SubscriptionFormatError("代理节点需要名称");
  for (const key of Object.keys(node))
    if (!common.has(key) && !fields[type].includes(key))
      throw new SubscriptionFormatError(`代理类型 ${type} 不支持参数 ${key}`);
  if (["vmess", "vless"].includes(type) && typeof node.uuid !== "string")
    throw new SubscriptionFormatError(`${type} 节点需要 UUID`);
  if (["ss", "trojan", "hysteria2"].includes(type) && typeof node.password !== "string")
    throw new SubscriptionFormatError(`${type} 节点需要密码`);
  if (type === "ss" && typeof node.cipher !== "string")
    throw new SubscriptionFormatError("Shadowsocks 节点需要 cipher");
  if (node.network !== undefined && !["tcp", "ws", "grpc", "xhttp"].includes(String(node.network)))
    throw new SubscriptionFormatError("只支持 tcp、ws、grpc、xhttp 传输");
  // Nested transport options are data only. File paths and outbound chains are intentionally absent.
  for (const [key, allowed] of Object.entries({
    "ws-opts": ["path", "headers", "max-early-data", "early-data-header-name"],
    "grpc-opts": ["grpc-service-name"],
    "reality-opts": ["public-key", "short-id", "support-x25519mlkem768", "mldsa65-verify"],
    "xhttp-opts": [
      "path",
      "host",
      "mode",
      "headers",
      "no-grpc-header",
      "x-padding-bytes",
      "sc-max-each-post-bytes",
      "sc-min-posts-interval-ms",
      "sc-stream-up-server-secs",
    ],
  })) {
    if (node[key] === undefined) continue;
    const options = node[key];
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new SubscriptionFormatError(`${key} 必须是对象`);
    for (const field of Object.keys(options))
      if (!allowed.includes(field)) throw new SubscriptionFormatError(`${key} 不支持参数 ${field}`);
  }
  return structuredClone(node) as MihomoProxy;
}

/**
 * ss://<credentials>@server:port, with "method:password" as base64 or percent-encoded, or the older
 * form with all of "method:password@server:port" in the base64.
 */
function parseShadowsocksLink(text: string): Record<string, unknown> {
  const [body = "", fragment = ""] = text.slice(5).split("#");
  const whole = body.includes("@") ? body : decodeBase64(body);
  const at = whole === body ? whole.indexOf("@") : whole.lastIndexOf("@");
  // Not left to URL: it writes the "=" that ends the base64 as "%3D", which reads as more base64.
  const uri = new URL(`ss://${whole.slice(at + 1)}`);
  if (uri.search) throw new SubscriptionFormatError("Shadowsocks 插件参数暂不支持");
  let credentials = whole.slice(0, at);
  if (whole === body) {
    credentials = decodeURIComponent(credentials);
    if (!credentials.includes(":")) credentials = decodeBase64(credentials);
  }
  const split = credentials.indexOf(":");
  if (split < 1) throw new SubscriptionFormatError("Shadowsocks 分享链接需要加密方式和密码");
  return {
    name: decodeURIComponent(fragment) || "Shadowsocks",
    type: "ss",
    server: uri.hostname.replace(/^\[|\]$/g, ""),
    port: Number(uri.port),
    cipher: credentials.slice(0, split),
    password: credentials.slice(split + 1),
    udp: true,
  };
}

/** Text in base64 of either alphabet, padded or not. Buffer alone skips what is not base64. */
function decodeBase64(value: string): string {
  try {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) throw new Error("not base64");
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64url"));
  } catch {
    throw new SubscriptionFormatError("Shadowsocks 分享链接需要有效的 base64");
  }
}

function parseShareLink(text: string): Record<string, unknown> {
  if (text.startsWith("vmess://")) {
    let v: Record<string, string>;
    try {
      v = JSON.parse(Buffer.from(text.slice(8), "base64url").toString("utf8"));
    } catch {
      throw new SubscriptionFormatError("VMess 分享链接需要有效的 base64 JSON");
    }
    if (v.type && v.type !== "none")
      throw new SubscriptionFormatError("VMess 分享链接不支持伪装头");
    if (v.net && !["tcp", "ws", "grpc"].includes(v.net))
      throw new SubscriptionFormatError("不支持的 VMess 传输");
    const result: Record<string, unknown> = {
      name: v.ps || "VMess",
      type: "vmess",
      server: v.add,
      port: Number(v.port),
      uuid: v.id,
      alterId: Number(v.aid || 0),
      cipher: v.scy || "auto",
      udp: true,
      tls: v.tls === "tls",
    };
    if (v.sni) result.servername = v.sni;
    if (v.fp) result["client-fingerprint"] = v.fp;
    if (v.alpn) result.alpn = v.alpn.split(",");
    if (v.allowInsecure === "1" || v.allowInsecure === "true") result["skip-cert-verify"] = true;
    if (v.net === "ws") {
      result.network = "ws";
      result["ws-opts"] = { path: v.path || "/", ...(v.host ? { headers: { Host: v.host } } : {}) };
    }
    if (v.net === "grpc") {
      result.network = "grpc";
      result["grpc-opts"] = { "grpc-service-name": v.path || "" };
    }
    return result;
  }
  if (text.startsWith("ss://")) return parseShadowsocksLink(text);
  const uri = new URL(text);
  const type = uri.protocol.slice(0, -1);
  const name = decodeURIComponent(uri.hash.slice(1)) || uri.hostname;
  const base = {
    name,
    server: uri.hostname.replace(/^\[|\]$/g, ""),
    port: Number(
      uri.port ||
        (type === "https"
          ? 443
          : type === "http"
            ? 80
            : ["hy2", "hysteria2"].includes(type)
              ? 443
              : 0),
    ),
  };
  if (["socks", "socks5", "http", "https"].includes(type)) {
    if (uri.search) throw new SubscriptionFormatError("SOCKS/HTTP 分享链接不支持查询参数");
    return {
      ...base,
      type: type.startsWith("socks") ? "socks5" : "http",
      ...(uri.username ? { username: decodeURIComponent(uri.username) } : {}),
      ...(uri.password ? { password: decodeURIComponent(uri.password) } : {}),
      ...(type === "https" ? { tls: true } : {}),
      ...(type.startsWith("socks") ? { udp: true } : {}),
    };
  }
  if (!["hy2", "hysteria2", "vless", "trojan"].includes(type))
    throw new SubscriptionFormatError("不支持的代理分享链接");
  const p = uri.searchParams;
  const supported = new Set([
    "type",
    "security",
    "sni",
    "peer",
    "fp",
    "alpn",
    "flow",
    "encryption",
    "pbk",
    "sid",
    "pqv",
    "path",
    "host",
    "serviceName",
    "mode",
    "obfs",
    "obfs-password",
    "insecure",
    "allowInsecure",
  ]);
  for (const [key, value] of p)
    if (!supported.has(key) && value && !(key === "headerType" && value === "none"))
      throw new SubscriptionFormatError(`分享链接不支持参数 ${key}`);
  if (["hy2", "hysteria2"].includes(type))
    return {
      ...base,
      type: "hysteria2",
      password: decodeURIComponent([uri.username, uri.password].filter(Boolean).join(":")),
      ...(p.get("sni") ? { sni: p.get("sni") } : {}),
      ...(p.get("obfs") ? { obfs: p.get("obfs"), "obfs-password": p.get("obfs-password") } : {}),
      ...(p.get("insecure") === "1" ? { "skip-cert-verify": true } : {}),
    };
  const result: Record<string, unknown> = {
    ...base,
    type,
    udp: true,
    ...(type === "vless"
      ? { uuid: decodeURIComponent(uri.username), encryption: p.get("encryption") || "none" }
      : { password: decodeURIComponent(uri.username) }),
  };
  const security = p.get("security") || (type === "trojan" ? "tls" : "none");
  if (!["none", "tls", "reality"].includes(security))
    throw new SubscriptionFormatError("不支持的传输加密");
  if (security !== "none" && type !== "trojan") result.tls = true;
  const servername = p.get("sni") || p.get("peer");
  if (servername) result[type === "trojan" ? "sni" : "servername"] = servername;
  if (p.get("fp")) result["client-fingerprint"] = p.get("fp");
  if (p.get("alpn")) result.alpn = p.get("alpn")!.split(",");
  if (p.get("flow")) result.flow = p.get("flow");
  if (p.get("insecure") === "1" || p.get("allowInsecure") === "1")
    result["skip-cert-verify"] = true;
  if (security === "reality")
    result["reality-opts"] = {
      "public-key": p.get("pbk"),
      "short-id": p.get("sid") || "",
      ...(p.get("pqv") ? { "mldsa65-verify": p.get("pqv") } : {}),
    };
  const network = p.get("type") || "tcp";
  if (network !== "tcp") result.network = network;
  if (network === "ws")
    result["ws-opts"] = {
      path: p.get("path") || "/",
      ...(p.get("host") ? { headers: { Host: p.get("host") } } : {}),
    };
  if (network === "grpc") result["grpc-opts"] = { "grpc-service-name": p.get("serviceName") || "" };
  if (network === "xhttp")
    result["xhttp-opts"] = {
      path: p.get("path") || "/",
      ...(p.get("host") ? { host: p.get("host") } : {}),
      mode: p.get("mode") || "auto",
    };
  return result;
}
