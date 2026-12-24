import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { VIEWER_REPLACED_CODE, decodeDown, encodeMsg, type Down } from "@mirror/protocol";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { VoiceTarget } from "../browser/account-pool";
import { createViewerHub, type ViewerHub, type ViewerHubDeps } from "./viewer-hub";

/** A hub that nobody connects to, for a session with this runtime. */
const createHub = (runtime?: unknown) =>
  createViewerHub({
    server: createServer(),
    e2e: true,
    publicOrigin: undefined,
    access: {} as ViewerHubDeps["access"],
    upgradeSignedIn: () => false,
    registry: {
      get: () => runtime,
      ensure: async () => {
        throw new Error("no runtime");
      },
      isClosing: () => false,
      sids: () => [][Symbol.iterator](),
    } as unknown as ViewerHubDeps["registry"],
    sessions: { get: () => undefined },
    pixelCapacity: {
      holder: () => ({ sid: "s1", tab: "T1" }),
    } as unknown as ViewerHubDeps["pixelCapacity"],
    status: () => ({}) as ReturnType<ViewerHubDeps["status"]>,
    touch: () => undefined,
    build: () => undefined,
    isStopping: () => false,
    report: () => undefined,
  });

it("a tab is left before its picture stops, and is in front again if no other one came", async () => {
  const steps: unknown[] = [];
  const runtime = {
    sid: "s1",
    browser: { ownsTarget: () => true },
    dialogs: { onFront: (tab: string) => steps.push(`${tab} in front`) },
    pixels: { handle: async ({ tab }: { tab: string }) => void steps.push(`${tab} stops`) },
    tabs: {
      activeTabId: "T1",
      async handle(_: unknown, before: () => Promise<void>) {
        await before();
        throw new Error("closed");
      },
    },
  };
  const hub = createHub(runtime);
  await expect(hub.activateTab("s1", "T2")).rejects.toThrow("closed");
  expect(steps).toEqual(["T2 in front", "T1 stops", "T1 in front"]);
  await hub.close();
});

it("forgets which tabs use the microphone when they close or their session stops", async () => {
  const hub = createHub();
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

/** Where the session's tab is: on its way to a site that has not answered. */
const ON_ITS_WAY: Down = {
  t: "chrome",
  tab: "T1",
  url: "https://claude.ai/",
  loading: true,
  canBack: false,
  canFwd: false,
};

/** A hub over one session, s1, that anyone may open; viewers connect to it over real sockets. */
async function oneSession(
  overrides: (hub: () => ViewerHub) => Partial<ViewerHubDeps> = () => ({}),
  own: { browser?: object; tabs?: object; pixels?: object; dialogs?: object } = {},
) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const runtime = {
    ...own,
    sid: "s1",
    tabs: {
      hubs: () => [],
      hubFor: () => undefined,
      activeTabId: "T1",
      tabsMessage: async () => ({ t: "tabs", tabs: [] }),
      ...own.tabs,
    },
    recovery: { status: () => [] },
    navigation: { states: () => [ON_ITS_WAY] },
    viewport: { removeViewer: () => undefined },
    input: { valueStatusMessages: () => [] },
    acks: { greet: () => ({}) },
    pixels: { modeFor: () => "dom", seenChanged: () => undefined, ...own.pixels },
    account: { identity: { screen: undefined } },
  };
  const hub: ViewerHub = createViewerHub({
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
    build: () => undefined,
    isStopping: () => false,
    report: () => undefined,
    ...overrides(() => hub),
  });
  return {
    hub,
    async connect(key: string) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?sid=s1&connectionKey=${key}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      const received: Down[] = [];
      socket.on("message", (data) => received.push(decodeDown(data.toString())));
      await vi.waitFor(() => expect(received.map(({ t }) => t)).toContain("tabs"));
      return { socket, received };
    },
    async close() {
      await hub.close();
      server.close();
    },
  };
}

it("tells whoever connects where each tab is, which was told to those connected then", async () => {
  const { connect, close } = await oneSession();
  try {
    expect((await connect("late")).received).toContainEqual(ON_ITS_WAY);
  } finally {
    await close();
  }
});

