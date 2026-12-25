/**
 * The gateway's one extension in each profile's browser, for what only an extension can do: zoom a
 * single tab (browser-zoom.ts), tell and change which window it is in, answer a site's passkey request
 * (passkey/channel.ts) and, beside the Claude extension, tell the tab groups (tab-groups.ts). Pages
 * cannot see it. It is loaded over the private debugging pipe.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PASSKEY_WORKER, type Extension as PasskeyExtension } from "../passkey/channel";
import { withDeadline } from "../deadline";
import { ZOOM_WORKER } from "./browser-zoom";
import type { BrowserHandle } from "./launch";
import type { Bounds } from "./pixel-window";
import { TAB_GROUPS_WORKER } from "./tab-groups";

const ANSWER_MS = 3_000;

/** Only an extension knows which target is which tab. */
const PLACE = `async (id) => {
  const pages = new Map((await chrome.debugger.getTargets()).map((t) => [t.tabId, t.id]));
  const tab = [...pages].find(([, page]) => page === id)[0];
  const { windowId, active } = await chrome.tabs.get(tab);
  const others = (await chrome.tabs.query({ windowId })).filter((other) => other.id !== tab);
  return { front: active, beside: others.map((other) => pages.get(other.id)) };
}`;
/** A tab in a group would leave it, and with it Claude's hands (tab-groups.ts). */
const MOVE_OUT = `async (id, bounds) => {
  const { tabId } = (await chrome.debugger.getTargets()).find((target) => target.id === id);
  if ((await chrome.tabs.get(tabId)).groupId !== -1) return false;
  await chrome.windows.create({ tabId, focused: false, ...bounds });
  return true;
}`;
const UNGROUP = `async (id) => {
  const { tabId } = (await chrome.debugger.getTargets()).find((target) => target.id === id);
  const { groupId } = await chrome.tabs.get(tabId);
  if (groupId === -1) return;
  await chrome.tabs.ungroup((await chrome.tabs.query({ groupId })).map((tab) => tab.id));
}`;

export interface Extension extends PasskeyExtension {
  /** Runs a function (its source) in the worker and returns what it resolves to. */
  call(source: string, ...args: unknown[]): Promise<unknown>;
  /** Of a tab: the pages beside it in its window, and whether it is the one the window shows. */
  placeOf(targetId: string): Promise<{ beside: string[]; front: boolean }>;
  /** Moves a tab into a new window there; false for one in a tab group, which stays where it is. */
  moveOut(targetId: string, bounds: Required<Bounds>): Promise<boolean>;
  /** Ends a tab's group: all of its tabs stay, in none, and Claude no longer reaches them. */
  ungroup(targetId: string): Promise<void>;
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
  const call: Extension["call"] = async (source, ...args) => {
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
  };
  return {
    attach,
    reload,
    call,
    placeOf: (target) => call(PLACE, target) as ReturnType<Extension["placeOf"]>,
    moveOut: (target, bounds) => call(MOVE_OUT, target, bounds) as Promise<boolean>,
    ungroup: (target) => call(UNGROUP, target) as Promise<void>,
  };
}
