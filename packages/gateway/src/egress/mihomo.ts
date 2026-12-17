/**
 * Fixed Mihomo configuration: only node settings come from a subscription. The binary is pinned in
 * deploy/fetch-mihomo.mjs.
 */

export type MihomoProxyType = "socks5" | "http" | "ss" | "vmess" | "vless" | "trojan" | "hysteria2";
export interface MihomoProxy extends Record<string, unknown> {
  name: string;
  type: MihomoProxyType;
  server: string;
  port: number;
}

/**
 * SO_MARK on Mihomo's own outbound sockets in a profile namespace. deploy/profile-network.sh routes
 * marked traffic by the main table, so the rules that steer reverse-path lookups into the TUN
 * cannot catch Mihomo's own connections. Keep the two in step.
 */
export const MIHOMO_ROUTING_MARK = 0x5242;

export interface MihomoConfigOptions {
  tun: boolean;
  listenAddress: string;
  port: number;
  dnsPort?: number;
  device?: string;
  bootstrapDns?: string;
  tunAddress?: string;
  block?: string[];
}

export function createMihomoConfig(node: MihomoProxy, options: MihomoConfigOptions) {
  const bootstrap = options.bootstrapDns ?? "1.1.1.1";
  return {
    "mixed-port": options.port,
    "bind-address": options.listenAddress,
    "allow-lan": options.listenAddress !== "127.0.0.1",
    // The proxy server can be reachable only over IPv6. Browser DNS remains IPv4-only;
    // the namespace firewall separately prevents the browser from using the upstream link.
    ipv6: true,
    mode: "rule",
    "log-level": "silent",
    "find-process-mode": "off",
    "geodata-mode": false,
    "geo-auto-update": false,
    ...(options.tun ? { "routing-mark": MIHOMO_ROUTING_MARK } : {}),
    profile: { "store-selected": false, "store-fake-ip": false },
    dns: {
      enable: true,
      listen: `127.0.0.1:${options.dnsPort ?? 1053}`,
      ipv6: false,
      "enhanced-mode": "redir-host",
      "use-hosts": false,
      "use-system-hosts": false,
      "default-nameserver": [bootstrap],
      "proxy-server-nameserver": [bootstrap],
      // Proxy hostnames bootstrap directly; website DNS always crosses the selected exit.
      nameserver: ["https://1.1.1.1/dns-query#EXIT"],
      "respect-rules": true,
    },
    tun: {
      enable: options.tun,
      device: options.device ?? "profiletun",
      stack: "mixed",
      "auto-route": false,
      "auto-redirect": false,
      "auto-detect-interface": false,
      "inet4-address": [options.tunAddress ?? "198.18.0.1/30"],
      "dns-hijack": ["any:53", "tcp://any:53"],
    },
    proxies: [{ ...node, name: "EXIT" }],
    rules: [
      ...[
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "224.0.0.0/4",
        "240.0.0.0/4",
      ].map((range) => `IP-CIDR,${range},REJECT,no-resolve`),
      ...[
        "::/128",
        "::1/128",
        "::ffff:0:0/96",
        "64:ff9b::/96",
        "fc00::/7",
        "fe80::/10",
        "ff00::/8",
      ].map((range) => `IP-CIDR6,${range},REJECT,no-resolve`),
      ...(options.block ?? []).map((address) => {
        const ipv6 = address.includes(":");
        const range = address.includes("/") ? address : `${address}/${ipv6 ? 128 : 32}`;
        return `${ipv6 ? "IP-CIDR6" : "IP-CIDR"},${range},REJECT,no-resolve`;
      }),
      "MATCH,EXIT",
    ],
  };
}
