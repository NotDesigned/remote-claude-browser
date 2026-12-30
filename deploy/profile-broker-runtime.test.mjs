// The broker's lifecycle with everything privileged replaced: `ip`, `setpriv` and the network
// script are shell stubs, namespaces are loopback addresses, and Mihomo and Chromium are small Node
// programs that note when they start and stop.
import test from "node:test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { createServer as createTcpServer, connect } from "node:net";
import { request } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkIdentity, persistentSecret, startProfileBroker } from "./profile-broker.mjs";

const IP = `#!/bin/sh
# ip netns exec <name> <program> <arguments>
shift 3
exec "$@"
`;
const SETPRIV = `#!/bin/sh
# The TUN probe connects to this address; there is no TUN here to reach it through.
case "$*" in *10.255.255.254*) exit 0 ;; esac
echo "as-browser $$" >> "$(dirname "$0")/../log"
while [ "\${1#--}" != "$1" ]; do shift; done
hook="$(dirname "$0")/hook.cjs"
if [ -e "$hook" ]; then export NODE_OPTIONS="--require $hook"; fi
exec "$@"
`;
/** Lookups under .silent never end, and each holds one of the 32 threads there are. */
const SILENT_NAMES = `const dns = require("node:dns");
const { lookup } = dns;
let held = 0;
dns.lookup = (name, options, done) => {
  if (name.endsWith(".silent")) held += 1;
  else if (held < 32) lookup(name, options, done);
};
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
// Chromium's does while it flushes its profile, or --closing=<ms>. SIGTERM ends it unsaved, as it
// ends Chromium's process that holds the cookies.
const CHROMIUM = `#!${process.execPath}
const fs = require("node:fs");
const note = (what) => fs.appendFileSync(__dirname + "/log", what + " " + process.argv[3] + "\\n");
fs.writeFileSync(__dirname + "/last-start", JSON.stringify({
  data: process.argv.filter((arg) => arg.startsWith("--user-data-dir=")),
  claude: process.env.MIRROR_BROWSER_CLAUDE_EXTENSION,
}));
note("chromium-start");
const closing = process.argv.find((arg) => arg.startsWith("--closing="))?.split("=")[1] ?? 300;
const stop = () => setTimeout(() => { note("chromium-stop"); process.exit(0); }, closing);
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
  // Another run on this machine must not meet these addresses.
  const octet = randomInt(1, 255);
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
      return { ...value, peerIp: value.peerIp.replace("10.253.", `127.${octet}.`) };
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
  const steps = async (kind) =>
    (await events()).filter((line) => line.startsWith(kind)).map((line) => line.split(" ")[0]);
  return {
    directory,
    bin,
    proxyPort,
    call,
    /** The process ids of the browsers' resolvers, as they were started. */
    resolvers: async () =>
      (await events())
        .filter((line) => line.startsWith("as-browser"))
        .map((line) => Number(line.split(" ")[1])),
    browserEvents: () => steps("chromium"),
    networkEvents: () => steps("network"),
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

/** Waits until a process the broker started has ended, and the broker knows. */
async function ended(pid) {
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`process ${pid} still runs`);
}

/** Whether something accepts connections on a Unix socket. */
const answers = (path) =>
  new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(true));
    socket.once("error", () => resolve(false));
  });

