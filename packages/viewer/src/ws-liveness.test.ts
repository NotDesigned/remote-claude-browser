import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CAP_LINK,
  encodeMsg,
  hiddenKeepMs,
  PIECE_SIZE,
  piecesOf,
  VIEWER_HIDDEN_CODE,
} from "@mirror/protocol";
import {
  connectGateway,
  CONNECT_MS,
  PROBE_MAX_MS,
  EARLIER_STALL_MS,
  PROBE_MIN_MS,
  QUIET_MS,
  RTT_INTERVAL_MS,
  STALL_MS,
  type GatewayMessage,
  type GatewaySocketOptions,
} from "./ws";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function fakeSocket() {
  return {
    readyState: 1,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onclose: null as ((event?: { code?: number }) => void) | null,
    sent: [] as string[],
    closed: false,
    send(data: string) {
      this.sent.push(data);
    },
    close() {
      this.closed = true;
    },
  };
}

function connect(opened = true, options: GatewaySocketOptions = {}, caps = [CAP_LINK]) {
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  const received: GatewayMessage[] = [];
  const urls: string[] = [];
  const states: string[] = [];
  const gateway = connectGateway("ws://example.test/ws", (message) => received.push(message), {
    reconnectDelayMs: 10,
    ...options,
    socketFactory: (url) => {
      urls.push(url);
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
    onStateChange: (state) => states.push(state),
  });
  const current = () => sockets.at(-1)!;
  /** The newest connection comes up, and the gateway greets it. */
  const open = () => {
    current().onopen?.();
    current().onmessage?.({
      data: encodeMsg({ t: "hello", viewerId: "v", role: "driver", sessionId: "s", caps }),
    });
  };
  if (opened) open();
  else current().readyState = 0;
  /** Answers the last ping. */
  const answer = () => {
    const pings = current().sent.filter((text) => text.startsWith('{"t":"ping"'));
    const ping = JSON.parse(pings.at(-1)!) as { id: number; sentTs: number };
    current().onmessage?.({
      data: JSON.stringify({ t: "pong", id: ping.id, sentTs: ping.sentTs, serverTs: Date.now() }),
    });
  };
  return { gateway, sockets, urls, states, received, current, open, answer };
}
const press = { t: "text", tab: "T1", insert: "a" } as const;

it("retries a stalled handshake without waiting for a close event", () => {
  const { gateway, sockets, states, current } = connect(false);
  const lateOpen = current().onopen;
  gateway.probe();
  vi.advanceTimersByTime(CONNECT_MS);
  expect(sockets[0]!.closed).toBe(true);
  expect(states.at(-1)).toBe("closed");
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);
  lateOpen?.();
  expect(states.at(-1)).toBe("connecting");
  gateway.close();
});

it.each([2, 3])("reconnects on return when the socket is already in state %s", (readyState) => {
  const { gateway, sockets, current } = connect();
  current().readyState = readyState;
  gateway.probe();
  expect(sockets[0]!.closed).toBe(true);
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);
  gateway.close();
});

it("does not replay old input or acknowledgements when a connection opens", () => {
  const { gateway, current, sockets } = connect(false);
  gateway.send({ t: "view-ack", tab: "old-tab", epoch: 1 });
  gateway.send({ t: "text", tab: "old-tab", insert: "stale" });
  current().readyState = 1;
  current().onopen?.();
  expect(current().sent).toEqual([]);

  current().onclose?.();
  gateway.send({ t: "view", tab: "old-tab", w: 320, h: 600, dpr: 2 });
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);
  current().onopen?.();
  expect(current().sent).toEqual([]);
  gateway.send({ t: "nav", tab: "current-tab", action: "reload" });
  expect(current().sent.map((message) => JSON.parse(message))).toEqual([
    { t: "nav", tab: "current-tab", action: "reload" },
  ]);
  gateway.close();
});

it.each([
  ["", STALL_MS, [CAP_LINK]],
  [", later on a gateway that sends what is large in one piece", EARLIER_STALL_MS, []],
])("gives up a connection that has gone silent%s", (_, stallMs, caps) => {
  const { gateway, sockets, states, answer } = connect(true, {}, caps);
  vi.advanceTimersByTime(RTT_INTERVAL_MS);
  answer();
  vi.advanceTimersByTime(stallMs);
  expect(sockets[0]!.closed).toBe(false);

  for (let ms = 0; ms < 2 * RTT_INTERVAL_MS && !sockets[0]!.closed; ms++) vi.advanceTimersByTime(1);
  expect(sockets[0]!.closed).toBe(true);
  expect(states.at(-1)).toBe("closed");
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);
  gateway.close();
});

