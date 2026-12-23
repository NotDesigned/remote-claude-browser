import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeDown, encodeMsg, type Down } from "@mirror/protocol";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { VoiceTarget } from "../browser/account-pool";
import { createViewerHub, type ViewerHubDeps } from "./viewer-hub";

it("forgets which tabs use the microphone when they close or their session stops", async () => {
  const server = createServer();
  const hub = createViewerHub({
    server,
    e2e: true,
    publicOrigin: undefined,
    access: {} as ViewerHubDeps["access"],
    upgradeSignedIn: () => false,
    registry: {
      get: () => undefined,
      ensure: async () => {
        throw new Error("no runtime");
      },
      isClosing: () => false,
      sids: () => [][Symbol.iterator](),
    },
    sessions: { get: () => undefined },
    pixelCapacity: {} as ViewerHubDeps["pixelCapacity"],
    status: () => ({}) as ReturnType<ViewerHubDeps["status"]>,
    touch: () => undefined,
    build: () => undefined,
    isStopping: () => false,
    report: () => undefined,
  });
  const account = { browser: {}, sessionTargets: new Map() } as unknown as VoiceTarget;
  try {
    hub.onVoice("s1", "tab-a", { mic: true }, account);
    hub.onVoice("s1", "tab-b", { mic: true }, account);
    hub.onVoice("s2", "tab-c", { mic: true }, account);
    expect(hub.micTabCount).toBe(3);
    hub.forgetTab("s1", "tab-a");
    expect(hub.micTabCount).toBe(2);
    hub.disconnectSession("s1", false);
    expect(hub.micTabCount).toBe(1);
    hub.onVoice("s2", "tab-c", { mic: false }, account);
    expect(hub.micTabCount).toBe(0);
  } finally {
    await hub.close?.();
  }
});

it("shows a passkey card to whoever drives the session, again when they come back", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const runtime = {
    sid: "s1",
    tabs: { hubs: () => [], activeTabId: "T1", tabsMessage: async () => ({ t: "tabs", tabs: [] }) },
    recovery: { status: () => [] },
    viewport: { removeViewer: () => undefined },
    input: { valueStatusMessages: () => [] },
    pixels: { modeFor: () => "dom" },
    account: { identity: { screen: undefined } },
  };
  const card: Down = {
    t: "passkey-ask",
    tab: "T1",
    id: "p1",
    origin: "https://claude.ai",
    kind: "create",
    name: "me@example.com",
    savable: true,
    options: "{}",
  };
  const answers: unknown[][] = [];
  const hub = createViewerHub({
    server,
    e2e: true,
    publicOrigin: undefined,
    access: {
      sessionGrant: () => ({ runtime }),
      ownsSession: () => true,
      currentUser: () => ({ id: "u1" }),
    } as unknown as ViewerHubDeps["access"],
    upgradeSignedIn: () => true,
    registry: {
      get: () => runtime,
      ensure: async () => runtime,
      isClosing: () => false,
      sids: () => ["s1"][Symbol.iterator](),
    } as unknown as ViewerHubDeps["registry"],
    sessions: { get: () => undefined },
    pixelCapacity: {
      available: () => true,
      holder: () => undefined,
    } as unknown as ViewerHubDeps["pixelCapacity"],
    status: () => ({ t: "server-status" }) as unknown as ReturnType<ViewerHubDeps["status"]>,
    touch: () => undefined,
    passkeys: {
      resend: (sid) => void hub.sendDriver(sid, card),
      answer: (...answer) => void answers.push(answer),
    },
    build: () => undefined,
    isStopping: () => false,
    report: () => undefined,
  });
  const connect = async (key: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?sid=s1&connectionKey=${key}`, {
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    const received: Down[] = [];
    socket.on("message", (data) => received.push(decodeDown(data.toString())));
    await vi.waitFor(() => expect(received.map(({ t }) => t)).toContain("tabs"));
    return { socket, received };
  };
  try {
    expect(hub.sendDriver("s1", card)).toBe(false);
    const first = await connect("a");
    // After `hello`, which starts the viewer anew.
    expect(first.received.filter(({ t }) => t === "hello" || t === "passkey-ask")).toEqual([
      expect.objectContaining({ t: "hello", role: "driver" }),
      card,
    ]);
    const second = await connect("b");
    expect(second.received).toContainEqual(card);
    expect(hub.sendDriver("s2", card)).toBe(false);

    const answer = { error: "NotAllowedError" } as const;
    second.socket.send(encodeMsg({ t: "passkey-answer", id: "p1", answer }));
    await vi.waitFor(() => expect(answers).toEqual([["s1", "p1", answer]]));
  } finally {
    await hub.close();
    server.close();
  }
});
