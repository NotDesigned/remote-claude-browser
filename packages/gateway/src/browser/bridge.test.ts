import { describe, expect, it, vi } from "vitest";

import vm from "node:vm";
import { callFrameAgent, ensureAgentBridgeChannel, isolatedAgentBridgeSource } from "./bridge";
import type { BrowserHandle } from "./launch";

function browserWith(send: (method: string, params: Record<string, unknown>) => unknown) {
  return {
    onDetached: vi.fn(),
    onSessionEvent: vi.fn(),
    send: vi.fn(async (_session: string, method: string, params: Record<string, unknown>) =>
      send(method, params),
    ),
  } as unknown as BrowserHandle;
}

describe("calling a frame's agent", () => {
  it("opens one private world per frame and uses it again", async () => {
    let worlds = 100;
    const opened: unknown[] = [];
    const used: unknown[] = [];
    const browser = browserWith((method, params) => {
      if (method === "Page.createIsolatedWorld") {
        opened.push(params.frameId);
        return { executionContextId: ++worlds };
      }
      used.push(params.contextId);
      return { result: {} };
    });

    await callFrameAgent(browser, "session", "frame-a", "command", [{ cmd: "ping" }]);
    await callFrameAgent(browser, "session", "frame-a", "command", [{ cmd: "ping" }]);
    await callFrameAgent(browser, "session", "frame-b", "command", [{ cmd: "ping" }]);

    expect(opened).toEqual(["frame-a", "frame-b"]);
    expect(used).toEqual([101, 101, 102]);
  });

  it("opens a new world when a navigation has taken the old one", async () => {
    let worlds = 0;
    let failing = false;
    const browser = browserWith((method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: ++worlds };
      if (failing) {
        failing = false;
        throw new Error("Cannot find context with specified id");
      }
      return { result: {} };
    });

    await callFrameAgent(browser, "session", "frame", "command", [{ cmd: "ping" }]);
    failing = true;
    await expect(
      callFrameAgent(browser, "session", "frame", "command", [{ cmd: "ping" }]),
    ).resolves.toEqual({ result: {} });
    expect(worlds).toBe(2);
  });

  it("does not take a frame's number from another process", async () => {
    let worlds = 100;
    const used: unknown[] = [];
    const browser = browserWith((method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: ++worlds };
      used.push(params.contextId);
      return { result: {} };
    });
    await callFrameAgent(browser, "session", "frame", "command", [{ cmd: "ping" }]);
    for (const [method, listener] of vi.mocked(browser.onSessionEvent).mock.calls)
      if (method === "Page.frameNavigated")
        listener("session", { frame: { id: "frame" }, type: "Navigation" } as never);
    // World 101 is there again, and of some other frame: nothing would fail.
    await callFrameAgent(browser, "session", "frame", "command", [{ cmd: "ping" }]);
    expect(used).toEqual([101, 102]);
  });

  /** The bridge in a window that shows `document`; `tick` is one turn of its timer. */
  function isolatedWorld(document: EventTarget) {
    const channel = ensureAgentBridgeChannel(
      browserWith(() => ({ result: {} })),
      "outbound-session",
    );
    const received: string[] = [];
    let tick = () => {};
    const context = vm.createContext({
      window: Object.assign(new EventTarget(), {
        document,
        EventTarget,
        Event,
        MutationObserver: class {
          observe() {}
        },
      }),
      EventTarget,
      CustomEvent,
      Document: class {
        querySelectorAll() {
          return [];
        }
      },
      document,
      setInterval: (callback: () => void) => {
        tick = callback;
        return 1;
      },
      setTimeout: (callback: () => void) => callback(),
      clearInterval: () => undefined,
      JSON,
      Object,
      [channel.bindingName]: (payload: string) => received.push(payload),
      [channel.rtcBindingName]: () => undefined,
    });
    vm.runInContext(isolatedAgentBridgeSource(channel), context);
    return { channel, context, received, tick: () => tick() };
  }

  it("passes the agent's chunks to the binding as they are, without a JSON envelope", () => {
    const document = new EventTarget();
    const { channel, received } = isolatedWorld(document);
    const chunk = 'M2|1|0|0|1|{"kind":"rrweb","text":"a \\"quoted\\"\\nline"}';
    document.dispatchEvent(
      new CustomEvent(channel.outboundEventName, { detail: `agent\n${chunk}` }),
    );
    document.dispatchEvent(new CustomEvent(channel.outboundEventName, { detail: "no lane" }));
    expect(received).toEqual([chunk]);
  });

  it("hears the next document of its window from the moment it says there that it is ready", () => {
    const { channel, context, received, tick } = isolatedWorld(new EventTarget());
    // The recorder there sends what it has as soon as it hears that, and says the first of it once.
    const next = new EventTarget();
    next.addEventListener(channel.readyEventName, () =>
      next.dispatchEvent(new CustomEvent(channel.outboundEventName, { detail: "agent\nhello" })),
    );
    context.document = next;
    tick();
    expect(received).toEqual(["hello"]);
  });

  it("sends a command through the channel's private event, whatever it contains", async () => {
    let expression = "";
    const browser = browserWith((method, params) => {
      if (method === "Runtime.evaluate") expression = params.expression as string;
      return { executionContextId: 1, result: {} };
    });
    const channel = ensureAgentBridgeChannel(browser, "session");
    const cmd = { cmd: "value", value: '"</x>\\' };

    await callFrameAgent(browser, "session", "frame", "command", [cmd]);

    const heard: { name: string; detail: string }[] = [];
    class FakeEvent {
      constructor(
        readonly name: string,
        readonly init: { detail: string },
      ) {}
    }
    new Function("document", "CustomEvent", expression)(
      {
        dispatchEvent: (event: FakeEvent) =>
          heard.push({ name: event.name, detail: event.init.detail }),
      },
      FakeEvent,
    );
    expect(heard[0]?.name).toBe(channel.inboundEventName);
    expect(JSON.parse(heard[0]!.detail)).toEqual({ method: "command", args: [cmd] });
  });
});
