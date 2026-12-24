/**
 * Browser-agent injection pipeline.
 *
 * Every attached page or iframe target arrives paused (waitForDebuggerOnStart) and gets, in this
 * order:
 *   Page.enable -> the first document's script world -> the caller's per-target preparation (phone
 *   emulation, theme) -> isolated bridge + MAIN agent new-document scripts ->
 *   Runtime.runIfWaitingForDebugger ->
 *   isolated worlds with context-scoped bindings for the current frame tree.
 * This file's commands up to the resume are sent in order and awaited only after it: a page opened
 * in a new window does not answer until it is resumed. The isolated worlds come after the resume as
 * Page.createIsolatedWorld can wait on a paused out-of-process child while its parent waits for that
 * child to load. `runImmediately: true` covers a document that already loaded before the attach.
 *
 * Runtime.enable is never sent: Runtime.bindingCalled works without it. Both bindings are added
 * only in the isolated bridge world, so no CDP binding ever appears in MAIN.
 *
 * Gotchas: Runtime.bindingCalled fires per execution context — dedupe by msgId. Commands and node
 * handles use Runtime.callFunctionOn against the acquired per-document bridge RemoteObject.
 */
import { DEFAULT_CANVAS_SITES } from "@mirror/protocol";
import { createAgentBundle, DEFAULT_AGENT_CONFIG } from "@mirror/agent";

import type { TargetRef } from "../types";
import {
  agentBridgeChannel,
  ensureAgentBridgeChannel,
  isolatedAgentBridgeSource,
  type AgentBridgeChannel,
} from "./bridge";
import type { BrowserHandle } from "./launch";

/** MIRROR_CANVAS_SITES: comma-separated, "none" for no sites, unset for the challenge providers. */
export function canvasSites(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") return [...DEFAULT_CANVAS_SITES];
  if (value.trim() === "none") return [];
  return value
    .split(",")
    .map((site) => site.trim())
    .filter((site) => site !== "");
}

/**
 * Chromium's page for an address that failed to load lives in a process that may show nothing else,
 * and kills it if a frame there commits anything. The recorder makes a blank iframe to get clean
 * prototypes, so running on that page takes the tab down. The viewer says the page failed instead.
 */
export function skipOnErrorPage(source: string): string {
  return `if (location.protocol !== "chrome-error:") {\n${source}\n}`;
}

const injections = new WeakMap<BrowserHandle, Map<string, Promise<void>>>();
/** Per browser: target id -> the stitch key its frames use. */
const stitchKeys = new WeakMap<BrowserHandle, Map<string, string>>();

/**
 * The name under which the frames of one tab message each other (stitch requests, a child's rrweb
 * events). Frames in other processes have their own sessions and bridge names but must agree on
 * this one, so an out-of-process frame takes the key of the target it was attached under, and each
 * tab (each page target, popups included) mints its own: 12 random base36 characters, never a fixed
 * name a page could look for. Every frame in the tab sees it, third-party ones too, so it must not
 * outlive the tab: a key shared by the whole browser would let a frame embedded on two sites link
 * the visits. Empty with MIRROR_AGENT_HARDENING=0, which keeps the fixed names.
 */
export function stitchKeyFor(
  browser: BrowserHandle,
  target: Pick<TargetRef, "targetId" | "type" | "parentTargetId">,
): string {
  if (process.env.MIRROR_AGENT_HARDENING === "0") return "";
  let keys = stitchKeys.get(browser);
  if (keys === undefined) {
    keys = new Map();
    stitchKeys.set(browser, keys);
  }
  const existing = keys.get(target.targetId);
  if (existing !== undefined) return existing;
  const inherited =
    target.type === "iframe" && target.parentTargetId !== undefined
      ? keys.get(target.parentTargetId)
      : undefined;
  const key = inherited ?? mintStitchKey();
  keys.set(target.targetId, key);
  return key;
}

function mintStitchKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte, index) =>
    // Letters first, so it reads as a name; base36 after.
    index === 0 ? String.fromCharCode(97 + (byte % 26)) : (byte % 36).toString(36),
  ).join("");
}
const rebindingBrowsers = new WeakSet<BrowserHandle>();

interface FrameTree {
  frame: { id: string };
  childFrames?: FrameTree[];
}

async function bindIsolatedBridgeWorld(
  browser: BrowserHandle,
  sessionId: string,
  frameId: string,
  channel: AgentBridgeChannel,
): Promise<void> {
  const created = (await browser.send(sessionId, "Page.createIsolatedWorld", {
    frameId,
    worldName: channel.worldName,
    grantUniveralAccess: false,
  })) as { executionContextId?: number };
  if (created.executionContextId === undefined) {
    throw new Error(`Could not create recorder bridge world for frame ${frameId}`);
  }
  await browser.send(sessionId, "Runtime.addBinding", {
    name: channel.bindingName,
    executionContextId: created.executionContextId,
  });
  await browser.send(sessionId, "Runtime.addBinding", {
    name: channel.rtcBindingName,
    executionContextId: created.executionContextId,
  });
}

