/** Root-owned, fixed-function runtime. Its Unix API never executes caller-supplied programs. */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  access,
  mkdir,
  chmod,
  chown,
  writeFile,
  rename,
  rm,
  readFile,
  realpath,
} from "node:fs/promises";
import { constants } from "node:fs";
import { createServer as httpServer, request as httpRequest } from "node:http";
import { createServer as socketServer, connect as connectSocket } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream";
import { pathToFileURL } from "node:url";
import { detectExitMetadata, ExitTimeZoneError } from "../packages/gateway/src/egress/timezone.ts";
import { ALIASMODE_PATH } from "../packages/gateway/src/browser/engine.ts";

/**
 * @typedef {import("node:child_process").ChildProcess} ChildProcess
 * @typedef {import("node:http").IncomingMessage} IncomingMessage
 * @typedef {import("../packages/gateway/src/egress/mihomo.ts").MihomoProxy} MihomoProxy
 * @typedef {import("@mirror/protocol").ExitHealth} ExitHealth
 * @typedef {import("@mirror/protocol").ExitMetadata} ExitMetadata
 * @typedef {import("../packages/gateway/src/egress/runtime-client.ts")} RuntimeClientModule
 * @typedef {ReturnType<RuntimeClientModule["createRuntimeClient"]>} RuntimeClient
 * @typedef {ReturnType<typeof networkIdentity>} NetworkInfo
 * @typedef {ReturnType<typeof validateBrowserOptions>} BrowserOptions
 */

/**
 * The exit a network should have, kept while its processes come and go.
 * @typedef {object} Target
 * @property {MihomoProxy} node
 * @property {string} configHash
 * @property {number} attempts Restarts since it last ran for a while.
 * @property {ExitHealth} health
 * @property {NodeJS.Timeout} [timer] The next restart.
 */

/**
 * A running exit: a network namespace and the Mihomo in it.
 * @typedef {object} Network
 * @property {string} id "node-<id>" for an exit of its own, "browser-<id>" for a browser's.
 * @property {NetworkInfo} info
 * @property {string} dir
 * @property {ChildProcess} child
 * @property {string} token
 * @property {number} port
 * @property {Target} target
 * @property {string | undefined} dohTemplate
 * @property {number} forwardingBy
 * @property {string} proxyUrl
 * @property {string} externalProxyUrl
 * @property {Record<string, number>} [phases]
 * @property {Promise<ExitMetadata>} [exitMetadata] The exit's lookup, once asked for.
 * @property {Promise<ExitMetadata>} [checking] The same lookup, while under way.
 * @property {Promise<ExitMetadata>} [prepared] The lookup prepareBrowser began.
 */

/**
 * @typedef {object} Browser
 * @property {string} id
 * @property {ChildProcess} child
 * @property {import("node:net").Server} server The socket the gateway drives Chromium through.
 * @property {string} socketPath
 * @property {import("node:net").Socket} [connection]
 * @property {string} timeZone
 * @property {ReturnType<typeof hostResolver>} hosts
 */

const exec = promisify(execFile);
const UID = 10001;
const ID = /^[a-zA-Z0-9-]{1,64}$/;
const ENV_KEYS = new Set(["DISPLAY", "XAUTHORITY", "FONTCONFIG_FILE", "XDG_CONFIG_HOME"]);

/** @param {string} id */
export function networkIdentity(id, offset = 0) {
  if (!ID.test(id)) throw new Error("Invalid runtime id");
  const hash = createHash("sha256").update(id).digest();
  const slot = ((hash.readUInt16BE(0) + offset) % 16382) + 1;
  const base = slot * 4;
  const prefix = `10.253.${base >> 8}`;
  const prefix6 = `fd9a:4c2e:81b0:${slot.toString(16)}`;
  return {
    name: `rb-${hash.toString("hex").slice(0, 12)}`,
    hostIf: `rbh${hash.toString("hex").slice(0, 10)}`,
    hostIp: `${prefix}.${(base & 255) + 1}`,
    peerIp: `${prefix}.${(base & 255) + 2}`,
    subnet: `${prefix}.${base & 255}/30`,
    hostIp6: `${prefix6}::1`,
    peerIp6: `${prefix6}::2`,
    subnet6: `${prefix6}::/126`,
  };
}

/**
 * An IANA zone name as the exit lookup reports it, or undefined. It ends up in a path and env.
 * @param {unknown} value
 */
export function validTimeZone(value) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value))
    return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone === value
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** @param {{ userDataDir: string, args: string[], engine?: string, claudeExtension?: boolean, env?: Record<string, unknown> }} options */
export function validateBrowserOptions(options, dataRoot = "/data") {
  const dir = resolve(options.userDataDir);
  if (!dir.startsWith(resolve(dataRoot) + "/")) throw new Error("Profile must be in /data");
  if (!Array.isArray(options.args) || !options.args.every((arg) => typeof arg === "string"))
    throw new Error("Invalid Chromium arguments");
  const engine = options.engine ?? "chromium";
  if (engine !== "chromium" && engine !== "aliasmode") throw new Error("Invalid browser engine");
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!ENV_KEYS.has(key) || typeof value !== "string")
      throw new Error("Invalid browser environment");
    // browser-filesystem.sh creates this path below the browser's root, as root.
    if (key === "XAUTHORITY" && resolve(value) !== value)
      throw new Error("Invalid display authority");
    env[key] = value;
  }
  return {
    userDataDir: dir,
    engine,
    args: options.args,
    claudeExtension: options.claudeExtension === true,
    env,
  };
}

