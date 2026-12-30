import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  decodeDown,
  encodeMsg,
  EventType,
  hiddenKeepMs,
  IncrementalSource,
  VIEWER_HIDDEN_CODE,
  type Down,
  type eventWithTime,
  type Up,
} from "@mirror/protocol";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TreeBudget } from "../hub/live-tree/budget";
import { pageSyncMetrics, resetPageSyncMetrics } from "../hub/live-tree/metrics";
import { TabHub, type LiveTreeOptions } from "../hub/tabhub";
import { createAckScheduler } from "../input/acks";
import type { InputMsg } from "../input/relay";
import {
  createViewerHub,
  HIDDEN_PICTURE_MS,
  LOST_PICTURE_MS,
  type ViewerHubDeps,
} from "./viewer-hub";

const TREE: LiveTreeOptions = {
  ringEvents: 50,
  ringBytes: 1024 * 1024,
  maxNodes: 100_000,
  maxBytes: 64 * 1024 * 1024,
  maxSidecar: 1_000,
  verify: false,
  budget: new TreeBudget(1024 * 1024 * 1024),
};

let clock = 10;
const rrweb = (e: eventWithTime) => ({ kind: "rrweb" as const, docId: 1, e });

/** A hub with html > body#3 > div#4(contenteditable) > text#5, and its page snapshot in. */
function readyHub(tab: string, liveTree: LiveTreeOptions | false = TREE): TabHub {
  let epoch = 100;
  const hub = new TabHub({ sessionId: "s1", tabId: tab, liveTree, nextEpoch: () => ++epoch });
  hub.ingest({ kind: "hello", docId: 1, url: "https://x/", isTop: true, ts: 0 });
  pageSnapshot(hub);
  return hub;
}