/** The frame reached its next document between two commands, and its navigation binds that one. */
function frameMovedOn(error: unknown): boolean {
  return /Cannot find (?:execution )?context|No frame for given id|Frame with the given id/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function bindCurrentFrameTree(
  browser: BrowserHandle,
  sessionId: string,
  channel: AgentBridgeChannel,
): Promise<void> {
  const response = (await browser.send(sessionId, "Page.getFrameTree")) as {
    frameTree?: FrameTree;
  };
  if (response.frameTree === undefined) throw new Error("Page.getFrameTree returned no frame tree");
  const pending = [response.frameTree];
  while (pending.length > 0) {
    const tree = pending.shift()!;
    await bindIsolatedBridgeWorld(browser, sessionId, tree.frame.id, channel).catch(
      (error: unknown) => {
        if (!frameMovedOn(error)) throw error;
      },
    );
    pending.push(...(tree.childFrames ?? []));
  }
}

function ensureNavigationRebinding(browser: BrowserHandle): void {
  if (rebindingBrowsers.has(browser)) return;
  rebindingBrowsers.add(browser);
  browser.onSessionEvent("Page.frameNavigated", (sessionId, event) => {
    const channel = agentBridgeChannel(browser, sessionId);
    if (channel === undefined) return;
    // The MAIN agent can safely queue while this page-invisible world is created after commit.
    void bindIsolatedBridgeWorld(browser, sessionId, event.frame.id, channel).catch(
      () => undefined,
    );
  });
}

function injectionsFor(browser: BrowserHandle): Map<string, Promise<void>> {
  let browserInjections = injections.get(browser);
  if (browserInjections !== undefined) return browserInjections;

  const created = new Map<string, Promise<void>>();
  injections.set(browser, created);
  ensureNavigationRebinding(browser);
  browser.onDetached((target) => {
    created.delete(target.sessionId);
    // A tab that is gone takes its key with it; a frame's goes with its own target.
    stitchKeys.get(browser)?.delete(target.targetId);
  });
  return created;
}

/** Inject once per flat session. Repeated callers share the same ordered attach promise. */
export function injectAgent(
  browser: BrowserHandle,
  target: TargetRef,
  prepare?: (target: TargetRef) => Promise<void>,
): Promise<void> {
  const browserInjections = injectionsFor(browser);

  const existing = browserInjections.get(target.sessionId);
  if (existing !== undefined) return existing;

  const injection = (async () => {
    const channel = ensureAgentBridgeChannel(browser, target.sessionId);
    const source = createAgentBundle({
      canvas: {
        ...DEFAULT_AGENT_CONFIG.canvas,
        enabled: process.env.MIRROR_CANVAS_SNAPSHOTS !== "0",
        sites: canvasSites(process.env.MIRROR_CANVAS_SITES),
      },
      bridge: {
        bindingName: channel.bindingName,
        rtcBindingName: channel.rtcBindingName,
        bridgeKey: channel.bridgeKey,
        outboundEventName: channel.outboundEventName,
        inboundEventName: channel.inboundEventName,
        nodeResponseEventName: channel.nodeResponseEventName,
        readyEventName: channel.readyEventName,
        stitchKey: stitchKeyFor(browser, target),
      },
      hardening: process.env.MIRROR_AGENT_HARDENING !== "0",
    });
    // A page opened in a new window does not answer these until it is resumed, so they are sent in
    // order and only then awaited. Awaiting each one left that window blank until the protocol timed
    // out. The session delivers them in the order they were sent.
    const replies: Promise<unknown>[] = [];
    const send = (method: string, params?: Record<string, unknown>): void => {
      const reply = browser.send(target.sessionId, method, params);
      reply.catch(() => undefined);
      replies.push(reply);
    };
    send("Page.enable");
    // A new window's first document has no script world yet. Asking for a script to run at once would
    // make it, which runs the scripts of every new document, and then run that script again. A window
    // on its way to another site refuses this one, and has no use for it: nobody waits for it.
    void browser
      .send(target.sessionId, "Runtime.evaluate", { expression: "0" })
      .catch(() => undefined);
    await prepare?.(target);
    send("Page.addScriptToEvaluateOnNewDocument", {
      source: isolatedAgentBridgeSource(channel),
      worldName: channel.worldName,
      runImmediately: true,
    });
    send("Page.addScriptToEvaluateOnNewDocument", {
      source: skipOnErrorPage(source),
      runImmediately: true,
    });
    // Resume before creating the current isolated world: Page.createIsolatedWorld can wait on a
    // debugger-paused OOPIF, while its parent waits for that child to finish loading. The MAIN
    // agent queues safely until the context-scoped bridge becomes ready.
    send("Runtime.runIfWaitingForDebugger");
    await Promise.all(replies);
    // Runtime.bindingCalled does not require Runtime.enable. Scope both native bindings to the
    // isolated bridge context so no CDP binding property is ever installed in MAIN.
    await bindCurrentFrameTree(browser, target.sessionId, channel);
  })();
  browserInjections.set(target.sessionId, injection);
  return injection;
}
