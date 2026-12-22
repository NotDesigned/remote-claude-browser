// The broker's lifecycle with everything privileged replaced: `ip`, `setpriv` and the network
// script are shell stubs, namespaces are loopback addresses, and Mihomo and Chromium are small Node
// programs that note when they start and stop.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createTcpServer, connect } from "node:net";
import { createServer, request } from "node:http";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkIdentity, startProfileBroker } from "./profile-broker.mjs";

const IP = `#!/bin/sh
# ip netns exec <name> <program> <arguments>
shift 3
exec "$@"
`;
const SETPRIV = `#!/bin/sh
# The TUN probe connects to this address; there is no TUN here to reach it through.
case "$*" in *10.255.255.254*) exit 0 ;; esac
while [ "\${1#--}" != "$1" ]; do shift; done
exec "$@"
`;
// Fails once per <directory>/fail-<action> file.
const NETWORK = `#!/bin/sh
directory=$(dirname "$0")
echo "network-$1 $2" >> "$directory/log"
if [ -e "$directory/fail-$1" ]; then rm "$directory/fail-$1"; exit 1; fi
`;
const MIHOMO = `#!${process.execPath}
const { readFileSync } = require("node:fs");
const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf("-f") + 1]));
require("node:http").createServer((request, response) => {
  if (request.url.endsWith("/truncated")) {
    response.writeHead(200, { "content-length": "100" });
    response.write("part");
    return setTimeout(() => response.destroy(), 50);
  }
  if (request.url.endsWith("/endless")) {
    response.on("close", () => require("node:fs").appendFileSync(config.log, "endless-closed x\\n"));
    return setInterval(() => response.write("more"), 10);
  }
  setTimeout(() => response.end(JSON.stringify({ ip: "203.0.113.7", timezone: { id: "Asia/Tokyo" } })), config.lookupMs);
}).listen(config.port, config.host);
`;
// browser-filesystem.sh <root> <profile> <program> <arguments>. Closing takes a moment, as
// Chromium's does while it flushes its profile.
const CHROMIUM = `#!${process.execPath}
const fs = require("node:fs");
const note = (what) => fs.appendFileSync(__dirname + "/log", what + " " + process.argv[3] + "\\n");
note("chromium-start");
const stop = () => setTimeout(() => { note("chromium-stop"); process.exit(0); }, 300);
process.once("SIGTERM", stop);
new (require("node:net").Socket)({ fd: 3 }).once("data", stop);
`;

const freePort = () =>
  new Promise((resolve) => {
    const server = createTcpServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function runtime(t, { node = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "profile-broker-"));
  const bin = join(directory, "bin");
  const profile = join(directory, "data", "p");
  await mkdir(bin);
  await mkdir(profile, { recursive: true });
  const program = async (path, source) => {
    await writeFile(path, source);
    await chmod(path, 0o755);
    return path;
  };
  await program(join(bin, "ip"), IP);
  await program(join(bin, "setpriv"), SETPRIV);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const log = join(directory, "log");
  await writeFile(log, "");
  const socketPath = join(directory, "runtime.sock");
  const proxyPort = await freePort();
  const broker = await startProfileBroker({
    socketPath,
    runtimeRoot: join(directory, "run"),
    networkScript: await program(join(directory, "network.sh"), NETWORK),
    filesystemScript: await program(join(directory, "chromium.cjs"), CHROMIUM),
    mihomoPath: await program(join(directory, "mihomo.cjs"), MIHOMO),
    createConfig: (value, { listenAddress, port }) => ({
      ...value,
      host: listenAddress,
      port,
      log,
      dns: { nameserver: ["https://1.1.1.1/dns-query#EXIT"] },
    }),
    secret: "secret",
    proxyPort,
    geoUrl: "http://exit.invalid/",
    uid: process.getuid(),
    dataRoot: join(directory, "data"),
    identity: (id, offset) => {
      const value = networkIdentity(id, offset);
      return { ...value, peerIp: value.peerIp.replace("10.253.", "127.253.") };
    },
  });
  t.after(async () => {
    await broker.close();
    process.env.PATH = path;
    await rm(directory, { recursive: true, force: true });
  });
  const call = async (method, target, body) => {
    const response = await new Promise((resolve, reject) => {
      const sent = request({ socketPath, method, path: target }, resolve);
      sent.once("error", reject);
      sent.end(body && JSON.stringify(body));
    });
    let text = "";
    for await (const chunk of response) text += chunk;
    return { status: response.statusCode, body: text ? JSON.parse(text) : undefined };
  };
  const events = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
  return {
    directory,
    bin,
    proxyPort,
    call,
    events,
    /** Waits for a line in the log, which the stubs write as they go. */
    async seen(line, count = 1) {
      const deadline = Date.now() + 5000;
      for (;;) {
        const lines = await events();
        if (lines.filter((entry) => entry.startsWith(line)).length >= count) return;
        if (Date.now() > deadline)
          assert.fail(`waited for ${count} "${line}" in the log, which has:\n${lines.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    start: (id, options = {}, extra = {}) =>
      call("POST", `/browsers/${id}/start`, {
        node,
        options: { userDataDir: profile, args: [], ...options },
        ...extra,
      }),
    stop: (id) => call("DELETE", `/browsers/${id}`),
  };
}

/** Whether something accepts connections on a Unix socket. */
const answers = (path) =>
  new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(true));
    socket.once("error", () => resolve(false));
  });

test("a page's hostname reaches the resolver as a name, never as an option of Node", async (t) => {
  const { call, start } = await runtime(t);
  assert.equal((await start("a")).status, 200);
  const resolve = (hostname) =>
    call("GET", `/browsers/a/resolve?hostname=${encodeURIComponent(hostname)}`);
  assert.equal((await resolve("localhost")).status, 200);
  // A valid URL, so any page can have the gateway look its host up.
  const { hostname } = new URL("http://--eval=console.log(1)/image.png");
  assert.deepEqual(await resolve(hostname), {
    status: 500,
    body: { error: "Browser network runtime failed" },
  });
});