it("checks at once when asked, for four round trips but no less than a second", () => {
  const { gateway, sockets, current, answer } = connect();
  gateway.probe();
  vi.advanceTimersByTime(600);
  answer();
  vi.advanceTimersByTime(PROBE_MAX_MS);
  expect(sockets).toHaveLength(1);

  gateway.probe();
  vi.advanceTimersByTime(4 * 600 - 1);
  expect(sockets[0]!.closed).toBe(false);
  vi.advanceTimersByTime(1);
  expect(sockets[0]!.closed).toBe(true);
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);

  // Soon after one, the next waits twice as long, for a large snapshot on a slow link.
  current().onopen?.();
  gateway.probe();
  answer();
  gateway.probe();
  vi.advanceTimersByTime(2 * PROBE_MIN_MS - 1);
  expect(sockets[1]!.closed).toBe(false);
  vi.advanceTimersByTime(1);
  expect(sockets[1]!.closed).toBe(true);
  gateway.close();
});

it("waits longer for each connection given up soon after another, also when it could resume", () => {
  const { gateway, sockets, open } = connect(true, { resumeParam: () => '[["T1",1,2]]' });
  // Whatever it is that a link is too slow for gets there in the end.
  for (const [socket, times] of [1, 2, 4, 8, 8].entries()) {
    vi.advanceTimersByTime(RTT_INTERVAL_MS + times * STALL_MS - 1);
    expect(sockets[socket]!.closed).toBe(false);
    vi.advanceTimersByTime(RTT_INTERVAL_MS);
    expect(sockets[socket]!.closed).toBe(true);
    while (sockets.length < socket + 2) vi.advanceTimersByTime(1);
    open();
  }
  gateway.close();
});