/** The page's snapshot of that document, which opens a new epoch. */
function pageSnapshot(hub: TabHub): void {
  hub.ingest(
    rrweb({
      type: EventType.Meta,
      timestamp: ++clock,
      data: { href: "https://x/", width: 800, height: 600 },
    } as eventWithTime),
  );
  hub.ingest(
    rrweb({
      type: EventType.FullSnapshot,
      timestamp: ++clock,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: "html",
              attributes: {},
              childNodes: [
                {
                  type: 2,
                  id: 3,
                  tagName: "body",
                  attributes: {},
                  childNodes: [
                    {
                      type: 2,
                      id: 4,
                      tagName: "div",
                      attributes: { contenteditable: "true" },
                      childNodes: [{ type: 3, id: 5, textContent: "typed" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        initialOffset: { left: 0, top: 0 },
      },
    } as unknown as eventWithTime),
  );
}

function text(hub: TabHub, value: string): Down[] {
  return hub.ingest(
    rrweb({
      type: EventType.IncrementalSnapshot,
      timestamp: ++clock,
      data: {
        source: IncrementalSource.Mutation,
        texts: [{ id: 5, value }],
        attributes: [],
        removes: [],
        adds: [],
      },
    } as unknown as eventWithTime),
  );
}

interface Harness {
  server: Server;
  viewerHub: ReturnType<typeof createViewerHub>;
  hubs: TabHub[];
  needs: string[];
  /** Navigation messages that reached the session's tabs. */
  navigated: Up[];
  /** Input that reached the relay. */
  typed: InputMsg[];
  /** Tab switches refused on the way there. */
  refused: Up[];
  /** The login of every viewer changes whom it is for. */
  loseAccess(): void;
  /** What the log says of the connections. */
  lines: string[];
  /** The session shows a picture. */
  picture: { on: boolean; stopped: number; seenChanged: ReturnType<typeof vi.fn<() => void>> };
  /** A page of its own, unless `query` has its connection key. */
  connect(query?: string): Promise<{ socket: WebSocket; received: Down[]; send(up: Up): void }>;
  close(): Promise<void>;
}

async function harness(liveTree: LiveTreeOptions | false = TREE): Promise<Harness> {
  const hubs = [readyHub("T1", liveTree), readyHub("T2", liveTree)];
  const needs: string[] = [];
  const navigated: Up[] = [];
  const typed: InputMsg[] = [];
  const acks = createAckScheduler({
    fence: async () => ({ reqId: 0, ok: false }),
    hubFor: (tab) => hubs.find((hub) => hub.tabId === tab),
    sendTo: (id, ack) => void viewerHub.sendViewer(id, "s1", ack),
    enqueue: (_tab, task) => void task(),
  });
  const refused: Up[] = [];
  const lines: string[] = [];
  const picture: Harness["picture"] = { on: false, stopped: 0, seenChanged: vi.fn() };
  for (const hub of hubs) hub.onNeedSnapshot((reason) => void needs.push(`${hub.tabId}:${reason}`));
  const runtime = {
    sid: "s1",
    tabs: {
      hubs: () => hubs[Symbol.iterator](),
      hubFor: (tab: string) => hubs.find((hub) => hub.tabId === tab),
      activeTabId: "T1",
      tabsMessage: async () => ({ t: "tabs" as const, tabs: [] }),
      handle: async (message: Up) => void navigated.push(message),
      refuse: (message: Up) => void refused.push(message),
      standsForTab: (tab: string) => tab === "asleep-1",
    },
    browser: { ownsTarget: (tab: string) => hubs.some((hub) => hub.tabId === tab) },
    recovery: { isBlocked: () => false, status: () => [] },
    dialogs: { waits: () => false },
    navigation: {
      states: () => [],
      leave: (_tab: string, ready: Promise<void>, go: () => Promise<void>) => ready.then(go),
    },
    viewport: {
      gate: { inheritAgreement: () => true },
      handle: () => undefined,
      removeViewer: () => undefined,
      noteSnapshot: () => undefined,
    },
    input: Object.assign(
      async (id: string, message: InputMsg) => {
        typed.push(message);
        acks.noteDispatched(id, message, "done");
      },
      {
        valueStatusMessages: () => [],
        viewerLeft: () => undefined,
        handled: async () => undefined,
      },
    ),
    acks,
    pixels: {
      modeFor: () => (picture.on ? "px" : "dom"),
      async handle({ mode }: { mode: string }) {
        if (mode !== "dom") return;
        picture.on = false;
        picture.stopped += 1;
      },
      seenChanged: picture.seenChanged,
    },
    account: { identity: { screen: undefined } },
  };
  let owns = true;
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const viewerHub = createViewerHub({
    server,
    e2e: true,
    publicOrigin: undefined,
    access: {
      sessionGrant: () => ({ runtime }),
      ownsSession: () => owns,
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
      holder: () => (picture.on ? { sid: "s1", tab: "T1" } : undefined),
    } as unknown as ViewerHubDeps["pixelCapacity"],
    status: () => ({ t: "server-status" }) as unknown as ReturnType<ViewerHubDeps["status"]>,
    touch: () => undefined,
    build: () => undefined,
    isStopping: () => false,
    liveTree: liveTree !== false,
    // Catch-ups go at once rather than one a second: ViewerConn's own tests cover coalescing.
    viewerConn: { catchUpIntervalMs: 0 },
    log: (line) => void lines.push(line),
    report: () => undefined,
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    viewerHub,
    hubs,
    needs,
    navigated,
    typed,
    refused,
    lines,
    picture,
    loseAccess: () => void (owns = false),
    async connect(query = `connectionKey=k${++clock}`) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?sid=s1&${query}`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      const received: Down[] = [];
      socket.on("message", (data) => received.push(decodeDown(data.toString())));
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });
      // The join's snapshots, and the tab list, which comes on its own.
      await until(
        () =>
          received.some((down) => down.t === "snapshot") &&
          received.some((down) => down.t === "tabs"),
      );
      return { socket, received, send: (up: Up) => socket.send(encodeMsg(up)) };
    },
    async close() {
      await viewerHub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function until(predicate: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Asks for a whole catch-up of T1 and waits until it arrives. */
async function askWhole(viewer: Awaited<ReturnType<Harness["connect"]>>): Promise<void> {
  const before = viewer.received.length;
  viewer.send({ t: "resync-req", tab: "T1", reason: "replay failed" });
  await until(() => viewer.received.slice(before).some((down) => down.t === "snapshot"));
}

let open: Harness | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await open?.close();
  open = undefined;
  resetPageSyncMetrics();
});

it("closes the viewers whose login no longer holds their session", async () => {
  open = await harness();
  const viewer = await open.connect();
  const closed = new Promise((resolve) => viewer.socket.once("close", resolve));
  open.viewerHub.closeUnauthorized();
  expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
  open.loseAccess();
  open.viewerHub.closeUnauthorized();
  await closed;
});

describe("a hidden page", () => {
  const PCM = "AAAA";
  const voice = { browser: {}, sessionTargets: new Map() } as never;

  /** A page that holds T1 as it was sent, and is hidden. */
  async function hiddenViewer() {
    open = await harness();
    const viewer = await open.connect();
    const hub = open.hubs[0]!;
    const { viewerHub } = open;
    viewer.send({ t: "visibility", hidden: true });
    await until(() => !viewerHub.isSeen("s1"));
    const held = { t: "held" as const, tabs: [["T1", hub.epoch, hub.seq + 1] as never] };
    return {
      ...viewer,
      hub,
      viewerHub,
      lines: open.lines,
      picture: open.picture,
      /** Shows it again, and says what it is sent. */
      async show(): Promise<Down[]> {
        const before = viewer.received.length;
        viewer.send(held);
        viewer.send({ t: "visibility", hidden: false });
        await until(() => viewer.received.slice(before).some((down) => down.t === "server-status"));
        return viewer.received
          .slice(before)
          .filter((down) => !["presence", "driver", "server-status"].includes(down.t));
      },
    };
  }
  const publish = (viewerHub: Harness["viewerHub"], downs: Down[]) => {
    for (const down of downs) viewerHub.publish("s1", down);
  };

  it("gets nothing it would have to show, and what it missed once it is shown", async () => {
    const { hub, viewerHub, received, show } = await hiddenViewer();
    const before = received.length;
    publish(viewerHub, text(hub, "while away"));
    publish(viewerHub, text(hub, "while away 2"));
    publish(viewerHub, [
      { t: "px-stats", tab: "T1", captureFps: 1, encodeFps: 1, dropFps: 0 },
      { t: "clip", text: "copied" },
      { t: "tabs", tabs: [] },
    ]);
    viewerHub.broadcastStatus();
    viewerHub.catchUpViewers("s1", "T1", hub);
    await until(() => received.length > before);
    // The tabs' titles are still seen, on the browser tab.
    expect(received.slice(before).map((down) => down.t)).toEqual(["tabs"]);

    const shown = await show();
    expect(shown.map((down) => down.t)).toEqual(["delta", "caught-up"]);
    expect(shown[0]).toMatchObject({ seq: hub.seq - 1 });
    // From here on it goes as before.
    const next = received.length;
    publish(viewerHub, text(hub, "back"));
    await until(() => received.length > next);
    expect(received.at(-1)).toMatchObject({ t: "delta", seq: hub.seq });
    expect(open!.needs).toEqual([]);
  });

  it("gets the whole page when it missed too much, or another document", async () => {
    const { hub, viewerHub, show } = await hiddenViewer();
    for (let index = 0; index < 60; index++) publish(viewerHub, text(hub, `more ${index}`));
    expect((await show()).map((down) => down.t)).toEqual(["resync", "snapshot"]);
  });

  it("asks for its page anew if it did so while nobody could see the answer", async () => {
    const { send, show, received } = await hiddenViewer();
    const before = received.length;
    send({ t: "resync-req", tab: "T1", reason: "replay failed" });
    send({ t: "ping", id: 1, sentTs: 0 });
    await until(() => received.at(-1)?.t === "pong");
    expect(received.slice(before).map((down) => down.t)).toEqual(["pong"]);
    expect((await show()).map((down) => down.t)).toEqual(["resync", "snapshot"]);
  });

  it("counts as offline, and is silent, unless someone talks with it", async () => {
    const { viewerHub, received } = await hiddenViewer();
    expect(viewerHub.onlineSessions().size).toBe(0);
    viewerHub.onVoice("s1", "T1", { audio: PCM }, voice);
    viewerHub.onVoice("s1", "T1", { mic: true }, voice);
    expect([...viewerHub.onlineSessions()]).toEqual(["s1"]);
    viewerHub.onVoice("s1", "T1", { audio: PCM }, voice);
    await until(() => received.at(-1)?.t === "audio");
    expect(received.filter((down) => down.t === "audio")).toHaveLength(1);
    viewerHub.onVoice("s1", "T1", { mic: false }, voice);
    expect(viewerHub.onlineSessions().size).toBe(0);
  });

  it("loses its connection after a while, sooner with a picture, and never while talking", async () => {
    const { socket, viewerHub, lines, picture, send } = await hiddenViewer();
    send({ t: "visibility", hidden: false });
    await until(() => viewerHub.isSeen("s1"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const hide = async (hidden: boolean) => {
      send({ t: "visibility", hidden });
      await vi.waitFor(() => expect(viewerHub.isSeen("s1")).toBe(!hidden));
    };
    await hide(true);
    vi.advanceTimersByTime(hiddenKeepMs(false) - 60_000);
    expect(viewerHub.sendDriver("s1", { t: "tabs", tabs: [] })).toBe(true);
    await hide(false);

    picture.on = true;
    viewerHub.onVoice("s1", "T1", { mic: true }, voice);
    await hide(true);
    vi.advanceTimersByTime(2 * HIDDEN_PICTURE_MS);
    expect(viewerHub.sendDriver("s1", { t: "tabs", tabs: [] })).toBe(true);
    viewerHub.onVoice("s1", "T1", { mic: false }, voice);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    vi.advanceTimersByTime(HIDDEN_PICTURE_MS);
    expect(await closed).toBe(VIEWER_HIDDEN_CODE);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toContain("hidden too long, hidden for 15 min");
    // Nobody came back for the picture.
    vi.advanceTimersByTime(LOST_PICTURE_MS);
    await vi.waitFor(() => expect(picture.stopped).toBe(1));
  });

  it("gives up its picture's place on the display to a session in view", async () => {
    const { socket, viewerHub, picture, send } = await hiddenViewer();
    picture.on = true;
    send({ t: "visibility", hidden: false });
    await until(() => viewerHub.isSeen("s1"));
    viewerHub.yieldPictures();
    expect(picture.on).toBe(true);
    send({ t: "visibility", hidden: true });
    await until(() => !viewerHub.isSeen("s1"));
    expect(picture.seenChanged).toHaveBeenCalledTimes(3);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    viewerHub.yieldPictures();
    expect(await closed).toBe(VIEWER_HIDDEN_CODE);
    await until(() => !picture.on);
  });
});

describe("which tabs a viewer's message reaches", () => {
  it("opens or closes an asleep tab, which has no target, and no tab of another session", async () => {
    open = await harness();
    const viewer = await open.connect();
    viewer.send({ t: "nav", tab: "another-session", action: "activate" });
    viewer.send({ t: "nav", tab: "asleep-1", action: "reload" });
    viewer.send({ t: "nav", tab: "asleep-1", action: "activate" });
    viewer.send({ t: "nav", tab: "asleep-1", action: "close" });
    viewer.send({ t: "nav", tab: "T2", action: "activate" });
    await until(() => open!.navigated.some((up) => up.t === "nav" && up.tab === "T2"));
    expect(open.navigated).toEqual([
      { t: "nav", tab: "asleep-1", action: "activate" },
      { t: "nav", tab: "asleep-1", action: "close" },
      { t: "nav", tab: "T2", action: "activate" },
    ]);
    // Refused, and answered: the viewer already shows that tab, and waits for the list after it.
    expect(open.refused).toEqual([{ t: "nav", tab: "another-session", action: "activate" }]);
    viewer.socket.close();
  });
});

describe("a page that connects again", () => {
  const type = (iseq: number): Up => ({ t: "text", tab: "T1", insert: `${iseq}`, iseq });
  const hello = (viewer: { received: Down[] }) =>
    viewer.received.find((down) => down.t === "hello");
  const again = (epoch: number, nextSeq: number) =>
    `connectionKey=page&input=${encodeURIComponent(JSON.stringify([["T1", epoch, nextSeq]]))}`;

  it("hears how far its input came, and an acknowledgement of it", async () => {
    open = await harness();
    const { epoch } = open.hubs[0]!;
    const first = await open.connect("connectionKey=page&input=[]");
    expect(hello(first)).not.toHaveProperty("taken");
    first.send(type(1));
    first.send(type(2));
    await until(() => open!.typed.length === 2);
    first.socket.terminate();
    const second = await open.connect(again(epoch, 2));
    expect(hello(second)).toMatchObject({ taken: { T1: 2 } });
    // Sent again all the same, it is not done again.
    second.send(type(2));
    second.send(type(3));
    await until(() => open!.typed.length === 3);
    expect(open.typed.map((message) => message.t === "text" && message.insert)).toEqual([
      "1",
      "2",
      "3",
    ]);
    const acked = () => second.received.flatMap((down) => (down.t === "input-ack" ? [down] : []));
    await until(() => acked().some((ack) => ack.final === true));
    expect(acked().at(-1)).toMatchObject({ tab: "T1", iseq: 3 });
  });

  it("keeps nothing of input to a tab that is not the session's, but answers it", async () => {
    open = await harness();
    const first = await open.connect("connectionKey=page&input=[]");
    first.send(type(1));
    for (let count = 0; count < 3; count++)
      first.send({ t: "text", tab: `made-up-${count}`, insert: "x", iseq: 7 });
    const answered = () =>
      first.received.flatMap((down) =>
        down.t === "input-ack" && down.tab.startsWith("made-up") ? [down.mode, down.final] : [],
      );
    await until(() => answered().length === 6);
    expect(answered()).toEqual(Array(3).fill(["dispatch", true]).flat());
    first.socket.terminate();
    const second = await open.connect("connectionKey=page&input=[]");
    expect(hello(second)).toHaveProperty("taken", { T1: 1 });
  });

  it("numbers from 1 again when it is a page of before, which sends no input cursors", async () => {
    open = await harness();
    for (let count = 1; count <= 2; count++) {
      const viewer = await open.connect("connectionKey=page");
      expect(hello(viewer)).not.toHaveProperty("taken");
      viewer.send(type(1));
      await until(() => open!.typed.length === count);
      viewer.socket.terminate();
    }
  });
});

describe("viewer hub with the live tree", () => {
  it("says tree1 in hello, and answers any resync-req for that viewer alone", async () => {
    open = await harness();
    const viewer = await open.connect();
    const hello = viewer.received.find((down) => down.t === "hello");
    // The others have a page opened before the upgrade type with hybrid input, and wait for acks.
    expect(hello?.t === "hello" && hello.caps).toEqual([
      "ack1",
      "hybridin1",
      "hybriddef1",
      "link1",
      "tree1",
    ]);
    const before = viewer.received.length;
    const epoch = open.hubs[0]!.epoch;
    viewer.send({ t: "resync-req", tab: "T1", reason: "seq gap: expected 3, got 5" });
    await until(() => viewer.received.length >= before + 2);
    expect(viewer.received.slice(before).map((down) => down.t)).toEqual(["resync", "snapshot"]);
    const snapshot = viewer.received.at(-1)!;
    expect(snapshot).toMatchObject({ t: "snapshot", tab: "T1", epoch, seq: open.hubs[0]!.seq });
    // No page snapshot, no new epoch.
    expect(open.needs).toEqual([]);
    expect(open.hubs[0]!.epoch).toBe(epoch);
  });

  it("checks its tree with the page when one viewer keeps asking (storm breaker)", async () => {
    open = await harness();
    const viewer = await open.connect();
    await askWhole(viewer);
    await askWhole(viewer);
    expect(open.needs).toEqual([]);
    await askWhole(viewer);
    expect(open.needs).toEqual(["T1:resync"]);
    expect(pageSyncMetrics.pageSnapshots.verify).toBe(0);
  });

  it("counts a viewer's catch-ups again from nothing in a new epoch", async () => {
    open = await harness();
    const viewer = await open.connect();
    await askWhole(viewer);
    await askWhole(viewer);
    const epoch = open.hubs[0]!.epoch;
    pageSnapshot(open.hubs[0]!);
    expect(open.hubs[0]!.epoch).not.toBe(epoch);
    await askWhole(viewer);
    await askWhole(viewer);
    expect(open.needs).toEqual([]);
  });

  it("sends a tab a viewer holds only its tail and caught-up on a switch", async () => {
    open = await harness();
    const viewer = await open.connect();
    const hub = open.hubs[1]!;
    // The viewer holds T2 at the seq its join gave it (parked).
    viewer.send({ t: "held", tabs: [["T2", hub.epoch, hub.seq + 1]] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = viewer.received.length;
    text(hub, "while away");
    text(hub, "while away 2");
    open.viewerHub.catchUpViewers("s1", "T2", hub);
    await until(() => viewer.received.length >= before + 2);
    const sent = viewer.received.slice(before);
    expect(sent.map((down) => down.t)).toEqual(["delta", "caught-up"]);
    expect(sent[0]).toMatchObject({ seq: hub.seq - 1 });
    expect(sent[1]).toEqual({ t: "caught-up", tab: "T2", epoch: hub.epoch, seq: hub.seq });
    expect(pageSyncMetrics.catchUp).toEqual({ tail: 1, synth: 0 });

    // A cursor out of the tail (or none) gets the tab's state instead.
    for (let index = 0; index < 60; index++) text(hub, `more ${index}`);
    const later = viewer.received.length;
    open.viewerHub.catchUpViewers("s1", "T2", hub);
    await until(() => viewer.received.length >= later + 2);
    expect(viewer.received.slice(later).map((down) => down.t)).toEqual(["resync", "snapshot"]);
    expect(open.needs).toEqual([]);
  });

  it("answers a resync-req naming a node with that node's subtree", async () => {
    open = await harness();
    const viewer = await open.connect();
    const hub = open.hubs[0]!;
    const before = viewer.received.length;
    viewer.send({ t: "resync-req", tab: "T1", reason: "editable", node: 4 });
    await until(() => viewer.received.length > before);
    const subtree = viewer.received.at(-1)!;
    expect(subtree).toMatchObject({ t: "subtree", tab: "T1", node: 4, seq: hub.seq });
    expect(pageSyncMetrics.subtree).toEqual({ served: 1, gone: 0, fallback: 0 });
    // A node the tree has but cannot give on its own (the document element): the tab's state.
    const again = viewer.received.length;
    viewer.send({ t: "resync-req", tab: "T1", reason: "editable", node: 2 });
    await until(() => viewer.received.length >= again + 2);
    expect(viewer.received.slice(again).map((down) => down.t)).toEqual(["resync", "snapshot"]);
    expect(pageSyncMetrics.subtree).toEqual({ served: 1, gone: 0, fallback: 1 });
  });

  it("answers a catch-up for a node the page removed with the tail and caught-up", async () => {
    open = await harness();
    const viewer = await open.connect();
    const hub = open.hubs[0]!;
    const epoch = hub.epoch;
    // The page takes the editor away (a composer mounted anew on sending) before the catch-up
    // the viewer asked for it goes: the viewer still lacks that delta.
    hub.ingest(
      rrweb({
        type: EventType.IncrementalSnapshot,
        timestamp: ++clock,
        data: {
          source: IncrementalSource.Mutation,
          texts: [],
          attributes: [],
          removes: [{ parentId: 3, id: 4 }],
          adds: [],
        },
      } as unknown as eventWithTime),
    );
    const before = viewer.received.length;
    viewer.send({ t: "resync-req", tab: "T1", reason: "editable", node: 4 });
    await until(() => viewer.received.length >= before + 2);
    const sent = viewer.received.slice(before);
    expect(sent.map((down) => down.t)).toEqual(["delta", "caught-up"]);
    expect(sent[0]).toMatchObject({ t: "delta", tab: "T1", epoch, seq: hub.seq });
    expect(sent[1]).toEqual({ t: "caught-up", tab: "T1", epoch, seq: hub.seq });
    expect(pageSyncMetrics.subtree).toEqual({ served: 0, gone: 1, fallback: 0 });
    // No page snapshot, no new epoch, and nothing whole for the viewer to rebuild from.
    expect(open.needs).toEqual([]);
    expect(hub.epoch).toBe(epoch);
  });

  it("without the tree, a resync-req still asks the page", async () => {
    open = await harness(false);
    const viewer = await open.connect();
    const hello = viewer.received.find((down) => down.t === "hello");
    expect(hello?.t === "hello" && (hello.caps ?? [])).not.toContain("tree1");
    viewer.send({ t: "resync-req", tab: "T1", reason: "seq gap" });
    await until(() => open!.needs.length > 0);
    expect(open.needs).toEqual(["T1:resync"]);
  });
});