/** @param {ChildProcess} child */
const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

/**
 * Starts a program in a namespace, as a process group of its own. When it cannot be started (no
 * processes or descriptors left) it counts as exited: Node sets exitCode and emits "error", which
 * would end the broker if nothing listened.
 * @param {string} namespace
 * @param {string[]} command
 * @param {import("node:child_process").SpawnOptions} options
 */
function spawnInNamespace(namespace, command, options) {
  const child = spawn("ip", ["netns", "exec", namespace, ...command], {
    ...options,
    detached: true,
  });
  child.on("error", () => {});
  return child;
}

const AS_BROWSER = ["setpriv", `--reuid=${UID}`, `--regid=${UID}`, "--clear-groups"];
/** Nothing else of the broker's own environment goes to a program that runs as the browser. */
const browserEnv = () => ({ PATH: process.env.PATH, LANG: "C.UTF-8" });

const exitStoppedError = () => new ExitTimeZoneError("EXIT_STOPPED", "出口进程已停止，请重新打开");
/** @type {(child: ChildProcess) => Promise<never>} Rejects once a running exit's process has ended. */
const exitStopped = (child) =>
  new Promise((_, reject) => child.once("exit", () => reject(exitStoppedError())));

/** Milliseconds each step took; phase(name) ends the step that the previous call began. */
function stopwatch() {
  /** @type {Record<string, number>} */
  const phases = {};
  let start = performance.now();
  return {
    phases,
    /** @param {string} name */
    phase(name) {
      const now = performance.now();
      phases[name] = Math.round((now - start) * 10) / 10;
      start = now;
    },
  };
}

/** @param {IncomingMessage} request */
async function jsonBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 262144) throw new Error("Runtime request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

/**
 * Waits until the process has ended; its group is killed if that takes longer.
 * @param {ChildProcess} child
 * @param {number} ms
 */
async function exitWithin(child, ms) {
  const exited = new Promise((done) => child.once("exit", done));
  const timer = setTimeout(() => {
    try {
      process.kill(-(/** @type {number} */ (child.pid)), "SIGKILL");
    } catch {}
  }, ms);
  await exited;
  clearTimeout(timer);
}

/** @param {ChildProcess | undefined} child */
async function stopProcess(child) {
  if (!child?.pid || hasExited(child)) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (/** @type {any} */ error) {
    if (error.code !== "ESRCH") throw error;
  }
  await exitWithin(child, 2000);
}

/**
 * Chromium's debugging pipe: it reads commands from its descriptor 3 and answers on 4.
 * @param {ChildProcess} child
 */
const debuggingPipe = (child) => ({
  input: /** @type {import("node:net").Socket} */ (child.stdio[3]),
  output: /** @type {import("node:net").Socket} */ (child.stdio[4]),
});

/** @param {ChildProcess} child */
async function closeChromium(child) {
  if (hasExited(child)) return;
  // Browser.close acknowledges before Chromium has flushed its profile. Keep the pipe alive and let
  // the process finish. No SIGTERM: it ends the process that holds the cookies, which are then lost.
  const { input } = debuggingPipe(child);
  if (!input.destroyed) input.write('{"id":-1,"method":"Browser.close"}\0');
  // On a busy host the last write of the profile takes seconds, when all browsers close at once.
  await exitWithin(child, 10_000);
}

/**
 * @param {import("node:net").Server} server
 * @param {string | import("node:net").ListenOptions} target
 */
async function listen(server, target) {
  await /** @type {Promise<void>} */ (
    new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(target, () => {
        server.off("error", fail);
        done();
      });
    })
  );
}

/** How long a start waits for Mihomo's TUN to carry the browser's traffic. */
const TUN_READY_MS = 5000;
/**
 * Mihomo listens on its proxy port before its TUN carries traffic: on a busy host about a second
 * before. A connection the browser opened in between was lost (accepted, then closed unanswered).
 * Run as the browser's user, so policy routing takes it into the TUN, this connects to an address
 * Mihomo's rules reject (10.0.0.0/8): the connection completes only once the TUN's stack handles
 * connections, and goes no further than Mihomo, so nothing leaves by the exit. Exits 0 once a
 * connection completed, 1 when the deadline (argv[1], ms) passes.
 */
const TUN_READY_PROBE = [
  'const net = require("node:net");',
  "const end = Date.now() + Number(process.argv[1]);",
  "const attempt = () => {",
  '  const socket = net.connect({ host: "10.255.255.254", port: 9 });',
  "  const timer = setTimeout(() => retry(socket), 250);",
  '  socket.once("connect", () => { clearTimeout(timer); socket.destroy(); process.exit(0); });',
  '  socket.once("error", () => { clearTimeout(timer); retry(socket); });',
  "};",
  "const retry = (socket) => {",
  "  socket.destroy();",
  "  if (Date.now() > end) process.exit(1);",
  "  setTimeout(attempt, 20);",
  "};",
  "attempt();",
].join("\n");

