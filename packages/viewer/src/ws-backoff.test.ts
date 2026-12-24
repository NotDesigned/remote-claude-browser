// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import {
  connectGateway,
  RECONNECT_MAX_MS,
  CHEAP_RETRY_FOR_MS,
  CHEAP_RETRY_MS,
  STABLE_MS,
  type WebSocketLike,
} from "./ws";

afterEach(() => vi.useRealTimers());

class FakeSocket implements WebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  send(): void {}
  close(): void {}
}

function setup(random: () => number) {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const messages: unknown[] = [];
  const errors: Error[] = [];
  const gateway = connectGateway("wss://viewer.test/ws", (message) => messages.push(message), {
    reconnectDelayMs: 500,
    random,
    connectionKey: "page",
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onProtocolError: (error) => errors.push(error),
  });
  /** Milliseconds until the next socket is created. */
  const nextDelay = () => {
    const before = sockets.length;
    for (let elapsed = 1; elapsed <= 60_000; elapsed++) {
      vi.advanceTimersByTime(1);
      if (sockets.length > before) return elapsed;
    }
    throw new Error("never reconnected");
  };
  return { gateway, sockets, messages, errors, nextDelay };
}

it("backs off exponentially up to a cap from a gateway that ends every connection", () => {
  const h = setup(() => 1);
  const delays: number[] = [];
  for (let attempt = 0; attempt < 7; attempt++) {
    h.sockets.at(-1)!.onopen?.();
    h.sockets.at(-1)!.onclose?.({ code: 1011 });
    delays.push(h.nextDelay());
  }
  expect(delays).toEqual([500, 1_000, 2_000, 4_000, 8_000, RECONNECT_MAX_MS, RECONNECT_MAX_MS]);

  // One that lasted is replaced at once, and what fails after it backs off from the start.
  h.sockets.at(-1)!.onopen?.();
  vi.advanceTimersByTime(STABLE_MS);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(100);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(500);
  h.gateway.close();
});

it("goes on trying often on a link that breaks again and again", () => {
  const h = setup(() => 1);
  for (let attempt = 0; attempt < 6; attempt++) {
    h.sockets.at(-1)!.onopen?.();
    h.sockets.at(-1)!.onclose?.({ code: 1006 });
    expect(h.nextDelay()).toBeLessThanOrEqual(CHEAP_RETRY_MS);
  }
  h.gateway.close();
});

it("keeps trying often while a restarting gateway refuses it, and less so after two minutes", () => {
  const h = setup(() => 1);
  h.sockets[0]!.onopen?.();
  vi.advanceTimersByTime(STABLE_MS);
  const delays: number[] = [];
  let down = 0;
  while (down < CHEAP_RETRY_FOR_MS) {
    h.sockets.at(-1)!.onclose?.({ code: down === 0 ? 1012 : 1006 });
    down += delays[delays.push(h.nextDelay()) - 1]!;
  }
  expect(Math.max(...delays)).toBe(CHEAP_RETRY_MS);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(RECONNECT_MAX_MS);
  h.gateway.close();
});

it("tries less often after two minutes too when connections open and break at once", () => {
  const h = setup(() => 1);
  const delays: number[] = [];
  let troubled = 0;
  while (troubled < CHEAP_RETRY_FOR_MS) {
    h.sockets.at(-1)!.onopen?.();
    vi.advanceTimersByTime(300);
    h.sockets.at(-1)!.onclose?.({ code: 1006 });
    troubled += 300 + delays[delays.push(h.nextDelay()) - 1]!;
  }
  expect(Math.max(...delays)).toBe(CHEAP_RETRY_MS);
  h.sockets.at(-1)!.onopen?.();
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(RECONNECT_MAX_MS);

  // Quick again when the page is looked at anew, and once one has held.
  h.gateway.setVisible(false);
  h.gateway.setVisible(true);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(CHEAP_RETRY_MS);
  h.sockets.at(-1)!.onopen?.();
  vi.advanceTimersByTime(STABLE_MS);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  h.nextDelay();
  for (let attempt = 0; attempt < 5; attempt++) {
    h.sockets.at(-1)!.onclose?.({ code: 1006 });
    expect(h.nextDelay()).toBeLessThanOrEqual(CHEAP_RETRY_MS);
  }
  h.gateway.close();
});

it("spreads reconnects over the upper half of each delay", () => {
  const h = setup(() => 0);
  h.sockets[0]!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(250);
  h.sockets.at(-1)!.onclose?.({ code: 1006 });
  expect(h.nextDelay()).toBe(500);
  h.gateway.close();
});

it("comes back at once when asked to probe while waiting out a backoff", () => {
  const h = setup(() => 1);
  for (let attempt = 0; attempt < 4; attempt++) {
    h.sockets.at(-1)!.onclose?.({ code: 1006 });
    if (attempt < 3) h.nextDelay();
  }
  const before = h.sockets.length;
  h.gateway.probe();
  expect(h.sockets).toHaveLength(before + 1);
  h.gateway.close();
});

it("ignores a message type it does not know instead of treating it as a broken stream", () => {
  const h = setup(() => 1);
  h.sockets[0]!.onopen?.();
  h.sockets[0]!.onmessage?.({ data: JSON.stringify({ t: "from-the-future", tab: "T1" }) });
  h.sockets[0]!.onmessage?.({ data: JSON.stringify({ t: "resync", tab: "T1" }) });
  expect(h.errors).toEqual([]);
  expect(h.messages).toEqual([{ t: "resync", tab: "T1" }]);
  h.gateway.close();
});
