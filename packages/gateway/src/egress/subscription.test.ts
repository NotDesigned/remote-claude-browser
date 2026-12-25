import { describe, expect, it } from "vitest";
import { createMihomoConfig } from "./mihomo";
import { parseSubscription } from "./subscription";

const uuid = "11111111-1111-4111-8111-111111111111";
/** A share link imports as a one-node subscription. */
const shareLink = (link: string) => parseSubscription(link).nodes[0];
describe("Mihomo subscription import", () => {
  it("imports only nodes from YAML and never imports a source's routes or listeners", () => {
    const {
      nodes: [node],
    } = parseSubscription(
      "proxies:\n  - name: Private\n    type: socks5\n    server: proxy.example\n    port: 1080\n    udp: true\nlisteners:\n  - port: 9999\nrules: [MATCH,DIRECT]\n",
    );
    const config = createMihomoConfig(node!, {
      tun: true,
      listenAddress: "10.253.0.2",
      port: 8780,
    });
    expect(config.proxies[0]).toMatchObject({ name: "EXIT", type: "socks5" });
    expect(config.rules.at(-1)).toBe("MATCH,EXIT");
    expect(config.tun["auto-route"]).toBe(false);
    expect(config.dns.nameserver).toEqual(["https://1.1.1.1/dns-query#EXIT"]);
    expect(config.dns["proxy-server-nameserver"]).toEqual(["1.1.1.1"]);
    expect(config).not.toHaveProperty("listeners");
    expect(() => parseSubscription("proxies: [{name: secret-password, type: [}")).toThrow(
      "订阅格式错误",
    );
  });
  it("parses SOCKS/HTTP, Shadowsocks, VMess and VLESS/Trojan/Hysteria2 links", () => {
    expect(shareLink("https://user:password@proxy.example:443#TLS")).toMatchObject({
      type: "http",
      tls: true,
      username: "user",
      password: "password",
    });
    expect(shareLink("socks5://user:password@proxy.example:1080#SOCKS")).toMatchObject({
      type: "socks5",
      udp: true,
    });
    expect(
      shareLink(
        `ss://${Buffer.from("aes-128-gcm:password").toString("base64url")}@proxy.example:443#SS`,
      ),
    ).toMatchObject({ type: "ss", cipher: "aes-128-gcm", password: "password" });
    expect(
      shareLink(
        `vmess://${Buffer.from(JSON.stringify({ ps: "VMess", add: "proxy.example", port: 443, id: uuid, aid: 0, net: "ws", path: "/websocket", host: "cdn.example", tls: "tls" })).toString("base64url")}`,
      ),
    ).toMatchObject({
      type: "vmess",
      tls: true,
      network: "ws",
      "ws-opts": { path: "/websocket", headers: { Host: "cdn.example" } },
    });
    expect(
      shareLink(
        `vless://${uuid}@proxy.example:443?security=reality&sni=example.com&pbk=key&sid=aa&type=xhttp&path=%2Fgate&encryption=none#VLESS`,
      ),
    ).toMatchObject({
      type: "vless",
      tls: true,
      network: "xhttp",
      "xhttp-opts": { path: "/gate" },
      "reality-opts": { "public-key": "key", "short-id": "aa" },
    });
    expect(shareLink("trojan://password@proxy.example:443?sni=example.com#TLS")).toMatchObject({
      type: "trojan",
      password: "password",
    });
    expect(
      shareLink("hy2://password@proxy.example:443?obfs=salamander&obfs-password=hidden#QUIC"),
    ).toMatchObject({ type: "hysteria2", password: "password", obfs: "salamander" });
    expect(
      parseSubscription(
        Buffer.from("socks5://proxy.example:1080#One\nhttp://proxy.example:8080#Two").toString(
          "base64",
        ),
      ).nodes,
    ).toHaveLength(2);
  });
  it("reads Shadowsocks links as the tools write them, and refuses unreadable ones", () => {
    const link = (credentials: string) => shareLink(`ss://${credentials}@proxy.example:443#SS`);
    // Ordinary base64 of other lengths ends in padding, and may hold "+" and "/".
    for (const password of ["passwor", "password", "password1", "ÿþ~~??ÿÿ", "a:b@c%41"])
      for (const encoding of ["base64", "base64url"] as const)
        expect(
          link(Buffer.from(`aes-128-gcm:${password}`).toString(encoding)),
          `${password} as ${encoding}`,
        ).toMatchObject({ cipher: "aes-128-gcm", password });
    expect(link("2022-blake3-aes-128-gcm:a%2Fb%2Bc%3D%3D")).toMatchObject({
      cipher: "2022-blake3-aes-128-gcm",
      password: "a/b+c==",
    });
    const whole = "aes-128-gcm:pa/ss?w#o@rd%41=@proxy.example:443";
    expect(shareLink(`ss://${Buffer.from(whole).toString("base64")}#SS`)).toMatchObject({
      name: "SS",
      server: "proxy.example",
      port: 443,
      password: "pa/ss?w#o@rd%41=",
    });
    for (const broken of ["bm9jb2xvbg==", "YWVzOv/+", "not-base64!"])
      expect(() => link(broken), broken).toThrow("Shadowsocks");
  });
  it("refuses a setting given twice", () => {
    const twice =
      "{name: A, type: http, server: a.example, port: 80, password: one, password: two}";
    expect(() => parseSubscription(`proxies:\n  - ${twice}\n`)).toThrow("订阅格式错误");
  });
  it("leaves out only the nodes it cannot use, and says which and why", () => {
    const yaml = `proxies:
  - {name: A, type: ss, server: a.example, port: 443, cipher: aes-128-gcm, password: secret}
  - {name: New, type: tuic, server: b.example, port: 443}
  - {type: http, server: c.example, port: 80}
  - {name: B, type: http, server: d.example, port: 80, tfo: true}
  - {name: C, type: http, server: e.example, port: 80}
  - {name: C, type: http, server: e.example, port: 80, password: other}
`;
    const { nodes, skipped } = parseSubscription(yaml);
    expect(nodes.map(({ name }) => name)).toEqual(["A", "C"]);
    expect(nodes[1]).not.toHaveProperty("password");
    expect(skipped).toEqual([
      { name: "New", reason: expect.stringContaining("不支持的代理类型") },
      { name: "第 3 个节点", reason: "代理节点需要名称" },
      { name: "B", reason: "代理类型 http 不支持参数 tfo" },
      { name: "C", reason: "和前面的一个节点同名、同服务器" },
    ]);

    const links = parseSubscription(
      `socks5://a.example:1080#One\ntuic://b.example:443#Two\n\nvless://${uuid}@c.example:443?spx=%2F#Three\n`,
    );
    expect(links.nodes.map(({ name }) => name)).toEqual(["One"]);
    expect(links.skipped).toEqual([
      { name: "Two", reason: "不支持的代理分享链接" },
      { name: "Three", reason: "分享链接不支持参数 spx" },
    ]);
    // Whatever comes first in the list.
    expect(parseSubscription("tuic://b.example:443?x=1\nsocks5://a.example:1080").skipped).toEqual([
      { name: "第 1 个节点", reason: "不支持的代理分享链接" },
    ]);
  });
  it("accepts settings that say nothing, and numbers where a text is meant", () => {
    expect(
      shareLink(`vless://${uuid}@proxy.example:443?type=tcp&headerType=none&spx=#Plain`),
    ).toMatchObject({ name: "Plain", type: "vless" });
    expect(() => shareLink(`vless://${uuid}@proxy.example:443?headerType=http`)).toThrow(
      "headerType",
    );
    const { nodes } = parseSubscription(`proxies:
  - {name: 001, type: ss, server: a.example, port: 443, cipher: aes-128-gcm, password: 12345678}
  - name: Reality
    type: vless
    server: b.example
    port: 443
    uuid: ${uuid}
    reality-opts: {public-key: key, short-id: 0123456789012345678901}
  - {name: Exp, type: trojan, server: c.example, port: 0x50, password: 1e5}
`);
    expect(nodes).toMatchObject([
      { name: "001", port: 443, password: "12345678" },
      { "reality-opts": { "short-id": "0123456789012345678901" } },
      { port: 80, password: "1e5" },
    ]);
  });
  it("rejects unsupported behavior instead of silently discarding its settings", () => {
    expect(() => shareLink(`vless://${uuid}@proxy.example:443?spx=%2Fcamouflage`)).toThrow("spx");
    expect(() =>
      shareLink("ss://YWVzLTEyOC1nY206cGFzc3dvcmQ@proxy.example:443?plugin=obfs-local"),
    ).toThrow("插件");
    expect(() =>
      parseSubscription(JSON.stringify({ proxies: [{ name: "direct", type: "direct" }] })),
    ).toThrow("不支持的代理类型");
    expect(() =>
      parseSubscription(
        JSON.stringify({
          proxies: [
            {
              name: "file",
              type: "http",
              server: "example.com",
              port: 443,
              "private-key": "/etc/secret",
            },
          ],
        }),
      ),
    ).toThrow("private-key");
  });
});
