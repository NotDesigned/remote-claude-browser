import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the viewer's build is served from. */
export function viewerRoot(env: NodeJS.ProcessEnv): string {
  return env.VIEWER_DIST_ROOT ?? fileURLToPath(new URL("../../viewer/dist", import.meta.url));
}

/**
 * Only a reverse proxy on the same host (Caddy, or the SSH tunnel endpoint it feeds) may set
 * X-Forwarded-For. Without this every proxied client shares 127.0.0.1, so one bad password
 * attempt would back off every user at once.
 */
export const LOOPBACK_PROXIES = ["127.0.0.1", "::1"];

/** In a container the proxy arrives from a network address, named by MIRROR_TRUSTED_PROXIES. */
export function trustedProxies(env: NodeJS.ProcessEnv): string[] {
  const named = (env.MIRROR_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return [...LOOPBACK_PROXIES, ...named];
}

export function gatewayHost(env: NodeJS.ProcessEnv): string {
  return env.GATEWAY_HOST ?? "127.0.0.1";
}

/** Written by the viewer build next to its page; see packages/viewer/vite.config.ts. */
export const VIEWER_BUILD_FILE = "build-id.txt";

/**
 * The build of the viewer this gateway serves, which every `hello` carries so a page loaded
 * before a deploy knows to reload. Undefined without a built viewer (development).
 */
export function viewerBuildId(root: string): string | undefined {
  try {
    const id = readFileSync(join(root, VIEWER_BUILD_FILE), "utf8").trim();
    return /^[\w.+-]{1,128}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export async function registerViewerStatic(app: FastifyInstance, root: string): Promise<boolean> {
  if (!existsSync(root)) return false;
  await app.register(fastifyStatic, {
    root,
    // The viewer build writes .br and .gz beside each script and style sheet (see
    // packages/viewer/vite.config.ts): a phone gets about a third of the bytes, and a proxy in
    // front compresses nothing again.
    preCompressed: true,
    cacheControl: false,
    // @fastify/static 10 passes the Fastify reply here, despite typings naming the raw response.
    setHeaders(response, filePath) {
      const value = staticCacheControl(filePath);
      const target = response as unknown as {
        header?(name: string, value: string): unknown;
        setHeader?(name: string, value: string): unknown;
      };
      if (typeof target.header === "function") target.header("cache-control", value);
      else target.setHeader?.("cache-control", value);
    },
  });
  return true;
}

/**
 * Vite names everything under assets/ by content hash, so those files never change and need no
 * revalidation round trip through the tunnel. Pages keep revalidating to pick up new builds.
 * Everything sits behind the access gate, so shared caches must not keep it.
 */
export function staticCacheControl(filePath: string): string {
  return /[\\/]assets[\\/][^\\/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+(\.br|\.gz)?$/.test(filePath)
    ? "private, max-age=31536000, immutable"
    : "private, no-cache";
}