it("shows what a page asks to whoever drives the session, again when they come back", async () => {
  const card: Down = {
    t: "page-ask",
    tab: "T1",
    id: "p1",
    host: "claude.ai",
    kind: "passkey-create",
    name: "me@example.com",
    savable: true,
  };
  const answers: unknown[][] = [];
  const { hub, connect, close } = await oneSession((hub) => ({
    asks: {
      resend: (sid) => void hub().sendDriver(sid, card),
      answer: (...answer) => void answers.push(answer),
    },
  }));
  try {
    expect(hub.sendDriver("s1", card)).toBe(false);
    const first = await connect("a");
    // After `hello`, which starts the viewer anew.
    expect(first.received.filter(({ t }) => t === "hello" || t === "page-ask")).toEqual([
      expect.objectContaining({ t: "hello", role: "driver" }),
      card,
    ]);
    const second = await connect("b");
    expect(second.received).toContainEqual(card);
    expect(hub.sendDriver("s2", card)).toBe(false);

    second.socket.send(encodeMsg({ t: "page-answer", id: "p1", answer: true }));
    await vi.waitFor(() => expect(answers).toEqual([["s1", "p1", true, false]]));
  } finally {
    await close();
  }
});

it("opens Claude's panel while the tabs and a picture go on, and says when it could not", async () => {
  const steps: string[] = [];
  let opened = (_: string) => {},
    refused = (_: Error) => {};
  const { connect, close } = await oneSession(
    () => ({
      pixelCapacity: {
        available: () => true,
        holder: () => ({ sid: "s1", tab: "T1" }),
      } as unknown as ViewerHubDeps["pixelCapacity"],
    }),
    {
      browser: {
        ownsTarget: () => true,
        openClaudePanel: (tab: string) => {
          steps.push(`press on ${tab}`);
          return new Promise((resolve, reject) => ((opened = resolve), (refused = reject)));
        },
      },
      dialogs: { onFront: () => undefined },
      pixels: { handle: async ({ tab }: { tab: string }) => void steps.push(`${tab} stops`) },
      tabs: {
        async handle({ action, tab }: { action: string; tab: string }, before: () => unknown) {
          await before();
          steps.push(`${action} ${tab}`);
        },
      },
    },
  );
  try {
    const { socket, received } = await connect("a");
    const notices = () =>
      received.flatMap((message) => (message.t === "claude-panel" ? [message.failed] : []));
    const press = () => socket.send(encodeMsg({ t: "nav", tab: "T1", action: "claude" }));
    press();
    socket.send(encodeMsg({ t: "nav", tab: "T1", action: "activate" }));
    await vi.waitFor(() => expect(steps).toEqual(["press on T1", "activate T1"]));
    opened("panel");
    await vi.waitFor(() => expect(steps.slice(2)).toEqual(["T1 stops", "activate panel"]));
    expect(notices()).toEqual([false]);
    // Pressed again, the last failure is nothing any more.
    press();
    await vi.waitFor(() => expect(steps).toHaveLength(5));
    refused(new Error("not installed"));
    await vi.waitFor(() => expect(notices()).toEqual([false, false, true]));
    press();
    await vi.waitFor(() => expect(notices()).toEqual([false, false, true, false]));
  } finally {
    await close();
  }
});

it("plays the page's sound on one device: the one that opened the session last", async () => {
  const { hub, connect, close } = await oneSession();
  const account = { browser: {}, sessionTargets: new Map() } as unknown as VoiceTarget;
  const heardBy = (viewer: { received: Down[] }) =>
    viewer.received.flatMap((message) => (message.t === "audio" ? [message.pcm] : []));
  try {
    const phone = await connect("phone");
    hub.onVoice("s1", "T1", { audio: "AAAA" }, account);
    await vi.waitFor(() => expect(heardBy(phone)).toEqual(["AAAA"]));
    const replaced = new Promise((resolve) => phone.socket.once("close", resolve));
    const computer = await connect("computer");
    expect(await replaced).toBe(VIEWER_REPLACED_CODE);
    hub.onVoice("s1", "T1", { audio: "BBBB" }, account);
    await vi.waitFor(() => expect(heardBy(computer)).toEqual(["BBBB"]));
    // The page that was replaced comes back by itself, as one does: it is turned away.
    await expect(connect("phone")).rejects.toThrow();
    hub.onVoice("s1", "T1", { audio: "CCCC" }, account);
    await vi.waitFor(() => expect(heardBy(computer)).toEqual(["BBBB", "CCCC"]));
    expect(heardBy(phone)).toEqual(["AAAA"]);
  } finally {
    await close();
  }
});
