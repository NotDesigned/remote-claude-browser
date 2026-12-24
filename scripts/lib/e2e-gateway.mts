// A real gateway process for the smokes that drive one end to end (two-client, passkey, rtc-media).
//
// It runs in E2E mode (MIRROR_E2E=1, which turns access control off) and so only ever on
// 127.0.0.1, with NODE_ENV=test: the gateway refuses E2E mode under NODE_ENV=production. It never
// reaches a deployment's private pieces: BROWSER_CDP_URL, CPA_BROKER_SOCKET and
// MIRROR_RUNTIME_SOCKET are blank whatever the environment says. Every data path (the browser
// profile, the accounts directory, the users database) is inside the caller's temporary
// directory, which stop() removes together with the gateway's process group.
import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { viewerDist } from "../viewer-dist.mjs";
import { chromePath } from "./chrome.mjs";
import { delay } from "./wait.mts";

/** A port on 127.0.0.1 that nothing listened on a moment ago. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface E2EGateway {
  origin: string;
  child: ChildProcess;
  /** The newest output, at most logLimit characters. */
  logs(): string;
  /** Until /healthz answers; fails at once if the gateway exits first. */
  ready(timeoutMs: number, pollMs?: number): Promise<void>;
  /** SIGTERM to the process group, up to 5 s for it to exit, SIGKILL to the group, then the
   * temporary directory is removed. */
  stop(): Promise<void>;
  /** SIGTERM, and as long as it takes: another gateway may then go on with its data. */
  end(): Promise<void>;
}

export async function startE2EGateway(options: {
  /** The caller's temporary directory, which holds every data path and which stop() removes. */
  temp: string;
  /** MIRROR_ACCESS_PASSWORD: a fixture-only value. */
  password: string;
  /** The caller's own settings (headful, RTC, idle grace, start URL…). */
  env?: Record<string, string>;
  /** pnpm's arguments; by default the gateway's source through tsx. */
  command?: string[];
  port?: number;
  /** Where viewers reach it, when that is a proxy on 127.0.0.1 in front of it. */
  publicPort?: number;
  logLimit?: number;
}): Promise<E2EGateway> {
  const { temp, password, logLimit = 32_768 } = options;
  const port = options.port ?? (await freePort());
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn("pnpm", options.command ?? ["exec", "tsx", "packages/gateway/src/main.ts"], {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      CHROME_PATH: chromePath(),
      VIEWER_DIST_ROOT: viewerDist(),
      ...options.env,
      // Not the caller's to change.
      NODE_ENV: "test",
      MIRROR_E2E: "1",
      GATEWAY_HOST: "127.0.0.1",
      GATEWAY_PORT: String(port),
      MIRROR_PUBLIC_ORIGIN: `http://127.0.0.1:${options.publicPort ?? port}`,
      MIRROR_ACCESS_PASSWORD: password,
      BROWSER_CDP_URL: "",
      CPA_BROKER_SOCKET: "",
      MIRROR_RUNTIME_SOCKET: "",
      CHROME_USER_DATA_DIR: join(temp, "profile"),
      MIRROR_ACCOUNTS_DIR: join(temp, "accounts"),
      MIRROR_USERS_DB: join(temp, "users.sqlite"),
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-logLimit);
    });
  return {
    origin,
    child,
    logs: () => output,
    async ready(timeoutMs, pollMs = 100) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(
            `The gateway exited (${child.exitCode ?? child.signalCode}) before /healthz answered`,
          );
        try {
          const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1000) });
          if (health.ok) return;
        } catch {}
        await delay(pollMs);
      }
      throw new Error("Timed out waiting for gateway health");
    },
    async end() {
      process.kill(-child.pid!, "SIGTERM");
      // pnpm goes at once, and the gateway behind it once its browsers have.
      for (;;) {
        await delay(20);
        try {
          process.kill(-child.pid!, 0);
        } catch {
          return;
        }
      }
    },
    async stop() {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
        if (child.exitCode === null && child.signalCode === null)
          await Promise.race([
            new Promise<void>((done) => child.once("exit", () => done())),
            delay(5_000),
          ]);
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      // Chromium may still write a last file.
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
