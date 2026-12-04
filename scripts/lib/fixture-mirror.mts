// The in-process mirror the input smokes (composer, mobile, tap-target) build around one page:
// the page in a temporary Chrome with the real recorder, commands to it, and what the gateway
// says to a viewer first. The recorder is the bundle createAgentBundle makes, injected before
// the page's own scripts as the gateway injects it. Each smoke keeps its own TabHub, its own
// createInputRelay (the gateway's, with all its hooks) and its own per-run hooks.
import { createRequire } from "node:module";
import type { CDPSession, Page } from "playwright";
import { createAgentBundle } from "../../packages/agent/dist/index.js";
import {
  ChunkReassembler,
  type AgentCmdInput,
  type AgentMsg,
  type CmdRes,
  type Up,
} from "../../packages/protocol/src/index";
import type { TabHub } from "../../packages/gateway/src/hub/tabhub";

const require = createRequire(new URL("../../packages/gateway/package.json", import.meta.url));
/** The ws package the gateway serves its viewers with. */
export const { WebSocketServer } = require("ws");

/** The viewer messages that go to the input relay. */
export const INPUT_TYPES: readonly string[] = ["ptr", "key", "text", "value", "scroll", "ime"];

export type SendCmd = (tab: string, command: AgentCmdInput) => Promise<CmdRes>;

/**
 * Opens url in remote with the recorder: exposes the page's channel, injects the recorder, serves
 * html at url, loads it and waits for the recorder, in that order. Command results answer
 * sendCmd; every other message goes to onMessage.
 */
export async function recordPage(
  remote: Page,
  options: {
    url: string;
    html: string;
    onMessage: (message: AgentMsg) => void;
    /** How long a command may take before it fails. */
    commandTimeoutMs?: number;
    /** Runs before each command is sent (after it got its id). */
    beforeCommand?: (command: AgentCmdInput) => Promise<void> | void;
  },
): Promise<{ sendCmd: SendCmd; cdp: CDPSession }> {
  const { url, html, onMessage, commandTimeoutMs = 5_000, beforeCommand } = options;
  const chunks = new ChunkReassembler();
  const pending = new Map<number, (reply: CmdRes) => void>();
  let reqId = 0;
  await remote.exposeFunction("__mirror_emit", (payload: string) => {
    const message = chunks.add(payload);
    if (!message) return;
    if (message.kind === "cmdres") {
      pending.get(message.reqId)?.(message);
      return;
    }
    onMessage(message as AgentMsg);
  });
  await remote.addInitScript({ content: createAgentBundle({ canvas: { enabled: false } }) });
  await remote.route(url, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await remote.goto(url);
  await remote.waitForFunction(() => typeof (window as any).__mirror_cmd === "function");
  const cdp = await remote.context().newCDPSession(remote);
  const sendCmd: SendCmd = async (_tab, command) => {
    const id = ++reqId;
    await beforeCommand?.(command);
    let timer: ReturnType<typeof setTimeout>;
    const response = new Promise<CmdRes>((resolve, reject) => {
      pending.set(id, resolve);
      timer = setTimeout(() => reject(new Error("fixture command timed out")), commandTimeoutMs);
    });
    try {
      const [result] = await Promise.all([
        response,
        remote.evaluate(
          ({ command, id }) => (window as any).__mirror_cmd({ ...command, reqId: id }),
          { command, id },
        ),
      ]);
      return result;
    } finally {
      clearTimeout(timer!);
      pending.delete(id);
    }
  };
  return { sendCmd, cdp };
}

/**
 * The gateway's first messages to a viewer that drives: hello (caps only when there are any),
 * the one tab, and, given a hub, the tab's state.
 */
export function greetViewer(
  send: (text: string) => void,
  greeting: {
    viewerId: string;
    sessionId?: string;
    caps?: readonly string[];
    tab: string;
    title: string;
    url: string;
    hub?: TabHub;
  },
): void {
  const { viewerId, sessionId = "client-1", caps = [], tab, title, url, hub } = greeting;
  send(
    JSON.stringify({
      t: "hello",
      viewerId,
      role: "driver",
      sessionId,
      serverTs: Date.now(),
      ...(caps.length > 0 ? { caps } : {}),
    }),
  );
  send(JSON.stringify({ t: "tabs", tabs: [{ id: tab, title, url, active: true }] }));
  if (hub) for (const down of hub.joinPayload()) send(JSON.stringify(down));
}

/** Answers a ping with its pong; whether it was one. */
export function answerPing(send: (text: string) => void, message: Up): boolean {
  if (message.t !== "ping") return false;
  send(
    JSON.stringify({ t: "pong", id: message.id, sentTs: message.sentTs, serverTs: Date.now() }),
  );
  return true;
}

/** A viewer's new size, as the gateway applies it: the hub, the page, then a fresh snapshot. */
export async function applyView(
  view: { w: number; h: number },
  hub: TabHub,
  remote: Page,
): Promise<void> {
  hub.viewport = { w: view.w, h: view.h, dpr: 1 };
  await remote.setViewportSize({ width: view.w, height: view.h });
  hub.requestSnapshot("viewport");
}
