// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_CONFIG } from "./config";
import type { EachDocument } from "./each-document";
import { createMainWorldBridge } from "./main-world-bridge";

const names = {
  ...DEFAULT_AGENT_CONFIG.bridge,
  outboundEventName: "out-7f3a",
  inboundEventName: "in-7f3a",
  nodeResponseEventName: "node-7f3a",
  readyEventName: "ready-7f3a",
};

let page: EventTarget;
let starts: ((document: Document, reopened: boolean) => void)[];
const eachDocument: EachDocument = (start) => {
  starts.push(start);
  start(page as Document, false);
};
/** The window shows another document. */
const navigate = () => {
  page = new EventTarget();
  vi.stubGlobal("document", page);
  for (const start of starts) start(page as Document, false);
};
/** As the browser's: it takes no other submitter than an element. */
class SubmitEvent extends Event {
  readonly submitter: object | null;
  constructor(type: string, { submitter }: { submitter: object | null }) {
    super(type);
    if (submitter !== null && !("tagName" in submitter)) throw new TypeError("no element");
    this.submitter = submitter;
  }
}
beforeEach(() => {
  vi.stubGlobal("SubmitEvent", SubmitEvent);
  starts = [];
  navigate();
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
  const bridge = createMainWorldBridge(names, eachDocument);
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
  const bridge = createMainWorldBridge(names, eachDocument);
  expect(bridge.emitBinding.get()).toBeUndefined();
  ready();
  expect(bridge.emitBinding.get()).toEqual(expect.any(Function));
});

it("tells its ready listeners each time, once the binding is there", () => {
  const bridge = createMainWorldBridge(names, eachDocument);
  const seen: boolean[] = [];
  bridge.emitBinding.onReady!(() => seen.push(bridge.emitBinding.get() !== undefined));
  expect(seen).toEqual([]);
  ready();
  ready();
  expect(seen).toEqual([true, true]);
});

it("sends each payload as its lane, a newline and the payload itself", () => {
  const seen = outbound();
  const bridge = createMainWorldBridge(names, eachDocument);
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

it("goes on in the next document of the window, once the isolated side is ready there", () => {
  const { bridge, calls } = installed();
  const waiting: string[] = [];
  bridge.emitBinding.onReady!(() => waiting.push("first document"));
  ready();
  navigate();
  expect(bridge.emitBinding.get()).toBeUndefined();
  bridge.emitBinding.onReady!(() => waiting.push("next document"));
  const seen = outbound();
  ready();
  bridge.emitBinding.get()!("hello");
  inbound(JSON.stringify({ method: "command", args: [{ cmd: "ping" }] }));
  expect(waiting).toEqual(["first document", "next document"]);
  expect(seen).toEqual(["agent\nhello"]);
  expect(calls).toEqual([["command", { cmd: "ping" }]]);
});

it("answers a node request with that node, wherever it is, and nothing for what is no element", () => {
  const { nodes } = installed();
  const element = Object.assign(new EventTarget(), { tagName: "IFRAME" });
  nodes.set(5, element).set(7, new EventTarget());
  const answered: unknown[] = [];
  page.addEventListener(names.nodeResponseEventName, (event) =>
    answered.push((event as unknown as SubmitEvent).submitter),
  );

  for (const id of ["5", 6, 7, 5]) inbound(JSON.stringify({ method: "node", args: [id] }));
  expect(answered).toEqual([null, element]);
});
