// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_CONFIG } from "./config";
import { createMainWorldBridge } from "./main-world-bridge";

const names = {
  ...DEFAULT_AGENT_CONFIG.bridge,
  outboundEventName: "out-7f3a",
  inboundEventName: "in-7f3a",
  nodeResponseEventName: "node-7f3a",
  readyEventName: "ready-7f3a",
};

let page: EventTarget;
beforeEach(() => {
  page = new EventTarget();
  vi.stubGlobal("document", page);
});
afterEach(() => vi.unstubAllGlobals());

/** What the isolated side would read from the outbound event. */
function outbound(): unknown[] {
  const seen: unknown[] = [];
  page.addEventListener(names.outboundEventName, (event) =>
    seen.push((event as CustomEvent).detail),
  );
  return seen;
}
const ready = () => page.dispatchEvent(new CustomEvent(names.readyEventName));
const inbound = (detail: unknown) =>
  page.dispatchEvent(new CustomEvent(names.inboundEventName, { detail }));

function installed() {
  const bridge = createMainWorldBridge(names);
  const calls: [string, unknown][] = [];
  const nodes = new Map<number, EventTarget>();
  bridge.install({
    command: (value) => calls.push(["command", value]),
    voice: (value) => calls.push(["voice", value]),
    notify: (value) => calls.push(["notify", value]),
    node: (id) => {
      calls.push(["node", id]);
      return (nodes.get(id) as unknown as Node | undefined) ?? null;
    },
  });
  return { bridge, calls, nodes };
}

it("has no binding until the isolated side says it is ready", () => {
  const bridge = createMainWorldBridge(names);
  expect(bridge.emitBinding.get()).toBeUndefined();
  ready();
  expect(bridge.emitBinding.get()).toEqual(expect.any(Function));
});

it("tells its ready listeners each time, once the binding is there", () => {
  const bridge = createMainWorldBridge(names);
  const seen: boolean[] = [];
  bridge.emitBinding.onReady!(() => seen.push(bridge.emitBinding.get() !== undefined));
  expect(seen).toEqual([]);
  ready();
  ready();
  expect(seen).toEqual([true, true]);
});

it("sends each payload as its lane, a newline and the payload itself", () => {
  const seen = outbound();
  const bridge = createMainWorldBridge(names);
  ready();
  bridge.emitBinding.get()!('M2|1|0|0|1|{"kind":"hello"}');
  bridge.notifyVideoBlocked(12);
  bridge.notifyVideoBlocked();
  expect(seen).toEqual([
    'agent\nM2|1|0|0|1|{"kind":"hello"}',
    'rtc-blocked\n{"id":12}',
    "rtc-blocked\n{}",
  ]);
});

it("hands the first argument of command, voice and notify to their handlers", () => {
  const { calls } = installed();
  inbound(JSON.stringify({ method: "command", args: [{ cmd: "ping", reqId: 1 }, "extra"] }));
  inbound(JSON.stringify({ method: "voice", args: [{ state: true }] }));
  inbound(JSON.stringify({ method: "notify", args: [] }));
  expect(calls).toEqual([
    ["command", { cmd: "ping", reqId: 1 }],
    ["voice", { state: true }],
    ["notify", undefined],
  ]);
});

it("ignores what is not a string holding a {method, args} envelope it knows", () => {
  const { calls } = installed();
  inbound(42);
  inbound({ method: "command", args: [1] });
  inbound("{not json");
  inbound("null");
  inbound('"command"');
  inbound(JSON.stringify({ method: "command", args: { 0: 1 } }));
  inbound(JSON.stringify({ method: "command" }));
  inbound(JSON.stringify({ method: "rtc", args: [1] }));
  inbound(JSON.stringify({ args: [1] }));
  expect(calls).toEqual([]);
});

it("answers a node request on that node, only for a numeric id of a node it has", () => {
  const { calls, nodes } = installed();
  const node = new EventTarget();
  nodes.set(5, node);
  const answered: EventTarget[] = [];
  node.addEventListener(names.nodeResponseEventName, (event) => answered.push(event.target!));
  page.addEventListener(names.nodeResponseEventName, () => answered.push(page));

  inbound(JSON.stringify({ method: "node", args: ["5"] }));
  inbound(JSON.stringify({ method: "node", args: [6] }));
  expect(answered).toEqual([]);
  inbound(JSON.stringify({ method: "node", args: [5] }));
  expect(answered).toEqual([node]);
  expect(calls).toEqual([
    ["node", 6],
    ["node", 5],
  ]);
});