/**
 * Waits until the namespace's TUN carries the browser's traffic. Best effort: false when it was
 * not seen within TUN_READY_MS, and the start goes on, as it did before this check.
 * @param {string} namespace
 */
async function waitTun(namespace) {
  try {
    await exec(
      "ip",
      [
        ...["netns", "exec", namespace, ...AS_BROWSER],
        ...[process.execPath, "-e", TUN_READY_PROBE, "--", String(TUN_READY_MS)],
      ],
      { timeout: TUN_READY_MS + 3000, env: browserEnv() },
    );
    return true;
  } catch {
    return false;
  }
}

/** Reads names from its input, one JSON string a line, and answers each; ends with its input. */
const HOST_RESOLVER = `
const { lookup } = require("node:dns");
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    const hostname = JSON.parse(line);
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
      process.stdout.write(JSON.stringify([hostname, addresses]) + "\\n"),
    );
  })
  .on("close", () => process.exit());`;

const RESOLVER_THREADS = 32;

/**
 * Looks names up as the browser does. Only a process can be in its namespace, and pages choose the
 * names and how many there are, so one process answers them all, from the first one on.
 * @param {string} namespace
 */
function hostResolver(namespace) {
  /** @typedef {Awaited<ReturnType<RuntimeClient["resolveBrowser"]>>} Addresses */
  /**
   * The process that answers now. `waiting`: the names asked of this one, as another's end is not theirs.
   * `unanswered`: how many it left without an answer, each of which may still hold one of its threads.
   * @typedef {{ child: ChildProcess, waiting: Map<string, (addresses?: Addresses) => void>, unanswered: number }} Resolver
   */
  /** @type {Resolver | undefined} */
  let resolver;
  /** @type {Map<string, Promise<Addresses>>} */
  const lookups = new Map();

  const started = () => {
    if (resolver && !hasExited(resolver.child)) return resolver;
    const child = spawnInNamespace(
      namespace,
      [...AS_BROWSER, process.execPath, "-e", HOST_RESOLVER],
      {
        stdio: ["pipe", "pipe", "ignore"],
        // A lookup holds one of these threads; names that nobody answers must not hold them all.
        env: { ...browserEnv(), UV_THREADPOOL_SIZE: String(RESOLVER_THREADS) },
      },
    );
    /** @type {Resolver["waiting"]} */
    const waiting = new Map();
    child.stdin?.on("error", () => {});
    child.once("exit", () => {
      for (const answer of waiting.values()) answer();
    });
    createInterface({ input: /** @type {import("node:stream").Readable} */ (child.stdout) }).on(
      "line",
      (line) => {
        try {
          const [hostname, addresses] = JSON.parse(line);
          waiting.get(hostname)?.(addresses);
        } catch {
          // The last line of one that was killed can be cut short.
        }
      },
    );
    return (resolver = { child, waiting, unanswered: 0 });
  };

  /** @type {(hostname: string) => Promise<Addresses>} */
  const ask = (hostname) =>
    new Promise((done, fail) => {
      const asked = started();
      const { child, waiting } = asked;
      const timer = setTimeout(() => {
        waiting.get(hostname)?.();
        if (++asked.unanswered < RESOLVER_THREADS / 2) return;
        // With too few threads left it answers nothing: the next name starts another, before this one has ended.
        child.kill("SIGKILL");
        if (resolver === asked) resolver = undefined;
      }, 5000);
      waiting.set(hostname, (addresses) => {
        clearTimeout(timer);
        waiting.delete(hostname);
        if (addresses) done(addresses);
        else fail(new Error("Host lookup failed"));
      });
      child.stdin?.write(`${JSON.stringify(hostname)}\n`);
    });

  return {
    /** @param {string} hostname */
    lookup(hostname) {
      let pending = lookups.get(hostname);
      if (!pending) {
        lookups.set(hostname, (pending = ask(hostname)));
        const forget = () => lookups.delete(hostname);
        pending.then(() => setTimeout(forget, 30_000).unref(), forget);
      }
      return pending;
    },
    stop: () => resolver?.child.stdin?.end(),
  };
}

/**
 * @param {string} host
 * @param {number} port
 * @param {ChildProcess} child
 */
async function waitPort(host, port, child) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (hasExited(child)) throw new Error("Mihomo exited during startup");
    const ready = await new Promise((done) => {
      const socket = connectSocket({ host, port });
      socket.setTimeout(100);
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
      socket.once("timeout", () => {
        socket.destroy();
        done(false);
      });
    });
    if (ready) return;
    // Mihomo listens some 20 ms after it starts; a coarser poll would add up to its own period.
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Mihomo startup timed out");
}

/**
 * The key behind the CPA proxy's tokens, created on first use. It appears whole or not at all, and
 * an empty file (the host lost power while an earlier version wrote it) counts as missing.
 * @param {string} path
 */
