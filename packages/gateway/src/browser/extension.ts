/**
 * The gateway's one extension in each profile's browser, for what only an extension can do: zoom a
 * single tab (browser-zoom.ts) and answer a site's passkey request (passkey/channel.ts). Pages
 * cannot see it. It is loaded over the private debugging pipe.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PASSKEY_WORKER, type Extension } from "../passkey/channel";
import { ZOOM_EXTENSION_WORKER } from "./browser-zoom";
import type { BrowserHandle } from "./launch";

const WORKER = ZOOM_EXTENSION_WORKER + PASSKEY_WORKER;
/** Named after its content: Chrome keeps running the worker it registered first under a name. */
const WORKER_FILE = `worker-${createHash("sha256").update(WORKER).digest("hex").slice(0, 12)}.js`;

/** Rejects where the browser cannot load one, as on a remote browser. */
export async function installExtension(
  browser: Pick<BrowserHandle, "sendBrowser" | "attachExtension">,
  directory: string,
  browserDirectory = directory,
): Promise<Extension> {
  const { sendBrowser } = browser;
  if (!sendBrowser) throw new Error("This browser has no root session");
  // The folder itself stays: the browser's file system has it mounted (browser-filesystem.sh).
  await mkdir(directory, { recursive: true });
  for (const old of await readdir(directory))
    if (old !== WORKER_FILE) await rm(join(directory, old), { recursive: true });
  await writeFile(join(directory, WORKER_FILE), WORKER);
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Mirror",
      version: "1",
      permissions: ["tabs", "webAuthenticationProxy"],
      background: { service_worker: WORKER_FILE },
    }),
  );
  const reload = () => sendBrowser("Extensions.loadUnpacked", { path: browserDirectory });
  const { id } = (await reload()) as { id: string };
  return { attach: async () => browser.attachExtension?.(id), reload };
}