it("finds a connection that worked and then went silent lost as soon each time", () => {
  const { gateway, sockets, open, answer } = connect();
  for (const socket of [0, 1, 2, 3]) {
    vi.advanceTimersByTime(RTT_INTERVAL_MS);
    answer();
    vi.advanceTimersByTime(QUIET_MS + 1);
    gateway.send(press);
    vi.advanceTimersByTime(PROBE_MIN_MS - 1);
    expect(sockets[socket]!.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(sockets[socket]!.closed).toBe(true);
    while (sockets.length < socket + 2) vi.advanceTimersByTime(1);
    open();
  }
  gateway.close();
});

it("does not take the time a large message needs for silence, whoever acts meanwhile", () => {
  const { gateway, sockets, received, current, answer } = connect();
  gateway.probe();
  answer();
  received.length = 0;
  const large = { t: "clip", text: "x".repeat(9 * PIECE_SIZE) } as const;
  const pieces = piecesOf(encodeMsg(large));
  for (const piece of pieces) {
    expect(received).toEqual([]);
    vi.advanceTimersByTime(QUIET_MS - 500);
    gateway.send(press);
    current().onmessage?.({ data: piece });
    expect(gateway.receiving).toBe(piece !== pieces.at(-1));
  }
  expect(received).toEqual([large]);
  expect(sockets).toHaveLength(1);
  gateway.close();
});

it("starts a large message anew on another connection", () => {
  const { gateway, received, current, open } = connect();
  const pieces = piecesOf(encodeMsg({ t: "clip", text: "x".repeat(2 * PIECE_SIZE) }));
  current().onmessage?.({ data: pieces[0] });
  current().onclose?.({ code: 1006 });
  expect(gateway.receiving).toBe(false);
  vi.advanceTimersByTime(10);
  open();
  received.length = 0;
  for (const data of pieces) current().onmessage?.({ data });
  expect(received).toEqual([{ t: "clip", text: "x".repeat(2 * PIECE_SIZE) }]);
  gateway.close();
});

it("checks the connection when someone acts and nothing was heard for a while", () => {
  const { gateway, sockets, answer } = connect();
  gateway.probe();
  answer();
  gateway.send(press);
  vi.advanceTimersByTime(PROBE_MAX_MS);
  expect(sockets[0]!.closed).toBe(false);

  vi.advanceTimersByTime(QUIET_MS + 1 - PROBE_MAX_MS);
  gateway.send(press);
  vi.advanceTimersByTime(PROBE_MIN_MS);
  expect(sockets[0]!.closed).toBe(true);
  gateway.close();
});

it("leaves a gateway that sends what is large in one piece the time for it", () => {
  const { gateway, sockets, answer } = connect(true, {}, []);
  gateway.probe();
  answer();
  for (let ms = 0; ms < EARLIER_STALL_MS; ms += 1_000) {
    vi.advanceTimersByTime(1_000);
    gateway.send(press);
  }
  expect(sockets).toHaveLength(1);
  gateway.close();
});

it("closes the connection of a hidden page at once when the gateway would go on sending", () => {
  const { gateway, sockets, states } = connect(true, {}, []);
  gateway.setVisible(false);
  expect(sockets[0]!.closed).toBe(true);
  expect(states.at(-1)).toBe("closed");
  gateway.setVisible(true);
  expect(sockets).toHaveLength(2);
  gateway.close();
});

it("does not count a spell frozen in the background as silence", () => {
  const { gateway, sockets } = connect();
  vi.advanceTimersByTime(RTT_INTERVAL_MS);
  // Frozen: the clock moves on but no timer runs until the page thaws.
  vi.setSystemTime(Date.now() + 10 * 60_000);
  vi.advanceTimersByTime(RTT_INTERVAL_MS);
  expect(sockets[0]!.closed).toBe(false);
  gateway.close();
});

it("keeps the connection of a hidden page, says so, and goes on with it when shown", () => {
  const hidden: boolean[] = [];
  const { gateway, sockets, states, current, answer } = connect(true, {
    onHidden: (value) => hidden.push(value),
  });
  gateway.setVisible(false);
  // Nothing is asked of a page that the browser may stop at any moment.
  vi.advanceTimersByTime(10 * 60_000);
  expect(current().sent.map((text) => JSON.parse(text))).toEqual([
    { t: "visibility", hidden: true },
  ]);
  gateway.setVisible(true);
  gateway.probe();
  // The check goes first: the answer to the other can be a whole page.
  expect(
    current()
      .sent.slice(1)
      .map((text) => JSON.parse(text)),
  ).toEqual([expect.objectContaining({ t: "ping" }), { t: "visibility", hidden: false }]);
  expect(hidden).toEqual([true, false]);
  answer();
  vi.advanceTimersByTime(PROBE_MAX_MS);
  expect(sockets).toHaveLength(1);
  expect(states).toEqual(["connecting", "open"]);
  gateway.close();
});

it("finds out soon that a connection did not survive the time out of sight", () => {
  const { gateway, sockets } = connect();
  gateway.setVisible(false);
  vi.advanceTimersByTime(30_000);
  gateway.setVisible(true);
  vi.advanceTimersByTime(PROBE_MAX_MS + 10);
  expect(sockets).toHaveLength(2);
  gateway.close();
});

it.each([true, false])("connects anew after a long time out of sight (phone: %s)", (phone) => {
  const { gateway, sockets, urls } = connect(true, { phone });
  gateway.setVisible(false);
  // The browser stopped the page: it has not heard that the gateway closed the connection.
  vi.setSystemTime(Date.now() + hiddenKeepMs(phone));
  gateway.setVisible(true);
  expect(sockets).toHaveLength(2);
  expect(sockets[0]!.closed).toBe(true);
  expect(new URL(urls[1]!).searchParams.has("lost")).toBe(false);
  gateway.close();
});

it("does not connect a hidden page again, whoever ended its connection", () => {
  const { gateway, sockets, current } = connect();
  gateway.setVisible(false);
  current().onclose?.({ code: VIEWER_HIDDEN_CODE });
  gateway.probe();
  vi.advanceTimersByTime(10 * 60_000);
  expect(sockets).toHaveLength(1);
  gateway.setVisible(true);
  expect(sockets).toHaveLength(2);
  gateway.setVisible(true);
  expect(sockets).toHaveLength(2);
  gateway.close();
});

it("tells the next connection what became of the last one", () => {
  const { gateway, sockets, urls, current } = connect();
  while (sockets.length < 2) vi.advanceTimersByTime(1);
  current().onclose?.({ code: 1006 });
  vi.advanceTimersByTime(20);
  const lost = new URL(urls.at(-1)!).searchParams.get("lost")!;
  expect(lost).toMatch(/^silent\.\d+\.2$/);
  current().onopen?.();
  current().onclose?.({ code: 1012 });
  vi.advanceTimersByTime(100);
  expect(new URL(urls.at(-1)!).searchParams.get("lost")).toMatch(/^code-1012\.\d+\.1$/);
  gateway.close();
});

it("waits for a background page to become visible before its first connection", () => {
  const socketFactory = vi.fn(fakeSocket);
  const gateway = connectGateway("ws://example.test/ws", () => {}, {
    visible: false,
    socketFactory,
  });
  vi.advanceTimersByTime(CONNECT_MS);
  expect(socketFactory).not.toHaveBeenCalled();
  gateway.setVisible(true);
  expect(socketFactory).toHaveBeenCalledOnce();
  gateway.close();
});

it("connects at once when asked, instead of waiting out a stalled attempt", () => {
  const { gateway, sockets, states } = connect(false);
  gateway.reconnect();
  expect(sockets[0]!.closed).toBe(true);
  expect(sockets).toHaveLength(2);
  expect(states.at(-1)).toBe("connecting");
  gateway.close();
});

it("leaves an open connection alone when asked to reconnect", () => {
  const { gateway, sockets } = connect();
  gateway.reconnect();
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.closed).toBe(false);
  gateway.close();
});

it("skips the wait before the next attempt when asked to reconnect", () => {
  const { gateway, sockets, current } = connect();
  current().onclose?.();
  expect(sockets).toHaveLength(1);
  gateway.reconnect();
  expect(sockets).toHaveLength(2);
  vi.advanceTimersByTime(10);
  expect(sockets).toHaveLength(2);
  gateway.close();
});
