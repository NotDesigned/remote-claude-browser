// @vitest-environment node
import { BINDING_NAME, ChunkReassembler, type AgentMsg } from "@mirror/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createEmitter, MAX_QUEUED_CHARS, MAX_QUEUED_MESSAGES, type BindingFn } from "./emit";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** An emitter whose binding comes only when `ready` is called. */
function lateBinding() {
  vi.useFakeTimers();
  const payloads: string[] = [];
  let binding: BindingFn | undefined;
  const emitter = createEmitter(7, { get: () => binding });
  return {
    emitter,
    payloads,
    async ready() {
      binding = (payload) => payloads.push(payload);
      await vi.advanceTimersByTimeAsync(200);
    },
  };
}

const ids = (payloads: string[]) => payloads.map((payload) => Number(payload.split("|")[2]));

it("sends what waited for the binding, in order, once it comes", async () => {
  const { emitter, payloads, ready } = lateBinding();
  for (let i = 0; i < 3; i++)
    emitter.emit({ kind: "hello", docId: 7, url: `u${i}`, isTop: true, ts: i });
  expect(payloads).toEqual([]);
  await ready();
  expect(ids(payloads)).toEqual([0, 1, 2]);
  const reassembler = new ChunkReassembler();
  expect(
    payloads.map((payload) => (reassembler.add(payload) as AgentMsg & { url: string }).url),
  ).toEqual(["u0", "u1", "u2"]);
});

it("keeps the first and the latest messages when the binding never comes", async () => {
  const { emitter, payloads, ready } = lateBinding();
  const total = MAX_QUEUED_MESSAGES + 50;
  for (let i = 0; i < total; i++)
    emitter.emit({ kind: "hello", docId: 7, url: "", isTop: true, ts: i });
  await ready();
  const sent = ids(payloads);
  expect(sent).toHaveLength(MAX_QUEUED_MESSAGES);
  // The gap after the first message is what tells the gateway to ask for a new snapshot.
  expect(sent[0]).toBe(0);
  expect(sent[1]).toBe(total - MAX_QUEUED_MESSAGES + 1);
  expect(sent.at(-1)).toBe(total - 1);
});

it("drops whole messages, never part of one, to stay within its size", async () => {
  const { emitter, payloads, ready } = lateBinding();
  const big = "x".repeat(Math.floor(MAX_QUEUED_CHARS / 4));
  for (let i = 0; i < 6; i++)
    emitter.emit({ kind: "hello", docId: 7, url: big, isTop: true, ts: i });
  await ready();
  const reassembler = new ChunkReassembler();
  const complete = payloads
    .map((payload) => reassembler.add(payload))
    .filter((msg) => msg !== null);
  expect(reassembler.pendingCount).toBe(0);
  expect(complete.map((msg) => (msg as AgentMsg & { ts: number }).ts)).toEqual([0, 4, 5]);
});

it("with the bridge's handle, never looks for a binding on window", async () => {
  vi.useFakeTimers();
  const payloads: string[] = [];
  vi.stubGlobal("window", { [BINDING_NAME]: (payload: string) => payloads.push(payload) });
  let binding: BindingFn | undefined;
  const emitter = createEmitter(7, { get: () => binding });
  emitter.emit({ kind: "hello", docId: 7, url: "", isTop: true, ts: 0 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(payloads).toEqual([]);
  binding = (payload) => payloads.push(payload);
  await vi.advanceTimersByTimeAsync(200);
  expect(ids(payloads)).toEqual([0]);
});

it("without a handle, waits for a binding on window and makes it non-enumerable", async () => {
  vi.useFakeTimers();
  const payloads: string[] = [];
  const page: Record<string, unknown> = {};
  vi.stubGlobal("window", page);
  const emitter = createEmitter(7);
  emitter.emit({ kind: "hello", docId: 7, url: "", isTop: true, ts: 0 });
  page[BINDING_NAME] = (payload: string) => payloads.push(payload);
  expect(Object.getOwnPropertyDescriptor(page, BINDING_NAME)?.enumerable).toBe(true);
  await vi.advanceTimersByTimeAsync(200);
  expect(ids(payloads)).toEqual([0]);
  expect(Object.getOwnPropertyDescriptor(page, BINDING_NAME)?.enumerable).toBe(false);
  emitter.emit({ kind: "hello", docId: 7, url: "", isTop: true, ts: 1 });
  expect(ids(payloads)).toEqual([0, 1]);
});

/** The private bridge's handle: ready when the isolated side says so. */
function bridgeHandle() {
  vi.useFakeTimers();
  const payloads: string[] = [];
  let ready = false;
  const listeners: (() => void)[] = [];
  const handle = {
    get: (): BindingFn | undefined =>
      ready ? (payload: string) => void payloads.push(payload) : undefined,
    onReady: (listener: () => void) => void listeners.push(listener),
  };
  return {
    handle,
    payloads,
    ready() {
      ready = true;
      for (const listener of listeners) listener();
    },
  };
}

it("sends what waited the moment the bridge is ready, without polling for it", async () => {
  const bridge = bridgeHandle();
  const emitter = createEmitter(7, bridge.handle);
  for (let i = 0; i < 3; i++)
    emitter.emit({ kind: "hello", docId: 7, url: `u${i}`, isTop: true, ts: i });
  expect(vi.getTimerCount()).toBe(0);
  expect(bridge.payloads).toEqual([]);
  bridge.ready();
  expect(ids(bridge.payloads)).toEqual([0, 1, 2]);
  // The isolated side repeats its ready signal: nothing is sent twice.
  bridge.ready();
  emitter.emit({ kind: "hello", docId: 7, url: "u3", isTop: true, ts: 3 });
  bridge.ready();
  expect(ids(bridge.payloads)).toEqual([0, 1, 2, 3]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(ids(bridge.payloads)).toEqual([0, 1, 2, 3]);
});

it("keeps its drop policy for what waits for the bridge", () => {
  const bridge = bridgeHandle();
  const emitter = createEmitter(7, bridge.handle);
  const total = MAX_QUEUED_MESSAGES + 5;
  for (let i = 0; i < total; i++)
    emitter.emit({ kind: "hello", docId: 7, url: "", isTop: true, ts: i });
  bridge.ready();
  const sent = ids(bridge.payloads);
  expect(sent).toHaveLength(MAX_QUEUED_MESSAGES);
  expect(sent[0]).toBe(0);
  expect(sent[1]).toBe(total - MAX_QUEUED_MESSAGES + 1);
  expect(sent.at(-1)).toBe(total - 1);
});

it("holds messages back, and sends those that belong first before them", () => {
  const payloads: string[] = [];
  const emitter = createEmitter(7, { get: () => (payload) => payloads.push(payload) });
  const hello = (url: string) => emitter.emit({ kind: "hello", docId: 7, url, isTop: true, ts: 1 });
  hello("before");
  const release = emitter.hold();
  hello("held");
  emitter.emitClipboard("held too");
  expect(payloads).toHaveLength(1);
  release(() => hello("first"));
  hello("after");
  const reassembler = new ChunkReassembler();
  expect(
    payloads.map((payload) => {
      const message = reassembler.add(payload) as AgentMsg & { url?: string; text?: string };
      return message.url ?? message.text;
    }),
  ).toEqual(["before", "first", "held", "held too", "after"]);
  expect(ids(payloads)).toEqual([0, 1, 2, 3, 4]);
});