const proxyRequest = (port, username, url) =>
  new Promise((resolve, reject) => {
    const authorization = `Basic ${btoa(`${username}:x`)}`;
    const sent = request(
      { port, path: url, headers: { "proxy-authorization": authorization } },
      resolve,
    );
    sent.once("error", reject);
    sent.end();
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

test("names that nobody answers do not keep a browser from finding the others", async (t) => {
  const { bin, call, start, resolvers } = await runtime(t);
  await writeFile(join(bin, "hook.cjs"), SILENT_NAMES);
  assert.equal((await start("a")).status, 200);
  const resolve = (hostname) => call("GET", `/browsers/a/resolve?hostname=${hostname}`);
  assert.equal((await resolve("127.0.0.1")).status, 200);
  const names = Array.from({ length: 40 }, (_, index) => `n${index}.silent`);
  const statuses = names.map(async (name, index) => {
    const { status } = await resolve(name);
    // From about the 16th on the process has just been told to end: what is asked for now is not its to answer.
    const next = index < 20 ? undefined : await resolve(`127.0.1.${index}`);
    return [status >= 500, next?.status ?? 200];
  });
  assert.deepEqual(
    await Promise.all(statuses),
    names.map(() => [true, 200]),
  );
  assert.equal((await resolvers()).length, 2);
});

test("one process answers a browser's lookups, however many names a page has, and ends with it", async (t) => {
  const { call, start, stop, resolvers } = await runtime(t);
  assert.equal((await start("a")).status, 200);
  const names = Array.from({ length: 50 }, (_, index) => `127.0.0.${index + 1}`);
  const resolve = (hostname) => call("GET", `/browsers/a/resolve?hostname=${hostname}`);
  const answers = await Promise.all(names.map(resolve));
  assert.deepEqual(
    answers.map(({ body }) => body),
    names.map((address) => [{ address, family: 4 }]),
  );
  const [first, ...others] = await resolvers();
  assert.deepEqual(others, []);

  // One that is killed, as memory runs out, is replaced.
  process.kill(first, "SIGKILL");
  await ended(first);
  assert.equal((await resolve("127.0.1.1")).status, 200);
  const [, second] = await resolvers();
  assert.ok(second);
  await stop("a");
  await ended(second);
});

test("a second start of a profile neither shares its directory nor harms the first", async (t) => {
  const { start, stop, seen, browserEvents } = await runtime(t, { node: { lookupMs: 200 } });
  const results = await Promise.all([start("a"), start("a")]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 500]);
  const { socketPath } = results.find(({ status }) => status === 200).body;
  assert.ok(await answers(socketPath), "the first browser still runs");
  await seen("chromium-start");
  await stop("a");
  assert.deepEqual(await browserEvents(), ["chromium-start", "chromium-stop"]);
});

test("a browser gets four seconds to save its profile, and is killed if it takes longer", async (t) => {
  const { start, stop, seen, browserEvents } = await runtime(t);
  assert.equal((await start("slow", { args: ["--closing=2500"] })).status, 200);
  await seen("chromium-start");
  await stop("slow");
  assert.deepEqual(await browserEvents(), ["chromium-start", "chromium-stop"]);
  assert.equal((await start("stuck", { args: ["--closing=60000"] })).status, 200);
  await seen("chromium-start", 2);
  await stop("stuck");
  assert.deepEqual(await browserEvents(), ["chromium-start", "chromium-stop", "chromium-start"]);
});

test("a start waits until the browser of a cancelled one has left the profile", async (t) => {
  const { start, stop, seen, browserEvents } = await runtime(t, { node: { lookupMs: 500 } });
  // A remembered zone starts Chromium before the exit lookup ends.
  const cancelled = start("a", {}, { timeZone: "Asia/Tokyo" });
  await seen("chromium-start");
  await stop("a");
  const { status, body } = await start("a");
  assert.equal(status, 200);
  assert.notEqual((await cancelled).status, 200);
  assert.ok(await answers(body.socketPath), "the new browser's socket is there");
  await seen("chromium-start", 2);
  assert.deepEqual(await browserEvents(), ["chromium-start", "chromium-stop", "chromium-start"]);
});

test("only a profile with the Claude extension is started with it, from a drive", async (t) => {
  const { directory, start, stop, seen } = await runtime(t);
  let starts = 0;
  const started = async (options) => {
    assert.equal((await start("a", options)).status, 200);
    await seen("chromium-start", ++starts);
    const { data, claude } = JSON.parse(await readFile(join(directory, "last-start"), "utf8"));
    await stop("a");
    return [data, claude];
  };
  const usual = [[`--user-data-dir=${join(directory, "data", "p")}`], undefined];
  assert.deepEqual(await started({}), usual);
  assert.deepEqual(await started({ claudeExtension: true }), [
    ["--user-data-dir=/C:/profile"],
    "1",
  ]);
  assert.deepEqual(await started({ claudeExtension: "yes" }), usual);
});

test("a program that cannot be started fails that request, not the broker", async (t) => {
  const { bin, call, start } = await runtime(t);
  const path = process.env.PATH;
  await symlink("/bin/sh", join(bin, "sh"));
  await symlink("/usr/bin/dirname", join(bin, "dirname"));
  await rm(join(bin, "ip"));
  process.env.PATH = bin;
  assert.equal((await start("a")).status, 500);
  process.env.PATH = path;
  assert.equal((await call("GET", "/browsers/a/status")).status, 200);
});

test("a cleanup that fails after a browser exits is finished by the next start", async (t) => {
  const { directory, start, seen, networkEvents } = await runtime(t);
  const { body } = await start("a");
  await writeFile(join(directory, "fail-stop"), "");
  connect(body.socketPath).once("connect", function () {
    this.destroy();
  });
  await seen("network-stop");
  assert.equal((await start("a")).status, 200);
  assert.deepEqual(await networkEvents(), [
    "network-start",
    "network-route",
    "network-stop",
    "network-stop",
    "network-start",
    "network-route",
  ]);
});

test("a failed start leaves nothing behind", async (t) => {
  const { directory, start, networkEvents } = await runtime(t);
  await writeFile(join(directory, "fail-route"), "");
  assert.equal((await start("a")).status, 500);
  assert.deepEqual(await readdir(join(directory, "run")), []);
  assert.equal((await networkEvents()).at(-1), "network-stop");
});

test("the CPA proxy ends a response its upstream cut short, and stops one nobody reads", async (t) => {
  const { call, proxyPort, seen } = await runtime(t);
  const { body } = await call("POST", "/egress/n/start", { node: {} });
  const { username } = new URL(body.externalProxyUrl);
  const get = (path) => proxyRequest(proxyPort, username, `http://site.invalid${path}`);
  await assert.rejects(
    async () => {
      for await (const _chunk of await get("/truncated"));
    },
    { code: "ECONNRESET" },
    "the client learns that the response was cut short",
  );
  (await get("/endless")).destroy();
  await seen("endless-closed");
});

test("a client that hangs up on its refusal does not end the broker", async (t) => {
  const { call, proxyPort } = await runtime(t);
  for (let attempt = 0; attempt < 20; attempt++)
    await new Promise((resolve) => {
      const socket = connect(proxyPort, "127.0.0.1", () => {
        socket.write("CONNECT site.invalid:443 HTTP/1.1\r\n\r\n", () => socket.resetAndDestroy());
      });
      socket.once("close", resolve);
    });
  assert.equal((await call("GET", "/egress/n/status")).status, 200);
});

test("the key behind the proxy tokens outlives a restart, and an empty file is replaced", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "broker-secret-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "secret");
  await writeFile(path, "");
  const secret = await persistentSecret(path);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(await persistentSecret(path), secret);
  assert.deepEqual(await readdir(directory), ["secret"]);
});
