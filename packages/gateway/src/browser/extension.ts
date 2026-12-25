/**
 * The gateway's one extension in each profile's browser, for what only an extension can do: zoom a
 * single tab (browser-zoom.ts), answer a site's passkey request (passkey/channel.ts) and, beside the
 * Claude extension, tell the tab groups (tab-groups.ts). Pages cannot see it. It is loaded over the
 * private debugging pipe.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PASSKEY_WORKER, type Extension as PasskeyExtension } from "../passkey/channel";
import { withDeadline } from "../deadline";
import { ZOOM_WORKER } from "./browser-zoom";
import type { BrowserHandle } from "./launch";
import { TAB_GROUPS_WORKER } from "./tab-groups";

const ANSWER_MS = 3_000;

export interface Extension extends PasskeyExtension {
  /** Runs a function (its source) in the worker and returns what it resolves to. */
  call(source: string, ...args: string[]): Promise<unknown>;
}

/**
 * Rejects where the browser cannot load one, as on a remote browser. With `besideClaude` it can tell
 * whether that extension is installed (claude-extension.ts), and tells the tab groups.
 */
export async function installExtension(
  browser: Pick<BrowserHandle, "send" | "sendBrowser" | "attachExtension">,
  directory: string,
  browserDirectory = directory,
  besideClaude = false,
): Promise<Extension> {
  const { sendBrowser } = browser;
  if (!sendBrowser) throw new Error("This browser has no root session");
  // The folder itself stays: the browser's file system has it mounted (browser-filesystem.sh).
  await mkdir(directory, { recursive: true });
  const worker = ZOOM_WORKER + PASSKEY_WORKER + (besideClaude ? TAB_GROUPS_WORKER : "");
  // Named after its content: Chrome keeps running the worker it registered first under a name.
  const workerFile = `worker-${createHash("sha256").update(worker).digest("hex").slice(0, 12)}.js`;
  for (const old of await readdir(directory))
    if (old !== workerFile) await rm(join(directory, old), { recursive: true });
  await writeFile(join(directory, workerFile), worker);
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Mirror",
      version: "1",
      permissions: [
        "tabs",
        "debugger",
        "webAuthenticationProxy",
        ...(besideClaude ? ["management", "tabGroups"] : []),
      ],
      background: { service_worker: workerFile },
    }),
  );
  const reload = () => sendBrowser("Extensions.loadUnpacked", { path: browserDirectory });
  const { id } = (await reload()) as { id: string };
  const attach = async () => browser.attachExtension?.(id);
  return {
    attach,
    reload,
    async call(source, ...args) {
      const session = await attach();
      if (session === undefined) throw new Error("The extension's worker is not there");
      try {
        const answer = browser.send(session, "Runtime.evaluate", {
          expression: `(${source})(${args.map((arg) => JSON.stringify(arg)).join()})`,
          awaitPromise: true,
          returnByValue: true,
        }) as Promise<{ result: { value: unknown }; exceptionDetails?: { text: string } }>;
        // A worker that is being stopped never answers.
        const { result, exceptionDetails } = await withDeadline(
          answer,
          ANSWER_MS,
          "The extension's worker did not answer",
        );
        if (exceptionDetails) throw new Error(exceptionDetails.text);
        return result.value;
      } finally {
        await sendBrowser("Target.detachFromTarget", { sessionId: session }).catch(() => {});
      }
    },
  };
}
