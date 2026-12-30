import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  SESSION_UNAVAILABLE_CODE,
  VIEWER_REPLACED_CODE,
  decodeDown,
  encodeMsg,
  type Down,
  type MicReport,
  type Up,
} from "@mirror/protocol";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { VoiceTarget } from "../browser/account-pool";
import { ClientSessionError } from "../session/clients";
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

it("a tab is left before another one comes, and is in front again if none came", async () => {
  const steps: unknown[] = [];
  const runtime = {
    sid: "s1",
    browser: { ownsTarget: () => true },
    dialogs: { onFront: (tab: string) => steps.push(`${tab} in front`) },
    tabs: {
      activeTabId: "T1",
      async handle(_: unknown, before: () => Promise<void>) {
        await before();
        steps.push("the other one");
        throw new Error("closed");
      },
    },
  };
  const hub = createHub(runtime);
  await expect(hub.activateTab("s1", "T2")).rejects.toThrow("closed");
  expect(steps).toEqual(["T2 in front", "the other one", "T1 in front"]);
  await hub.close();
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
  own: {
    browser?: object;
    tabs?: object;
    pixels?: object;
    dialogs?: object;
    recovery?: object;
    navigation?: object;
    input?: object;
  } = {},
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
      activeTabId: "T1" as string | undefined,
      tabsMessage: async () => ({ t: "tabs", tabs: [] }),
      ...own.tabs,
    },
    recovery: { status: () => [], ...own.recovery },
    navigation: {
      states: () => [ON_ITS_WAY],
      leave: (_tab: string, ready: Promise<void>, go: () => Promise<void>) => ready.then(go),
      ...own.navigation,
    },
    viewport: { removeViewer: () => undefined, handle: () => undefined },
    input: { valueStatusMessages: () => [], handled: async () => undefined, ...own.input },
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
    runtime,
    /** What becomes of a connection that is not let in. */
    async refused(key: string) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?sid=s1&connectionKey=${key}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      socket.on("error", () => undefined);
      return new Promise<number | undefined>((resolve) => {
        socket.once("close", resolve);
        socket.once("unexpected-response", (_request, { statusCode }) => resolve(statusCode));
      });
    },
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

it("forgets which tabs use the microphone when they close or their session stops", async () => {
  const { hub, connect, close } = await oneSession();
  const account = {} as never;
  try {
    await connect("a");
    for (const tab of ["T1", "T2", "T3"]) hub.onVoice("s1", tab, { mic: true }, account);
    expect(hub.micTabCount).toBe(3);
    hub.forgetTab("s1", "T1");
    expect(hub.micTabCount).toBe(2);
    hub.onVoice("s1", "T2", { mic: false }, account);
    expect(hub.micTabCount).toBe(1);
    hub.disconnectSession("s1", false);
    expect(hub.micTabCount).toBe(0);
  } finally {
    await close();
  }
});

it("asks nobody later for a page that was told no, as nobody was there", async () => {
  const told: unknown[] = [];
  const { hub, connect, close } = await oneSession(() => ({}), {
    browser: { ownsTarget: () => true },
  });
  // The page is told no by way of its targets: none here, but looked for.
  const account = {
    browser: {},
    sessionTargets: { [Symbol.iterator]: () => (told.push(0), [][Symbol.iterator]()) },
  } as never;
  try {
    hub.onVoice("s1", "T1", { mic: true }, account);
    expect(told).toHaveLength(1);
    expect(hub.usesMic("T1")).toBe(false);
    const { socket, received } = await connect("a");
    // As with a phone's keyboard, or one that is turned.
    socket.send(encodeMsg({ t: "view", tab: "T1", w: 400, h: 700, dpr: 2 } as never));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received.filter(({ t }) => t === "mic")).toEqual([]);
  } finally {
    await close();
  }
});

it("switches the device's microphone off once the page that asked for it is gone", async () => {
  const { hub, connect, close } = await oneSession();
  try {
    const { received } = await connect("a");
    const mics = () => received.flatMap((message) => (message.t === "mic" ? [message.on] : []));
    // The page beside it, or one that never asked, has nothing to do with it.
    hub.pageGone("s1", "T1");
    hub.onVoice("s1", "T1", { mic: true }, {} as never);
    hub.pageGone("s1", "T2");
    hub.pageGone("s2", "T1");
    expect(hub.usesMic("T1")).toBe(true);
    hub.pageGone("s1", "T1");
    expect(hub.usesMic("T1")).toBe(false);
    await vi.waitFor(() => expect(mics()).toEqual([true, false]));
    // The next page of the tab may ask for it again.
    hub.onVoice("s1", "T1", { mic: true }, {} as never);
    await vi.waitFor(() => expect(mics()).toEqual([true, false, true]));
  } finally {
    await close();
  }
});

