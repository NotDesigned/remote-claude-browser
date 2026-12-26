import { PIECE_SIZE, piecesOf } from "@mirror/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectGateway, RTT_INTERVAL_MS } from "./ws";

class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  sent: string[] = [];

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(value: unknown) {
    this.onmessage?.({ data: value });
  }

  send(value: string) {
    this.sent.push(value);
  }

  close(code?: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe("connectGateway", () => {
  beforeEach(() => vi.useFakeTimers());

  it("drops messages sent before open and decodes Down messages", () => {
    const sockets: FakeSocket[] = [];
    const received: unknown[] = [];
    const gateway = connectGateway("ws://example.test/ws", (message) => received.push(message), {
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    });

    gateway.send({ t: "resync-req", tab: "T1", reason: "test" });
    expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([]);
    gateway.send({ t: "resync-req", tab: "T1", reason: "test" });
    expect(sockets[0]!.sent.map((raw): unknown => JSON.parse(raw))).toEqual([
      { t: "resync-req", tab: "T1", reason: "test" },
    ]);

    sockets[0]!.receive(JSON.stringify({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [] }));
    expect(received).toEqual([{ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [] }]);
    gateway.close();
  });

  it("leaves a whole page unread while nobody is to wait for it, and what is said of it since", () => {
    const socket = new FakeSocket();
    const received: string[] = [];
    let later = true;
    const gateway = connectGateway(
      "ws://example.test/ws",
      (message) => received.push(`${message.t} ${"seq" in message ? message.seq : ""}`),
      { socketFactory: () => socket, readLater: () => later },
    );
    socket.open();
    const large = (seq: number, reason?: string) => {
      const meta = {
        type: 4,
        timestamp: 1,
        data: { href: "x".repeat(PIECE_SIZE), width: 1, height: 1 },
      };
      const message = { t: "snapshot", tab: "T1", epoch: 1, seq, data: [meta], reason };
      for (const piece of piecesOf(JSON.stringify(message))) socket.receive(piece);
    };
    const delta = (seq: number) =>
      socket.receive(JSON.stringify({ t: "delta", tab: "T1", epoch: 1, seq, data: [] }));
    delta(1);
    large(2);
    delta(3);
    socket.receive(JSON.stringify({ t: "driver", viewerId: "me" }));
    expect(received).toEqual(["delta 1", "driver "]);
    // It is not asked for once more.
    expect(gateway.receiving).toBe(true);
    gateway.read();
    expect(received.splice(0)).toEqual(["delta 1", "driver ", "snapshot 2", "delta 3"]);
    expect(gateway.receiving).toBe(false);
    // One in a new size is answered at once, after what came before it.
    large(4);
    large(5, "viewport");
    expect(received.splice(0)).toEqual(["snapshot 4", "snapshot 5"]);
    later = false;
    large(6);
    expect(received).toEqual(["snapshot 6"]);
    gateway.close();
  });

  it("reconnects without a resume cursor and reports a restored connection", () => {
    const sockets: FakeSocket[] = [];
    const states: Array<[string, boolean]> = [];
    const gateway = connectGateway("ws://example.test/ws", () => {}, {
      reconnectDelayMs: 25,
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onStateChange: (state, reconnected) => states.push([state, reconnected]),
    });

    sockets[0]!.open();
    sockets[0]!.close();
    vi.advanceTimersByTime(25);
    sockets[1]!.open();

    expect(states).toEqual([
      ["connecting", false],
      ["open", false],
      ["closed", true],
      ["connecting", true],
      ["open", true],
    ]);
    gateway.close();
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
  });

  it("sends fresh view state on reconnect without replaying disconnected input", () => {
    const sockets: FakeSocket[] = [];
    let gateway: ReturnType<typeof connectGateway>;
    gateway = connectGateway("ws://example.test/ws", () => {}, {
      reconnectDelayMs: 25,
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onStateChange(state, reconnected) {
        if (state === "open" && reconnected) {
          gateway.send({ t: "view", tab: "T1", w: 1280, h: 720, dpr: 1 });
          gateway.send({ t: "resync-req", tab: "T1", reason: "ws reconnect" });
        }
      },
    });
    sockets[0]!.open();
    sockets[0]!.close();
    gateway.send({
      t: "key",
      tab: "T1",
      kind: "down",
      key: "a",
      code: "KeyA",
      mods: 0,
    });
    vi.advanceTimersByTime(25);
    gateway.send({ t: "text", tab: "T1", insert: "typed while reconnecting" });
    expect(sockets[0]!.sent).toEqual([]);
    expect(sockets[1]!.sent).toEqual([]);
    sockets[1]!.open();

    expect(sockets[1]!.sent.map((raw): unknown => JSON.parse(raw))).toEqual([
      { t: "view", tab: "T1", w: 1280, h: 720, dpr: 1 },
      { t: "resync-req", tab: "T1", reason: "ws reconnect" },
    ]);
    gateway.close();
  });

  it("contains malformed wire data at the decode choke point", () => {
    const socket = new FakeSocket();
    const errors: string[] = [];
    const gateway = connectGateway("ws://example.test/ws", () => {}, {
      socketFactory: () => socket,
      onProtocolError: (error) => errors.push(error.message),
    });
    socket.open();
    socket.receive("not json");
    expect(errors).toEqual(["Down: not JSON"]);
    gateway.close();
  });

  it.each([
    [4009, "replaced"],
    [4010, "ended"],
    [4013, "unavailable"],
  ] as const)("stops on close code %s without reconnecting", (code, state) => {
    const sockets: FakeSocket[] = [],
      states: string[] = [];
    const gateway = connectGateway("ws://example.test/ws?sid=client-1", () => {}, {
      reconnectDelayMs: 25,
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onStateChange: (state) => states.push(state),
    });
    sockets[0]!.open();
    vi.advanceTimersByTime(RTT_INTERVAL_MS);
    expect(sockets[0]!.sent).toHaveLength(1);
    sockets[0]!.close(code);
    gateway.send({ t: "text", tab: "T1", insert: "stale page input" });
    vi.advanceTimersByTime(10000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent).toHaveLength(1);
    expect(states).toEqual(["connecting", "open", state]);
    gateway.close();
  });

  it("retains a page connection key across normal reconnects while different pages get new keys", () => {
    const urls: string[] = [],
      sockets: FakeSocket[] = [];
    const factory = (url: string) => {
      urls.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    };
    const first = connectGateway("ws://example.test/ws?sid=client-1", () => {}, {
      socketFactory: factory,
      reconnectDelayMs: 25,
    });
    sockets[0]!.open();
    sockets[0]!.close(1006);
    vi.advanceTimersByTime(25);
    expect(new URL(urls[0]!).searchParams.get("sid")).toBe("client-1");
    expect(new URL(urls[0]!).searchParams.get("connectionKey")).toBeTruthy();
    const again = new URL(urls[1]!);
    expect(again.searchParams.get("lost")).toMatch(/^code-1006\.\d+\.1$/);
    again.searchParams.delete("lost");
    expect(again.href).toBe(urls[0]);
    const second = connectGateway("ws://example.test/ws?sid=client-1", () => {}, {
      socketFactory: factory,
    });
    expect(new URL(urls[2]!).searchParams.get("connectionKey")).not.toBe(
      new URL(urls[0]!).searchParams.get("connectionKey"),
    );
    first.close();
    second.close();
  });
});