export async function persistentSecret(path) {
  const saved = await readFile(path, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (saved) return saved;
  const secret = randomBytes(32).toString("hex");
  await writeFile(`${path}.new`, secret, { mode: 0o600, flush: true });
  await rename(`${path}.new`, path);
  return secret;
}

/**
 * @param {object} options
 * @param {string} options.secret
 * @param {typeof import("../packages/gateway/src/egress/mihomo.ts").createMihomoConfig} options.createConfig
 * @param {(value: any) => MihomoProxy} [options.validateNode]
 * @param {string} [options.geoUrl]
 * @param {string} [options.socketPath]
 * @param {string} [options.runtimeRoot]
 * @param {string} [options.networkScript]
 * @param {string} [options.filesystemScript]
 * @param {string} [options.mihomoPath]
 * @param {string} [options.chromePath]
 * @param {number} [options.proxyPort]
 * @param {string} [options.proxyHost]
 * @param {number} [options.uid]
 * @param {typeof networkIdentity} [options.identity]
 * @param {string} [options.dataRoot]
 */
export async function startProfileBroker({
  socketPath = process.env.MIRROR_RUNTIME_SOCKET ?? "/run/remote-browser/runtime.sock",
  runtimeRoot = "/run/remote-browser",
  networkScript = "/opt/remote-browser/profile-network.sh",
  filesystemScript = "/opt/remote-browser/browser-filesystem.sh",
  mihomoPath = "/usr/local/bin/mihomo",
  chromePath = process.env.CHROME_PATH ?? "/usr/bin/chromium",
  createConfig,
  secret,
  proxyPort = 8781,
  proxyHost = "runtime-egress",
  validateNode = (value) => value,
  geoUrl,
  // Tests run unprivileged, on loopback addresses and outside /data.
  uid = UID,
  identity = networkIdentity,
  dataRoot = "/data",
}) {
  if (!secret) throw new Error("Runtime secret required");
  await mkdir(runtimeRoot, { recursive: true, mode: 0o755 });
  /** @type {Map<string, Network>} */
  const networks = new Map();
  /** @type {Map<string, string>} */
  const reservations = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const pending = new Map();
  /** @type {Map<string, Target>} */
  const desired = new Map();
  // One profile has one Chromium: a start waits for the close before it, and a close for the start
  // it cancels, so that two never have the same profile directory open.
  /** @type {Map<string, Browser>} */
  const browsers = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const startingBrowsers = new Map();
  /** @type {Map<string, Promise<void>>} */
  const closingBrowsers = new Map();
  /** @type {Map<string, Network>} */
  const tokens = new Map();
  let stopping = false;
  /**
   * Serialize start/change/delete per ID. Cleanup must never wait on its own operation.
   * @template T
   * @param {string} id
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  const enqueue = (id, operation) => {
    const next = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    pending.set(id, next);
    const finished = () => {
      if (pending.get(id) === next) pending.delete(id);
    };
    void next.then(finished, finished);
    return next;
  };
  /** @type {(action: "start" | "route" | "stop", info: NetworkInfo) => Promise<unknown>} */
  const network = (action, info) =>
    exec("sh", [
      networkScript,
      action,
      info.name,
      info.hostIf,
      info.hostIp,
      info.peerIp,
      info.subnet,
      info.hostIp6,
      info.peerIp6,
      info.subnet6,
    ]);
  /** @param {string} id */
  const destroyNetwork = async (id) => {
    const item = networks.get(id);
    if (!item) return;
    tokens.delete(item.token);
    await stopProcess(item.child);
    await network("stop", item.info);
    await rm(item.dir, { recursive: true, force: true });
    // Only now: a removal that failed half-way is taken up again by the next start or removal.
    reservations.delete(item.info.subnet);
    networks.delete(id);
  };
  /** @param {string} id */
  const removeNetwork = (id) => {
    clearTimeout(desired.get(id)?.timer);
    desired.delete(id);
    const item = networks.get(id);
    if (item) tokens.delete(item.token);
    return enqueue(id, () => destroyNetwork(id));
  };
  /** @type {(id: string, target: Target) => void} */
  const scheduleRecovery = (id, target) => {
    if (stopping || desired.get(id) !== target || target.timer) return;
    if (target.attempts >= 3) {
      target.health = {
        status: "error",
        checkedAt: Date.now(),
        error: "出口恢复失败，请检查节点后重试",
      };
      return;
    }
    target.health = { status: "error", checkedAt: Date.now(), error: "出口进程已停止，正在重试" };
    const delay = 1000 * 2 ** target.attempts++;
    target.timer = setTimeout(() => {
      target.timer = undefined;
      if (stopping || desired.get(id) !== target) return;
      void enqueue(id, () => startNetwork(id, target)).then(
        (item) => checkAfterRestart(item),
        (error) => {
          // Only the kind of error: messages may carry the node's credentials.
          console.error(
            `egress ${id}: restart ${target.attempts} failed (${error?.code ?? error?.name ?? "error"})`,
          );
          scheduleRecovery(id, target);
        },
      );
    }, delay);
    target.timer.unref();
  };
  // Right after a restart the first exit check can fail while the node path settles; without
  // retries the exit would stay in error although it works.
  /** @param {Network} item */
  const checkAfterRestart = async (item) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await metadataForNetwork(item, attempt > 0);
        return;
      } catch (/** @type {any} */ error) {
        if (networks.get(item.id) !== item || hasExited(item.child)) return;
        console.error(
          `egress ${item.id}: exit check after restart failed (${error?.code ?? error?.name ?? "error"})`,
        );
        await new Promise((done) => setTimeout(done, 1000 * 2 ** attempt).unref());
      }
    }
  };
  /** @type {(id: string, node: MihomoProxy) => Promise<Network>} */
  const ensureNetwork = async (id, node) => {
    if (stopping) throw new Error("Runtime is stopping");
    node = validateNode(node);
    const configHash = createHash("sha256").update(JSON.stringify(node)).digest("hex");
    let target = desired.get(id);
    if (!target || target.configHash !== configHash) {
      clearTimeout(target?.timer);
      target = { node, configHash, attempts: 0, health: { status: "unchecked" } };
      desired.set(id, target);
      const old = networks.get(id);
      if (old) tokens.delete(old.token);
    } else {
      clearTimeout(target.timer);
      target.timer = undefined;
      target.attempts = 0;
    }
    return enqueue(id, () => startNetwork(id, target));
  };
  /** @type {(id: string, target: Target) => Promise<Network>} */
  const startNetwork = async (id, target) => {
    if (stopping || desired.get(id) !== target) throw new Error("Egress start cancelled");
    const { node } = target;
    const existing = networks.get(id);
    if (existing?.target === target && !hasExited(existing.child)) return existing;
    if (existing) await destroyNetwork(id);
    let info = identity(id);
    const port = 8780;
    let offset = 0;
    while (reservations.has(info.subnet)) {
      if (++offset >= 16382) throw new Error("Profile network capacity reached");
      info = identity(id, offset);
    }
    reservations.set(info.subnet, id);
    const dir = join(runtimeRoot, info.name);
    let child;
    const { phases, phase } = stopwatch();
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await network("start", info);
      phase("netns");
      const config = createConfig(node, {
        tun: true,
        listenAddress: info.peerIp,
        port,
        dnsPort: 1053,
        device: "profile0",
        bootstrapDns: process.env.EGRESS_BOOTSTRAP_DNS || undefined,
        block: (process.env.EGRESS_BLOCK ?? "")
          .split(",")
          .map((address) => address.trim())
          .filter(Boolean),
      });
      await writeFile(join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
      // Mihomo owns the TUN. Only browser UID10001 is policy-routed into it.
      child = spawnInNamespace(info.name, [mihomoPath, "-d", dir, "-f", join(dir, "config.json")], {
        stdio: "ignore",
      });
      await waitPort(info.peerIp, port, child);
      phase("mihomo");
      await network("route", info);
      phase("route");
      // Only once routed: the browser's user reaches the TUN by the policy route just added.
      if (!(await waitTun(info.name)))
        console.error(`Mihomo's TUN in ${info.name} was not seen ready in ${TUN_READY_MS} ms`);
      phase("tun");
      if (stopping || desired.get(id) !== target) throw new Error("Egress start cancelled");
      if (hasExited(child)) throw new Error("Mihomo exited during startup");
      const token = createHmac("sha256", secret).update(id).digest("hex");
      /** @type {Network} */
      const result = {
        id,
        info,
        dir,
        child,
        token,
        port,
        target,
        dohTemplate: config.dns.nameserver
          .find((address) => address.startsWith("https://"))
          ?.split("#", 1)[0],
        // Mihomo opens its listeners before its tunnel runs, and until then answers a proxied
        // request with 502 itself; the first exit lookup tries again within this window.
        forwardingBy: Date.now() + 5000,
        proxyUrl: `http://${info.peerIp}:${port}`,
        externalProxyUrl: `http://${token}:x@${proxyHost}:${proxyPort}`,
        // How long this start took, for the first browser start that uses it.
        phases,
      };
      networks.set(id, result);
      tokens.set(token, result);
      target.health = { status: "unchecked" };
      const startedAt = Date.now();
      child.once("exit", () => {
        if (networks.get(id) !== result || desired.get(id) !== target) return;
        tokens.delete(token);
        result.exitMetadata = undefined;
        target.health = { status: "error", checkedAt: Date.now(), error: "出口进程已停止" };
        if (id.startsWith("browser-")) {
          // Reuse the gateway's Chrome health recovery; a dead exit must not leave a live,
          // permanently disconnected browser with no way to reopen its network runtime.
          closeAfterFailure(id.slice("browser-".length));
        } else {
          // A stable run earns a new retry budget; repeated short-lived crashes are bounded.
          if (Date.now() - startedAt >= 60_000) target.attempts = 0;
          scheduleRecovery(id, target);
        }
      });
      return result;
    } catch (error) {
      await stopProcess(child);
      try {
        await network("stop", info);
      } finally {
        reservations.delete(info.subnet);
        // It holds the node's credentials.
        await rm(dir, { recursive: true, force: true });
      }
      throw error;
    }
  };
  /** @type {(id: string) => Promise<void>} Closes a browser and its network, or cancels its start. */
  const closeBrowser = (id) => {
    const closing = closingBrowsers.get(id);
    if (closing) return closing;
    const cleanup = (async () => {
      const start = startingBrowsers.get(id);
      if (start) {
        // Without its network the start gives up, and closes the browser it launched.
        await removeNetwork(`browser-${id}`);
        await start.catch(() => {});
      }
      const item = browsers.get(id);
      if (item) {
        browsers.delete(id);
        item.connection?.destroy();
        await discardChromium(item);
      }
      await removeNetwork(`browser-${id}`);
    })().finally(() => closingBrowsers.delete(id));
    closingBrowsers.set(id, cleanup);
    return cleanup;
  };
  /** @param {string} id A browser that ended, or whose exit did: nobody waits for this cleanup. */
  const closeAfterFailure = (id) => {
    closeBrowser(id).catch((error) =>
      console.error(`browser ${id}: cleanup failed (${error?.code ?? error?.name ?? "error"})`),
    );
  };
  /** @param {string} id */
  const closed = async (id) => {
    let closing;
    while ((closing = closingBrowsers.get(id))) await closing.catch(() => {});
  };
  /** @type {(item: Network, fresh?: boolean) => Promise<ExitMetadata>} */
  const metadataForNetwork = (item, fresh = false) => {
    if (hasExited(item.child)) return Promise.reject(exitStoppedError());
    if (fresh && !item.checking) item.exitMetadata = undefined;
    if (!item.exitMetadata) {
      item.target.health = { status: "checking" };
      item.checking = detectExitMetadata({
        proxyUrl: item.proxyUrl,
        url: geoUrl,
        retryUntil: item.forwardingBy,
      })
        .then((metadata) => {
          item.forwardingBy = 0;
          if (
            networks.get(item.id) !== item ||
            desired.get(item.id) !== item.target ||
            hasExited(item.child)
          )
            throw new ExitTimeZoneError("EXIT_CHANGED", "出口在检查期间已变化，请重新检查");
          item.target.health = { status: "healthy", ...metadata };
          return metadata;
        })
        .catch((error) => {
          item.exitMetadata = undefined;
          // A failing probe must not overwrite an in-progress recovery or a new configuration.
          if (networks.get(item.id) === item && !hasExited(item.child))
            item.target.health = {
              status: "error",
              checkedAt: Date.now(),
              error: error.message,
            };
          throw error;
        })
        .finally(() => {
          item.checking = undefined;
        });
      item.exitMetadata = item.checking;
    }
    return item.exitMetadata;
  };
  /**
   * Starts Chromium in the profile's namespaces with the given zone; registers nothing.
   * @param {string} id
   * @param {Network} egress
   * @param {BrowserOptions} options
   * @param {string} timeZone
   */
  const launchChromium = async (id, egress, options, timeZone) => {
    const cdpPath = join(runtimeRoot, `${egress.info.name}.cdp`);
    const child = spawnInNamespace(
      egress.info.name,
      [
        filesystemScript,
        join(egress.dir, "root"),
        options.userDataDir,
        options.engine === "aliasmode" ? ALIASMODE_PATH : chromePath,
        ...options.args,
        ...(options.engine === "aliasmode" ? [`--fingerprint-timezone=${timeZone}`] : []),
        // As Windows, the kernel runs an extension only from a drive, and the browser installs this one
        // into its profile: browser-filesystem.sh has that there too.
        `--user-data-dir=${options.claudeExtension ? "/C:/profile" : options.userDataDir}`,
        "--remote-debugging-pipe",
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME ?? "/tmp/home",
          LANG: "C.UTF-8",
          TZ: timeZone,
          MIRROR_BROWSER_DOH_TEMPLATE: egress.dohTemplate,
          ...(options.claudeExtension ? { MIRROR_BROWSER_CLAUDE_EXTENSION: "1" } : {}),
          ...options.env,
        },
        stdio: [
          "ignore",
          "ignore",
          process.env.MIRROR_DIAGNOSTIC_STDERR === "1" ? "inherit" : "ignore",
          "pipe",
          "pipe",
        ],
      },
    );
    const { input, output } = debuggingPipe(child);
    input.on("error", () => {});
    const server = socketServer((connection) => {
      if (item.connection) return connection.destroy();
      item.connection = connection;
      connection.pipe(input, { end: false });
      output.pipe(connection);
      connection.on("error", () => {});
      connection.once("close", () => closeIfCurrent(item));
    });
    /** @type {Browser} */
    const item = {
      id,
      child,
      server,
      socketPath: cdpPath,
      timeZone,
      hosts: hostResolver(egress.info.name),
    };
    try {
      await listen(server, cdpPath);
      await chmod(cdpPath, 0o600);
      await chown(cdpPath, uid, uid);
    } catch (error) {
      await discardChromium(item);
      throw error;
    }
    return item;
  };
  /** @param {Browser} item */
  const closeIfCurrent = (item) => {
    if (browsers.get(item.id) === item) closeAfterFailure(item.id);
  };
  /** @param {Browser} item */
  const discardChromium = async (item) => {
    item.server.close();
    item.hosts.stop();
    await closeChromium(item.child);
    await rm(item.socketPath, { force: true });
  };
  /**
   * The profile's network and its exit lookup, started ahead of the browser: the gateway calls this
   * while it prepares the browser's display, and the browser start then finds both under way.
   * @type {(id: string, body: { node: MihomoProxy }) => Promise<void>}
   */
  const prepareBrowser = async (id, body) => {
    await closed(id);
    if (browsers.has(id)) return;
    const egress = await ensureNetwork(`browser-${id}`, body.node);
    if (!egress.prepared && !egress.exitMetadata) {
      const lookup = metadataForNetwork(egress);
      // Its failure belongs to the browser start that follows, which reports it.
      lookup.catch(() => {});
      egress.prepared = lookup;
    }
  };
  /**
   * @typedef {object} BrowserStart
   * @property {MihomoProxy} node
   * @property {Parameters<typeof validateBrowserOptions>[0]} options
   * @property {string} [timeZone] The zone the exit had last time.
   */
  /** @param {string} id @param {BrowserStart} body */
  const startBrowser = async (id, body) => {
    await closed(id);
    if (browsers.has(id) || startingBrowsers.has(id)) throw new Error("Browser already running");
    const start = launchBrowser(id, body);
    startingBrowsers.set(id, start);
    try {
      return await start;
    } finally {
      startingBrowsers.delete(id);
    }
  };
  /** @param {string} id @param {BrowserStart} body */
  const launchBrowser = async (id, body) => {
    const options = validateBrowserOptions(body.options, dataRoot);
    const hint = validTimeZone(body.timeZone);
    // browser-filesystem.sh enforces this on the open directory; this only fails early and clearly.
    const real = await realpath(options.userDataDir).catch(() => options.userDataDir);
    if (real !== options.userDataDir) throw new Error("Profile path must not contain symlinks");
    if (options.engine === "aliasmode")
      await access(ALIASMODE_PATH, constants.X_OK).catch(() => {
        throw Object.assign(new Error("此浏览器所需的 AliasMode 内核未安装，请联系管理员"), {
          code: "BROWSER_ENGINE_MISSING",
        });
      });
    const { phases, phase } = stopwatch();
    const egress = await ensureNetwork(`browser-${id}`, body.node);
    phase("egress");
    if (egress.phases) {
      Object.assign(phases, egress.phases);
      egress.phases = undefined;
    }
    const lookup = egress.prepared ?? metadataForNetwork(egress);
    egress.prepared = undefined;
    // With the zone this profile's exit had last time, the browser starts while the lookup confirms
    // it. A browser started on a zone the lookup does not confirm is closed before anyone sees it.
    let launching = hint === undefined ? undefined : launchChromium(id, egress, options, hint);
    launching?.catch(() => {});
    let item;
    try {
      let exitMetadata;
      try {
        // A lookup through a stopped exit would go on trying until its deadline.
        exitMetadata = await Promise.race([lookup, exitStopped(egress.child)]);
      } finally {
        phase("exit");
      }
      item = await launching?.catch(() => undefined);
      launching = undefined;
      if (item && item.timeZone !== exitMetadata.timeZone) {
        await discardChromium(item);
        item = undefined;
      }
      phases.early = item ? 1 : 0;
      item ??= await launchChromium(id, egress, options, exitMetadata.timeZone);
      phase("spawn");
      if (
        stopping ||
        desired.get(egress.id) !== egress.target ||
        hasExited(egress.child) ||
        hasExited(item.child)
      )
        throw new Error("Browser start cancelled");
      browsers.set(id, item);
      const browser = item;
      item.child.once("exit", () => closeIfCurrent(browser));
      return { socketPath: item.socketPath, proxyUrl: egress.proxyUrl, ...exitMetadata, phases };
    } catch (error) {
      item ??= await launching?.catch(() => undefined);
      if (item && browsers.get(id) !== item) await discardChromium(item);
      if (desired.get(egress.id) === egress.target) await removeNetwork(egress.id);
      throw error;
    }
  };
  /** @param {IncomingMessage} request */
  const authorized = (request) => {
    const [, credentials = ""] =
      /^Basic (.+)$/i.exec(request.headers["proxy-authorization"] ?? "") ?? [];
    return tokens.get(Buffer.from(credentials, "base64").toString().split(":", 1)[0] ?? "");
  };
  // CPA containers have only an internal network; this authenticated proxy is their sole exit.
  const proxy = httpServer((request, response) => {
    const item = authorized(request);
    if (!item) {
      response.writeHead(407);
      response.end();
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    const upstream = httpRequest(
      {
        host: item.info.peerIp,
        port: item.port,
        method: request.method,
        path: request.url,
        headers,
      },
      (incoming) => {
        response.writeHead(incoming.statusCode ?? 502, incoming.headers);
        // Unlike pipe(), this ends a response whose upstream broke off.
        pipeline(incoming, response, () => {});
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    response.once("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  proxy.on("connect", (request, socket, head) => {
    // First of all: a client that resets the connection, even while it is refused, would
    // otherwise end the broker.
    socket.on("error", () => socket.destroy());
    const item = authorized(request);
    if (!item) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const upstream = connectSocket({ host: item.info.peerIp, port: item.port }, () => {
      upstream.write(`CONNECT ${request.url} HTTP/1.1\r\nHost: ${request.url}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });
  await listen(proxy, { host: "0.0.0.0", port: proxyPort });
  await rm(socketPath, { force: true });
  /** @type {(networkId: string) => ExitHealth} */
  const healthOf = (networkId) => desired.get(networkId)?.health ?? { status: "unchecked" };
  /** @type {(networkId: string) => Promise<ExitHealth>} */
  const checkNetwork = async (networkId) => {
    const item = networks.get(networkId);
    if (!item)
      return { status: "error", checkedAt: Date.now(), error: "出口未运行，请重新打开后重试" };
    await metadataForNetwork(item, true).catch(() => {});
    return healthOf(networkId);
  };
  /** @type {(id: string, health: ExitHealth) => ExitHealth} */
  const withBrowserZone = (id, health) => {
    const browser = browsers.get(id);
    return browser ? { ...health, browserTimeZone: browser.timeZone } : health;
  };
  /** @type {RuntimeClient["resolveBrowser"]} */
  const resolveHost = async (id, hostname) => {
    const browser = browsers.get(id);
    if (!browser || !hostname) throw new Error("Browser resolver unavailable");
    return browser.hosts.lookup(hostname);
  };
  /**
   * What the gateway's client (egress/runtime-client.ts) calls, checked against its types.
   * @satisfies {RuntimeClient}
   */
  const runtime = {
    startEgress: async (id, node) => {
      const { proxyUrl, externalProxyUrl } = await ensureNetwork(`node-${id}`, node);
      return { proxyUrl, externalProxyUrl };
    },
    stopEgress: (id) => removeNetwork(`node-${id}`),
    timeZoneForEgress: async (id) => {
      const item = networks.get(`node-${id}`);
      if (!item) throw new Error("Egress network is not running");
      return metadataForNetwork(item);
    },
    egressStatus: async (id) => healthOf(`node-${id}`),
    checkEgress: (id) => checkNetwork(`node-${id}`),
    checkBrowser: async (id) => withBrowserZone(id, await checkNetwork(`browser-${id}`)),
    resolveBrowser: resolveHost,
  };
  /** @type {Record<string, (id: string, request: IncomingMessage, url: URL) => Promise<unknown>>} */
  const routes = {
    "POST /egress/start": async (id, request) =>
      runtime.startEgress(id, (await jsonBody(request)).node),
    "DELETE /egress": (id) => runtime.stopEgress(id),
    "POST /egress/timezone": (id) => runtime.timeZoneForEgress(id),
    "GET /egress/status": (id) => runtime.egressStatus(id),
    "POST /egress/check": (id) => runtime.checkEgress(id),
    "POST /browsers/prepare": async (id, request) => prepareBrowser(id, await jsonBody(request)),
    "POST /browsers/start": async (id, request) => startBrowser(id, await jsonBody(request)),
    "DELETE /browsers": (id) => closeBrowser(id),
    "GET /browsers/status": async (id) => withBrowserZone(id, healthOf(`browser-${id}`)),
    "POST /browsers/check": (id) => runtime.checkBrowser(id),
    "GET /browsers/resolve": (id, _request, url) =>
      runtime.resolveBrowser(id, url.searchParams.get("hostname") ?? ""),
  };
  const api = httpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "", "http://runtime");
      const [, type, id = "", action = ""] =
        /^\/(egress|browsers)\/([a-zA-Z0-9-]{1,64})(\/[a-z]+)?$/.exec(url.pathname) ?? [];
      const route = routes[`${request.method} /${type}${action}`];
      if (!route) {
        response.writeHead(404);
        response.end();
        return;
      }
      const result = (await route(id, request, url)) ?? { ok: true };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    } catch (/** @type {any} */ error) {
      // Config errors may contain credentials. Keep broker failures free of request contents.
      const timeZoneError = error instanceof ExitTimeZoneError;
      const known = timeZoneError || error.code === "BROWSER_ENGINE_MISSING";
      response.writeHead(known ? 503 : 500, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          known
            ? { error: error.message, code: error.code }
            : { error: "Browser network runtime failed" },
        ),
      );
      // An exit error's message is the gateway's own text (an HTTP status at most), which tells a
      // proxy that answered by itself (502) from a provider's refusal (429).
      console.error(
        "Profile runtime operation failed:",
        error.code ?? error.name,
        ...(timeZoneError ? [error.message] : []),
      );
    }
  });
  await listen(api, socketPath);
  await chmod(socketPath, 0o600);
  await chown(socketPath, uid, uid);
  return {
    async close() {
      stopping = true;
      for (const target of desired.values()) clearTimeout(target.timer);
      desired.clear();
      tokens.clear();
      api.close();
      proxy.close();
      for (const id of [...browsers.keys(), ...startingBrowsers.keys()])
        void closeBrowser(id).catch(() => {});
      await Promise.allSettled([...closingBrowsers.values()]);
      await Promise.allSettled([...pending.values()]);
      await Promise.allSettled([...networks.keys()].map(removeNetwork));
      await rm(socketPath, { force: true });
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { createMihomoConfig } = await import("../packages/gateway/src/egress/mihomo.ts");
  const { validateProxy } = await import("../packages/gateway/src/egress/subscription.ts");
  const broker = await startProfileBroker({
    createConfig: createMihomoConfig,
    secret: await persistentSecret("/data/runtime/secret"),
    validateNode: validateProxy,
    // Tests point the exit's address and time zone lookup at a local fixture.
    geoUrl: process.env.MIRROR_EXIT_LOOKUP_URL || undefined,
  });
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, async () => {
      await broker.close();
      process.exit(0);
    });
}