it("tells a page that its session cannot open, unless it only has to try again", async () => {
  let failure: Error = new ClientSessionError(503, "EXIT_TIMEOUT", "检查出口超时");
  const { refused, close } = await oneSession(() => ({
    registry: {
      get: () => undefined,
      ensure: async () => {
        throw failure;
      },
      isClosing: () => false,
      sids: () => [][Symbol.iterator](),
    } as unknown as ViewerHubDeps["registry"],
  }));
  try {
    expect(await refused("page")).toBe(SESSION_UNAVAILABLE_CODE);
    failure = new Error("Chrome did not start");
    expect(await refused("page")).toBe(SESSION_UNAVAILABLE_CODE);
    for (const code of ["CLIENT_CLOSING", "SERVICE_STOPPING", "CLIENT_FORBIDDEN"]) {
      failure = new ClientSessionError(503, code, "稍后重试");
      expect(await refused("page")).toBe(401);
    }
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

it("takes the mode chosen in a tab that has just closed for the tab that is next", async () => {
  const modes: unknown[] = [];
  let turn = Promise.resolve();
  const { runtime, connect, close } = await oneSession(() => ({}), {
    browser: { ownsTarget: (tab: string) => tab === runtime.tabs.activeTabId },
    recovery: { isBlocked: () => false },
    dialogs: { onClose: () => undefined, answered: async () => undefined },
    pixels: { handle: async ({ tab, mode }: Up & { t: "mode" }) => void modes.push([tab, mode]) },
    tabs: {
      async handle() {
        runtime.tabs.activeTabId = undefined;
        turn = new Promise((done) => setTimeout(done, 20)).then(
          () => void (runtime.tabs.activeTabId = "T2"),
        );
      },
      settled: () => turn,
    },
  });
  try {
    const { socket } = await connect("a");
    socket.send(encodeMsg({ t: "nav", tab: "T1", action: "close" }));
    socket.send(encodeMsg({ t: "mode", tab: "T1", mode: "dom" }));
    await vi.waitFor(() => expect(modes).toEqual([["T2", "dom"]]));
  } finally {
    await close();
  }
});

it("leaves a page, or closes it, only once that has what was typed", async () => {
  const steps: string[] = [];
  let turn = Promise.resolve();
  let hasAll!: () => void;
  const { connect, close } = await oneSession(() => ({}), {
    browser: { ownsTarget: () => true },
    dialogs: {
      onClose: () => undefined,
      onFront: () => undefined,
      leave: async (_tab: string, go: () => Promise<void>) => go(),
    },
    input: {
      handled: async (tab: string) => {
        steps.push(`waits for ${tab}`);
        await new Promise<void>((resolve) => (hasAll = resolve));
      },
    },
    navigation: { handle: async ({ action }: Up & { t: "nav" }) => void steps.push(action) },
    tabs: {
      // One at a time, as in session/tabs.ts.
      handle: ({ action }: Up & { t: "nav" }, before: () => Promise<void>) =>
        (turn = turn.then(before).then(() => void steps.push(action))),
    },
  });
  try {
    const { socket } = await connect("a");
    // Another tab comes to the front meanwhile: one that is far behind holds up no other.
    socket.send(encodeMsg({ t: "nav", tab: "T1", action: "close" }));
    await vi.waitFor(() => expect(steps).toEqual(["waits for T1"]));
    socket.send(encodeMsg({ t: "nav", tab: "T2", action: "activate" }));
    await vi.waitFor(() => expect(steps).toEqual(["waits for T1", "activate"]));
    hasAll();
    await vi.waitFor(() => expect(steps).toEqual(["waits for T1", "activate", "close"]));
    for (const action of ["reload", "back", "close"] as const) {
      steps.length = 0;
      socket.send(encodeMsg({ t: "nav", tab: "T1", action }));
      await vi.waitFor(() => expect(steps).toEqual(["waits for T1"]));
      hasAll();
      await vi.waitFor(() => expect(steps).toEqual(["waits for T1", action]));
    }
  } finally {
    await close();
  }
});

it("writes how the microphone went to the log, and passes none of that to the page", async () => {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  const { runtime, connect, close } = await oneSession(() => ({}), {
    browser: { ownsTarget: () => true },
  });
  // A frame for the page is one look for it.
  let passed = 0;
  const targets = { [Symbol.iterator]: () => (passed++, [][Symbol.iterator]()) };
  Object.assign(runtime.account, { sessionTargets: targets });
  try {
    const { socket } = await connect("a");
    const report: MicReport = {
      ...{ isOn: false, seconds: 2, frames: 0, held: 0, level: "silent", renewed: 4 },
      ...{ context: "interrupted", rate: 24_000, route: "direct" },
    };
    const frame = { t: "mic-pcm", tab: "T1", pcm: "AAAA" } as const;
    for (const message of [frame, { ...frame, report }, frame]) socket.send(encodeMsg(message));
    await vi.waitFor(() => expect(passed).toBe(2));
    expect(lines).toContainEqual(expect.stringMatching(/^voice: s1 microphone was on for 2 s, 0 /));
  } finally {
    log.mockRestore();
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
    // It is in the picture from then on, as any tab that comes to the front (px.ts).
    await vi.waitFor(() => expect(steps.slice(2)).toEqual(["activate panel"]));
    expect(notices()).toEqual([false]);
    // Pressed again, the last failure is nothing any more.
    press();
    await vi.waitFor(() => expect(steps).toHaveLength(4));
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
