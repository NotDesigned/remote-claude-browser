import type { AgentCmdInput, AgentMsg, CaretPlace, CmdRes, Up } from "@mirror/protocol";
import { Mod, NODE_IN_FRAME_ERROR } from "@mirror/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLink, CdpSend } from "../types";
import {
  KEEPING_MS,
  LEAVING_MS,
  STALL_MS,
  createInputRelay,
  valueFailureReason,
  type InputMsg,
  type InputOutcome,
} from "./relay";

const pointer = (kind: "move" | "down" | "up" | "wheel"): Extract<Up, { t: "ptr" }> => ({
  t: "ptr",
  tab: "tab-1",
  kind,
  nodeId: 42,
  rx: 0.5,
  ry: 0.25,
  vx: 700,
  vy: 500,
  button: 0,
  buttons: kind === "up" ? 0 : 1,
  mods: Mod.Shift,
  clicks: 2,
  dx: 4,
  dy: 9,
});

/** What the page is asked for a press of `pointer`. */
const PRESSED = { cmd: "rect", nodeId: 42, press: { rx: 0.5, ry: 0.25 } };

function harness(
  options: {
    resolve?: () => Promise<CmdRes>;
    rect?: (call: number) => Promise<CmdRes>;
    driver?: string;
    allowed?: boolean;
    allows?: () => boolean;
    /** Runs while Chromium takes a mouse press. */
    pressed?: () => void;
    session?: string;
    value?: () => Promise<CmdRes>;
    nativePointer?: Parameters<typeof createInputRelay>[0]["nativePointer"];
    wheelpoint?: (command: Extract<AgentCmdInput, { cmd: "wheelpoint" }>) => Promise<CmdRes>;
    caretTail?: () => Promise<CmdRes>;
    cdpError?: (method: string) => Error | undefined;
    /** Holds back Chromium's answer to a command. */
    cdpAnswer?: (params: Record<string, unknown> | undefined) => Promise<unknown> | undefined;
    remotePlatform?: () => "mac" | "other";
    phone?: boolean;
    hooks?: Pick<
      Parameters<typeof createInputRelay>[0],
      "onDispatched" | "onReset" | "focusedField" | "textReady" | "zoomed"
    >;
  } = {},
) {
  const cdp: { sessionId: string; method: string; params?: Record<string, unknown> }[] = [];
  const commands: AgentCmdInput[] = [];
  const notes: string[] = [];
  let rectCalls = 0;
  const agentLink: AgentLink = {
    async *msgs(): AsyncIterable<AgentMsg> {},
    async sendCmd(_tabId, command) {
      commands.push(command);
      if (command.cmd === "resolve") {
        return (
          options.resolve?.() ?? {
            reqId: commands.length,
            ok: true,
            data: { kind: "local" },
          }
        );
      }
      if (command.cmd === "rect") {
        rectCalls += 1;
        return (
          options.rect?.(rectCalls) ??
          Promise.resolve({
            reqId: rectCalls,
            ok: true,
            data: { x: 10, y: 20, w: 100, h: 80, visible: true },
          })
        );
      }
      if (command.cmd === "value" && options.value) return options.value();
      if (command.cmd === "wheelpoint" && options.wheelpoint) return options.wheelpoint(command);
      if (command.cmd === "caret-tail" && options.caretTail) return options.caretTail();
      return { reqId: commands.length, ok: true };
    },
  };
  const send: CdpSend = async (sessionId, method, params) => {
    cdp.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
    if (params?.type === "mousePressed") options.pressed?.();
    const error = options.cdpError?.(method);
    if (error !== undefined) throw error;
    await options.cdpAnswer?.(params);
    return {};
  };
  const relay = createInputRelay({
    agentLink,
    send,
    sessionFor: () => options.session ?? "session-1",
    isDriver: (viewerId) => viewerId === (options.driver ?? "driver"),
    allowsInput: () => options.allows?.() ?? options.allowed ?? true,
    showsDocument: (_tab, epoch) => epoch >= 5,
    noteInput: (tabId, hover) => notes.push(hover ? `${tabId}:hover` : tabId),
    viewportFor: () => ({ w: 640, h: 480 }),
    nativePointer: options.nativePointer,
    ...(options.remotePlatform ? { remotePlatform: options.remotePlatform } : {}),
    phone: options.phone === true,
    ...options.hooks,
  });
  return { relay, cdp, commands, notes, rectCalls: () => rectCalls };
}

describe("InputRelay acknowledgement hooks", () => {
  it("reports each dispatch once, a merged hover as the newest message it became", async () => {
    let release!: (value: CmdRes) => void;
    const reported: Array<[string, number | undefined, InputOutcome]> = [];
    const h = harness({
      rect: (call) =>
        call === 1
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve({
              reqId: call,
              ok: true,
              data: { x: 10, y: 20, w: 100, h: 80, visible: true },
            }),
      hooks: {
        onDispatched: (viewerId, msg, outcome) => reported.push([viewerId, msg.iseq, outcome]),
      },
    });
    const hover = (iseq: number) => ({ ...pointer("move"), buttons: 0, iseq });
    const first = h.relay("driver", hover(1));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const merged = [2, 3, 4].map((iseq) => h.relay("driver", hover(iseq)));
    const refused = h.relay("spectator", { ...pointer("down"), iseq: 5 });
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await Promise.all([first, ...merged, refused]);
    expect(reported).toEqual([
      ["driver", 1, "done"],
      ["driver", 4, "done"],
      ["spectator", 5, "refused"],
    ]);
  });

  it("gives typing to no other document than its own, and tells that from what the page refused", async () => {
    const reported: Array<[string, InputOutcome]> = [];
    const h = harness({
      value: async () => ({ reqId: 1, ok: false, err: "no longer" }),
      hooks: { onDispatched: (_viewer, msg, outcome) => reported.push([msg.t, outcome]) },
    });
    const tab = "tab-1";
    const enter = { t: "key", tab, kind: "down", key: "Enter", code: "Enter", mods: 0 } as const;
    const value = { t: "value", tab, nodeId: 42, value: "1" } as const;
    const text = { t: "text", tab, insert: "x" } as const;
    for (const message of [text, enter, value]) await h.relay("driver", { ...message, epoch: 4 });
    expect([h.cdp, h.commands]).toEqual([[], []]);
    await h.relay("driver", { ...text, epoch: 5 });
    await h.relay("driver", { ...value, epoch: 5 });
    // Held back for the value, and the person hears that.
    await h.relay("driver", { ...enter, epoch: 5 });
    expect(h.cdp.map(({ params }) => params?.text)).toEqual(["x"]);
    expect(reported).toEqual([
      ["text", "refused"],
      ["key", "refused"],
      ["value", "refused"],
      ["text", "done"],
      ["value", "failed"],
      ["key", "failed"],
    ]);
  });

  it("serializes queued tasks with input", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({
      rect: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const order: string[] = [];
    const click = h.relay("driver", pointer("down"));
    h.relay.enqueue("tab-1", async () => {
      order.push(`task after ${h.cdp.length} input`);
    });
    const typed = h.relay("driver", { t: "text", tab: "tab-1", insert: "a" });
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await Promise.all([click, typed]);
    expect(order).toEqual(["task after 1 input"]);
    expect(h.cdp.map((entry) => entry.method)).toEqual([
      "Input.dispatchMouseEvent",
      "Input.insertText",
    ]);
  });

  it("waits no longer for a page that takes no more: what Chromium has is done, the rest refused", async () => {
    const reported: Array<[number | undefined, string]> = [];
    const h = harness({
      cdpAnswer: () => (h.cdp.length < 3 ? new Promise(() => {}) : undefined),
      hooks: { onDispatched: (_viewer, msg, outcome) => reported.push([msg.iseq, outcome]) },
    });
    const key = (kind: "down" | "up", iseq: number): InputMsg => ({
      t: "key",
      tab: "tab-1",
      kind,
      key: "a",
      code: "KeyA",
      mods: 0,
      iseq,
    });
    const inputs = [
      h.relay("driver", key("down", 1)),
      h.relay("driver", key("up", 2)),
      h.relay("driver", { t: "text", tab: "tab-1", insert: "b", iseq: 3 }),
    ];
    // The page has not come to the second, which waits in Chromium behind the first.
    await vi.waitFor(() => expect(h.cdp).toHaveLength(2));
    h.relay.resetTab("tab-1");
    expect(await Promise.all(inputs)).toEqual([true, false, false]);
    expect(reported).toEqual([
      [1, "done"],
      [2, "refused"],
      [3, "refused"],
    ]);
    // What comes next is another queue's.
    expect(await h.relay("driver", key("up", 4))).toBe(true);
    expect(h.cdp.map(({ params }) => params?.type)).toEqual(["keyDown", "keyUp", "keyUp"]);
  });

  describe("handled", () => {
    /** Chromium answers the keys as the test says, and the tab's input so far is waited for after `ms`. */
    async function typed(keys: readonly string[], ms = 0) {
      const answers: (() => void)[] = [];
      const h = harness({ cdpAnswer: () => new Promise<void>((resolve) => answers.push(resolve)) });
      for (const key of keys)
        void h.relay("driver", { t: "key", tab: "tab-1", kind: "down", key, code: "", mods: 0 });
      await vi.advanceTimersByTimeAsync(ms);
      let isOver = false;
      void h.relay.handled("tab-1").then(() => (isOver = true));
      await vi.advanceTimersByTimeAsync(0);
      return { ...h, answers, isOver: () => isOver };
    }
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("waits for all that was typed, as long as the page takes some of it", async () => {
      const { answers, isOver } = await typed(["a", "b", "c"]);
      for (const answer of answers) {
        await vi.advanceTimersByTimeAsync(STALL_MS - 1);
        expect(isOver()).toBe(false);
        answer();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(answers).toHaveLength(3);
      expect(isOver()).toBe(true);
    });

    it("leaves a page as long to keep a draft as the person gave it, up to a second", async () => {
      for (const [waited, left] of [
        [300, 300],
        [5_000, KEEPING_MS],
      ] as const) {
        const { relay, answers, isOver } = await typed(["a"], waited);
        // On the way to the button.
        void relay("driver", { ...pointer("move"), nodeId: -1, buttons: 0 });
        answers[0]!();
        await vi.advanceTimersByTimeAsync(left - 1);
        expect(isOver()).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(isOver()).toBe(true);
      }
    });

    it("gives up a page that takes none of it", async () => {
      const { isOver } = await typed(["a"]);
      await vi.advanceTimersByTimeAsync(STALL_MS - 1);
      expect(isOver()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(isOver()).toBe(true);
    });

    it("waits so long at most for a page that is ever so far behind, as after a key held down", async () => {
      const { answers, isOver } = await typed(Array.from({ length: 100 }, () => "Backspace"));
      for (let ms = 0; ms < LEAVING_MS; ms += 500) {
        expect(isOver()).toBe(false);
        answers[ms / 500]!();
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(isOver()).toBe(true);
    });

    it("does not wait for a wheel, which changes no field", async () => {
      const h = harness({ cdpAnswer: () => new Promise(() => {}) });
      void h.relay("driver", { ...pointer("wheel"), nodeId: -1, dx: 0, dy: 100 });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.cdp).toHaveLength(1);
      let isOver = false;
      void h.relay.handled("tab-1").then(() => (isOver = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(isOver).toBe(true);
    });

    it("does not wait for what is typed after, for a page that is gone, or where nothing was", async () => {
      expect((await typed([])).isOver()).toBe(true);
      const { relay, answers, isOver } = await typed(["a"]);
      void relay("driver", { t: "key", tab: "tab-1", kind: "up", key: "a", code: "", mods: 0 });
      answers[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(isOver()).toBe(true);
      const left = await typed(["a"]);
      left.relay.resetTab("tab-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(left.isOver()).toBe(true);
    });
  });

  it("gives the page a letter without waiting for the one before, and waits where the focus may go elsewhere", async () => {
    const answers: (() => void)[] = [];
    const h = harness({ cdpAnswer: () => new Promise<void>((resolve) => answers.push(resolve)) });
    const down = (key: string, more: { mods?: number; caret?: CaretPlace } = {}) =>
      void h.relay("driver", {
        ...{ t: "key", tab: "tab-1", kind: "down", key, code: "", mods: 0 },
        ...more,
      });
    const given = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      return h.cdp.map(({ params }) => params?.key);
    };
    for (const key of ["a", "好", "ArrowLeft", "Backspace", "Tab", "b", "c"]) down(key);
    down("z", { mods: Mod.Ctrl });
    const letters = ["a", "好", "ArrowLeft", "Backspace"];
    expect(await given()).toEqual(letters);
    for (const answer of answers.splice(0)) answer();
    expect(await given()).toEqual([...letters, "Tab"]);
    answers.shift()!();
    expect(await given()).toEqual([...letters, "Tab", "b", "c"]);
    answers.shift()!();
    // The page has come to one of the two.
    expect((await given()).at(-1)).toBe("c");
    answers.shift()!();
    expect((await given()).at(-1)).toBe("z");
  });

  it("holds a text back while the page is about to be replaced, and drops it with the page", async () => {
    let ready!: () => void;
    const h = harness({ hooks: { textReady: () => new Promise((resolve) => (ready = resolve)) } });
    const text = (insert: string) => h.relay("driver", { t: "text", tab: "tab-1", insert });
    const stayed = text("a");
    await vi.waitFor(() => expect(ready).toBeDefined());
    expect(h.cdp).toEqual([]);
    ready();
    expect(await stayed).toBe(true);
    const left = text("b");
    await new Promise((resolve) => setTimeout(resolve));
    h.relay.resetTab("tab-1");
    ready();
    expect(await left).toBe(false);
    expect(h.cdp.map(({ params }) => params)).toEqual([{ text: "a" }]);
  });

  it("tells the acknowledgements when a tab's input is discarded", () => {
    const resets: string[] = [];
    const h = harness({ hooks: { onReset: (tab) => resets.push(tab) } });
    h.relay.resetTab("tab-1");
    h.relay.forgetTab("tab-2");
    expect(resets).toEqual(["tab-1", "tab-2"]);
  });
});

describe("InputRelay", () => {
  it("routes authorized pixel input to native menus while keeping DOM input on CDP", async () => {
    const nativePointer = vi.fn(async () => true);
    const h = harness({ nativePointer });
    const wheel = { ...pointer("wheel"), nodeId: -1, vx: 25, vy: 60 };
    expect(await h.relay("spectator", wheel)).toBe(false);
    expect(nativePointer).not.toHaveBeenCalled();
    expect(await h.relay("driver", wheel)).toBe(true);
    expect(nativePointer).toHaveBeenCalledWith(wheel, { x: 25, y: 60 });
    expect(h.cdp).toEqual([]);
    await h.relay("driver", pointer("wheel"));
    expect(nativePointer).toHaveBeenCalledTimes(1);
    expect(h.cdp[0]?.method).toBe("Input.dispatchMouseEvent");
    nativePointer.mockResolvedValue(false);
    await h.relay("driver", wheel);
    expect(h.cdp).toHaveLength(2);
  });
  it("adds up queued wheel events so a busy page does not fall behind", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({
      rect: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const wheel = (dy: number) => ({ ...pointer("wheel"), buttons: 0, dx: 0, dy });
    const first = h.relay("driver", wheel(10));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const queued = Array.from({ length: 50 }, () => h.relay("driver", wheel(2)));
    const down = h.relay("driver", pointer("down"));
    const later = h.relay("driver", wheel(5));
    const answer = (reqId: number) =>
      release({ reqId, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    answer(1);
    for (let call = 2; call <= 4; call++) {
      await vi.waitFor(() => expect(h.rectCalls()).toBe(call));
      answer(call);
    }
    await Promise.all([first, ...queued, down, later]);
    expect(h.cdp.map(({ params }) => [params?.type, params?.deltaY])).toEqual([
      ["mouseWheel", 10],
      ["mouseWheel", 100],
      ["mousePressed", undefined],
      ["mouseWheel", 5],
    ]);
  });

  it("sends wheels without waiting for the page, a few at a time, and a press only after them", async () => {
    const answers: (() => void)[] = [];
    const reported: (number | undefined)[] = [];
    const h = harness({
      cdpAnswer: (params) =>
        params?.type === "mouseWheel"
          ? new Promise<void>((answered) => answers.push(answered))
          : undefined,
      hooks: {
        onDispatched: (_viewer, msg) => reported.push(msg.t === "ptr" ? msg.n : undefined),
      },
    });
    const wheel = (n: number) => ({ ...pointer("wheel"), nodeId: -1, dx: 0, dy: 10, n });
    const sent = () => h.cdp.map(({ params }) => params?.deltaY ?? params?.type);
    const settled = () => new Promise((done) => setTimeout(done, 5));
    const all: Promise<boolean>[] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      all.push(h.relay("driver", wheel(n)));
      await settled();
    }
    expect(sent()).toEqual([10, 10, 10, 10]);
    all.push(h.relay("driver", { ...pointer("move"), buttons: 0 }));
    all.push(h.relay("driver", pointer("down")));
    const later = h.relay("driver", wheel(8));
    // Those the page has no time for are added up, and go as soon as it has taken one.
    answers[0]!();
    await vi.waitFor(() => expect(sent()).toEqual([10, 10, 10, 10, 30]));
    // What lies under a press or the pointer is what the scroll brings there.
    for (const answer of [1, 2, 3]) answers[answer]!();
    await settled();
    expect(sent()).toHaveLength(5);
    expect(reported).toEqual([1, 2, 3, 4]);
    answers[4]!();
    await Promise.all(all);
    await vi.waitFor(() => expect(sent().slice(5)).toEqual(["mouseMoved", "mousePressed", 10]));
    answers[5]!();
    await later;
    expect(reported).toEqual([1, 2, 3, 4, 7, undefined, undefined, 8]);
  });

  it("coalesces queued hover moves while preserving click barriers", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({
      rect: (call) =>
        call === 1
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve({
              reqId: call,
              ok: true,
              data: { x: 10, y: 20, w: 100, h: 80, visible: true },
            }),
    });
    const first = h.relay("driver", { ...pointer("move"), buttons: 0 });
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const queued = Array.from({ length: 50 }, (_, index) =>
      h.relay("driver", { ...pointer("move"), buttons: 0, rx: index / 100 }),
    );
    const down = h.relay("driver", pointer("down"));
    const up = h.relay("driver", pointer("up"));
    const after = Array.from({ length: 20 }, (_, index) =>
      h.relay("driver", { ...pointer("move"), buttons: 0, rx: index / 100 }),
    );
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await Promise.all([first, ...queued, down, up, ...after]);
    expect(h.cdp.map((entry) => entry.params?.type)).toEqual([
      "mouseMoved",
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
      "mouseMoved",
    ]);
  });
  it("sends a press and its release while the page is busy with the hover before them", async () => {
    const answers: (() => void)[] = [];
    const reported: [string, InputOutcome][] = [];
    const h = harness({
      cdpAnswer: (params) =>
        String(params?.type).startsWith("mouse")
          ? new Promise<void>((answered) => answers.push(answered))
          : undefined,
      hooks: {
        onDispatched: (_viewer, msg, outcome) =>
          reported.push([msg.t === "ptr" ? msg.kind : msg.t, outcome]),
      },
    });
    const all = [
      h.relay("driver", { ...pointer("move"), buttons: 0 }),
      h.relay("driver", pointer("down")),
      h.relay("driver", pointer("up")),
      h.relay("driver", { t: "text", tab: "tab-1", insert: "x" }),
    ];
    const sent = () => h.cdp.map((entry) => entry.params?.type ?? entry.method);
    await vi.waitFor(() => expect(sent()).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]));
    // Chromium's answers are reported in the order of the input, and text waits for them all.
    answers[2]!();
    answers[1]!();
    await new Promise((done) => setTimeout(done, 5));
    expect(reported).toEqual([]);
    expect(sent()).toHaveLength(3);
    answers[0]!();
    await Promise.all(all);
    expect(sent().at(-1)).toBe("Input.insertText");
    expect(reported).toEqual([
      ["move", "done"],
      ["down", "done"],
      ["up", "done"],
      ["text", "done"],
    ]);
  });

  it("has the page place a press and the hovers before it in one go", async () => {
    vi.useFakeTimers();
    try {
      // A page that is busy for 150 ms at a time, and answers only in between.
      const h = harness({
        rect: async (call) => {
          await new Promise((free) => setTimeout(free, 150 - (Date.now() % 150)));
          return { reqId: call, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } };
        },
      });
      vi.setSystemTime(0);
      const hover = (nodeId: number) => ({ ...pointer("move"), buttons: 0, nodeId });
      void h.relay("driver", hover(1));
      await vi.advanceTimersByTimeAsync(60);
      void h.relay("driver", hover(2));
      const pressed = h.relay("driver", { ...pointer("down"), nodeId: 3 });
      await vi.advanceTimersByTimeAsync(90);
      await expect(pressed).resolves.toBe(true);
      expect(h.cdp.at(-1)?.params?.type).toBe("mousePressed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for a press's place only after a scroll before it, which moves what is on the page", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({ rect: () => new Promise((resolve) => (release = resolve)) });
    const wheel = h.relay("driver", pointer("wheel"));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const pressed = h.relay("driver", pointer("down"));
    await new Promise((done) => setTimeout(done, 5));
    expect(h.rectCalls()).toBe(1);
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await vi.waitFor(() => expect(h.rectCalls()).toBe(2));
    expect(h.cdp.map((entry) => entry.params?.type)).toEqual(["mouseWheel"]);
    release({ reqId: 2, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await Promise.all([wheel, pressed]);
  });

  it("asks nothing ahead for someone who may not press", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({ rect: () => new Promise((resolve) => (release = resolve)) });
    const hover = h.relay("driver", { ...pointer("move"), buttons: 0 });
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const refused = h.relay("spectator", pointer("down"));
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await expect(refused).resolves.toBe(false);
    await hover;
    expect(h.rectCalls()).toBe(1);
  });

  it("blocks submitting a stale value after a failed one, and recovers once one gets through", async () => {
    let failed = true;
    const h = harness({ value: async () => ({ reqId: 1, ok: !failed }) });
    const value: InputMsg = {
      t: "value",
      tab: "tab-1",
      nodeId: 42,
      value: "42",
      commit: false,
    };
    const enter: InputMsg = {
      t: "key",
      tab: "tab-1",
      kind: "down",
      key: "Enter",
      code: "Enter",
      mods: 0,
    };
    expect(await h.relay("driver", value)).toBe(false);
    expect(await h.relay("driver", enter)).toBe(false);
    expect(await h.relay("driver", { ...enter, kind: "up" })).toBe(false);
    expect(h.cdp).toEqual([]);
    // Clicks still pass, so the person can click back into the field and recover.
    expect(await h.relay("driver", pointer("down"))).toBe(true);
    expect(await h.relay("driver", pointer("up"))).toBe(true);
    expect(h.cdp.map(({ params }) => params?.type)).toEqual(["mousePressed", "mouseReleased"]);
    // Other keys go through: only Enter could submit the stale value.
    const letter: InputMsg = { ...enter, key: "a", code: "KeyA" };
    expect(await h.relay("driver", letter)).toBe(true);
    h.cdp.length = 0;
    failed = false;
    expect(await h.relay("driver", value)).toBe(true);
    expect(await h.relay("driver", enter)).toBe(true);
    expect(h.cdp[0]?.params).toMatchObject({ key: "Enter" });
  });
  it("lets an Enter for another field through after a control's failed value", async () => {
    const h = harness({ value: async () => ({ reqId: 1, ok: false }) });
    // A select the page refused.
    const select: InputMsg = { t: "value", tab: "tab-1", nodeId: 7, value: "b", commit: true };
    const enter = (node: number): InputMsg => ({
      t: "key",
      tab: "tab-1",
      kind: "down",
      key: "Enter",
      code: "Enter",
      mods: 0,
      expect: { node },
    });
    expect(await h.relay("driver", select)).toBe(false);
    // The composer (node 42) was typed into with keys: its Enter is not stale.
    expect(await h.relay("driver", enter(42))).toBe(true);
    expect(h.cdp[0]?.params).toMatchObject({ key: "Enter" });
    h.cdp.length = 0;
    // The failed field itself, or an Enter that does not say, stays blocked.
    expect(await h.relay("driver", enter(7))).toBe(false);
    const { expect: _expect, ...bare } = enter(42) as Extract<InputMsg, { t: "key" }>;
    expect(await h.relay("driver", bare)).toBe(false);
    expect(h.cdp).toEqual([]);
  });
  it("selects all with the page's own modifier, as the editing command too", async () => {
    for (const [platform, mods, sent] of [
      ["mac", 2, 4],
      ["mac", 4, 4],
      ["other", 4, 2],
      ["other", 2, 2],
    ] as const) {
      const h = harness({ remotePlatform: () => platform });
      const key = (kind: "down" | "up"): InputMsg => ({
        t: "key",
        tab: "tab-1",
        kind,
        key: "a",
        code: "KeyA",
        mods,
      });
      expect(await h.relay("driver", key("down"))).toBe(true);
      expect(await h.relay("driver", key("up"))).toBe(true);
      expect(h.cdp.map(({ params }) => params)).toEqual([
        expect.objectContaining({
          type: "rawKeyDown",
          key: "a",
          modifiers: sent,
          commands: ["selectAll"],
        }),
        expect.objectContaining({ type: "keyUp", key: "a", modifiers: sent }),
      ]);
      expect(h.cdp[1]?.params).not.toHaveProperty("commands");
    }
    // Shift or Alt with it is something else: sent as it came.
    const h = harness({ remotePlatform: () => "mac" });
    const shifted: InputMsg = {
      t: "key",
      tab: "tab-1",
      kind: "down",
      key: "A",
      code: "KeyA",
      mods: 2 | 8,
    };
    expect(await h.relay("driver", shifted)).toBe(true);
    expect(h.cdp[0]?.params).toMatchObject({ modifiers: 10 });
    expect(h.cdp[0]?.params).not.toHaveProperty("commands");
  });
  it("undoes and redoes so too, whatever the keyboard's layout calls the key", async () => {
    const h = harness({ remotePlatform: () => "mac" });
    for (const [key, code, mods] of [
      ["z", "KeyZ", 2],
      ["Z", "KeyZ", 2 | 8],
      // A German keyboard's z is where the Y is on an American one.
      ["z", "KeyY", 4],
      ["y", "KeyZ", 2],
    ] as const)
      await h.relay("driver", { t: "key", tab: "tab-1", kind: "down", key, code, mods });
    expect(h.cdp.map(({ params }) => [params?.modifiers, params?.commands])).toEqual([
      [4, ["undo"]],
      [4 | 8, ["redo"]],
      [4, ["undo"]],
      [2, undefined],
    ]);
  });
  it("tells a newly connected viewer which tabs failed, and why, until a sync succeeds", async () => {
    let answer: CmdRes = {
      reqId: 1,
      ok: false,
      err: "Error: checked state requires a checkbox or radio",
    };
    const statuses: unknown[] = [];
    const agentLink: AgentLink = {
      async *msgs(): AsyncIterable<AgentMsg> {},
      async sendCmd(_tab, command) {
        if (command.cmd === "resolve") return { reqId: 1, ok: true, data: { kind: "local" } };
        return answer;
      },
    };
    const relay = createInputRelay({
      agentLink,
      send: async () => ({}),
      sessionFor: () => "session-1",
      isDriver: () => true,
      allowsInput: () => true,
      noteInput: () => {},
      viewportFor: () => ({ w: 640, h: 480 }),
      onValueStatus: (tab, failed, reason) => statuses.push({ tab, failed, reason }),
    });
    const value: InputMsg = { t: "value", tab: "tab-1", nodeId: 42, value: "x", commit: false };
    expect(relay.valueStatusMessages()).toEqual([]);
    await relay("driver", value);
    expect(relay.valueStatusMessages()).toEqual([
      { t: "input-status", tab: "tab-1", failed: true, reason: "远端页面未接受这次输入" },
    ]);
    expect(statuses).toEqual([{ tab: "tab-1", failed: true, reason: "远端页面未接受这次输入" }]);
    answer = { reqId: 2, ok: false, err: "node not found" };
    await relay("driver", value);
    expect(relay.valueStatusMessages()[0]?.reason).toBe("远端控件已被页面替换");
    answer = { reqId: 3, ok: true };
    await relay("driver", value);
    expect(relay.valueStatusMessages()).toEqual([]);
    expect(statuses.at(-1)).toEqual({ tab: "tab-1", failed: false, reason: undefined });
  });
  it("drops what names a node of a page the tab has left, and not what was typed", async () => {
    const h = harness();
    const old = { epoch: 4 };
    expect(await h.relay("driver", { ...pointer("down"), ...old })).toBe(false);
    // The viewer has the new page by its release: that has no press here to end.
    expect(await h.relay("driver", { ...pointer("up"), epoch: 5 })).toBe(false);
    const value: InputMsg = { t: "value", tab: "tab-1", nodeId: 42, value: "x", ...old };
    expect(await h.relay("driver", value)).toBe(false);
    expect(await h.relay("driver", { ...value, t: "scroll", x: 0, y: 9 } as InputMsg)).toBe(false);
    expect(h.cdp).toEqual([]);
    expect(h.commands).toEqual([]);

    expect(await h.relay("driver", { t: "text", tab: "tab-1", insert: "x" })).toBe(true);
    expect(await h.relay("driver", { ...pointer("down"), epoch: 6 })).toBe(true);
    expect(await h.relay("driver", pointer("up"))).toBe(true);
    expect(h.cdp).toHaveLength(3);
  });
  it("has the page keep its caret at the end of text with line breaks inserted at once", async () => {
    const h = harness();
    const pasted: InputMsg = { t: "text", tab: "tab-1", insert: "line one\nline two\nline three" };
    expect(await h.relay("driver", pasted)).toBe(true);
    expect(h.commands).toEqual([
      { cmd: "caret-tail", phase: "mark" },
      { cmd: "caret-tail", phase: "restore" },
    ]);
    expect(h.cdp).toEqual([
      { sessionId: "session-1", method: "Input.insertText", params: { text: pasted.insert } },
    ]);
    // One line, as typed or committed by an IME: nothing to put back.
    expect(await h.relay("driver", { t: "text", tab: "tab-1", insert: "word" })).toBe(true);
    expect(h.commands).toHaveLength(2);
    expect(h.cdp).toHaveLength(2);
  });
  it("still inserts the text when the page's agent does not know caret-tail", async () => {
    const h = harness({
      caretTail: async () => ({ reqId: 1, ok: false, err: "unknown command: caret-tail" }),
    });
    expect(await h.relay("driver", { t: "text", tab: "tab-1", insert: "a\r\nb" })).toBe(true);
    expect(h.cdp.map((entry) => entry.method)).toEqual(["Input.insertText"]);
    expect(h.commands.map((command) => command.cmd)).toEqual(["caret-tail", "caret-tail"]);
  });
  it("words failure reasons without page content", () => {
    expect(valueFailureReason(new Error("value command timed out"))).toBe("远端页面响应超时");
    expect(valueFailureReason("secret page text")).toBe("远端页面未接受这次输入");
  });
  it.each([
    ["move", 700, -5, 640 - Number.EPSILON, 0, "mouseMoved"],
    ["down", -10, 500, 0, 480 - Number.EPSILON, "mousePressed"],
    ["up", Number.NaN, Number.POSITIVE_INFINITY, 0, 0, "mouseReleased"],
    ["wheel", 21.5, 42.25, 21.5, 42.25, "mouseWheel"],
  ] as const)(
    "dispatches node-less %s with sanitized viewport coordinates without waiting for the agent",
    async (kind, vx, vy, x, y, type) => {
      const h = harness({ resolve: () => new Promise<CmdRes>(() => undefined) });

      await expect(h.relay("driver", { ...pointer(kind), nodeId: -1, vx, vy })).resolves.toBe(true);

      expect(h.commands).toEqual([]);
      expect(h.cdp).toEqual([
        {
          sessionId: "session-1",
          method: "Input.dispatchMouseEvent",
          params: expect.objectContaining({ type, x, y }),
        },
      ]);
      expect(h.relay.rectFallbacksFor("tab-1")).toBe(0);
    },
  );

  it("presses in a picture only once the page is at its zoom, and what is typed waits behind it", async () => {
    let atZoom!: () => void;
    const h = harness({ hooks: { zoomed: () => new Promise((resolve) => (atZoom = resolve)) } });
    const press = h.relay("driver", { ...pointer("down"), nodeId: -1, vx: 200, vy: 300 });
    const typed = h.relay("driver", { t: "text", tab: "tab-1", insert: "a" });
    await new Promise((resolve) => setTimeout(resolve));
    expect(h.cdp).toEqual([]);
    atZoom();
    expect(await Promise.all([press, typed])).toEqual([true, true]);
    expect(h.cdp.map(({ params }) => params?.x ?? params?.text)).toEqual([200, "a"]);
  });

  it("resolves recorder nodes normally after node-less pointer input", async () => {
    const h = harness();
    await expect(h.relay("driver", { ...pointer("move"), nodeId: -1 })).resolves.toBe(true);
    await expect(h.relay("driver", pointer("down"))).resolves.toBe(true);

    // A node of the top document needs one trip to the page.
    expect(h.commands).toEqual([PRESSED]);
    expect(h.cdp[1]?.params).toMatchObject({ type: "mousePressed", x: 60, y: 40 });
  });

  it("keeps driver, viewport, and document generation gates for node-less pointers", async () => {
    const follower = harness();
    const stale = harness({ allowed: false });
    const recovered = harness();
    const msg = { ...pointer("down"), nodeId: -1 };
    const queued = recovered.relay("driver", msg);
    recovered.relay.resetTab("tab-1");

    await expect(follower.relay("viewer", msg)).resolves.toBe(false);
    await expect(stale.relay("driver", msg)).resolves.toBe(false);
    await expect(queued).resolves.toBe(false);
    for (const h of [follower, stale, recovered]) {
      expect(h.commands).toEqual([]);
      expect(h.cdp).toEqual([]);
    }
  });

  it("does what the driver sent also when its connection is gone by then, and lets go after it", async () => {
    let answered!: (response: CmdRes) => void;
    const options = {
      driver: "driver",
      rect: () => new Promise<CmdRes>((resolve) => (answered = resolve)),
    };
    const h = harness(options);
    const sent = [
      h.relay("driver", pointer("down")),
      h.relay("driver", { t: "text", tab: "tab-1", insert: "a" }),
    ];
    options.driver = "nobody";
    h.relay.viewerLeft("tab-1");
    await expect(
      Promise.race([h.relay("driver", { t: "text", tab: "tab-1", insert: "late" }), "waits"]),
    ).resolves.toBe("waits");
    answered({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    expect(await Promise.all(sent)).toEqual([true, true]);
    await vi.waitFor(() => expect(h.cdp).toHaveLength(3));
    expect(h.cdp.map(({ params }) => params?.type ?? params?.text)).toEqual([
      "mousePressed",
      "a",
      "mouseReleased",
    ]);
  });

  it("takes the page's caret back to where an input belongs, when the page moved it", async () => {
    const field = { node: 9, len: 4, hash: "4text", sel: [4, 4] as [number, number] };
    const h = harness({ hooks: { focusedField: async () => field } });
    const caret = { hash: "4text", at: 1, from: "start", presses: 1 } as const;
    const text: InputMsg = { t: "text", tab: "tab-1", insert: "x", caret };
    const pressed = () => {
      const keys = h.cdp
        .filter(({ params }) => params?.type !== "keyUp")
        .map(({ params }) => params?.key ?? params?.text);
      h.cdp.length = 0;
      return keys;
    };
    await h.relay("driver", text);
    expect(pressed()).toEqual(["a", "ArrowLeft", "ArrowRight", "x"]);
    await h.relay("driver", { ...text, caret: { ...caret, at: 3, from: "end" } });
    expect(pressed()).toEqual(["a", "ArrowRight", "ArrowLeft", "x"]);

    // It is there; or it is another text, in which the offset says nothing.
    field.sel = [1, 1];
    await h.relay("driver", text);
    expect(pressed()).toEqual(["x"]);
    field.sel = [4, 4];
    await h.relay("driver", { ...text, caret: { ...caret, hash: "other" } });
    expect(pressed()).toEqual(["x"]);
    // Behind a line break at the end, which the page does not count.
    await h.relay("driver", { ...text, caret: { ...caret, at: 5, from: "end", presses: 0 } });
    expect(pressed()).toEqual(["x"]);
  });

  it("presses no arrow into the page the tab goes to while its caret is taken back", async () => {
    const field = { node: 9, len: 400, hash: "long", sel: [0, 0] as [number, number] };
    const outcomes: InputOutcome[] = [];
    const h: ReturnType<typeof harness> = harness({
      hooks: {
        focusedField: async () => field,
        onDispatched: (_viewer, _msg, outcome) => outcomes.push(outcome),
      },
      // Its new page commits at the tenth.
      cdpAnswer: () => (h.cdp.length === 10 ? void h.relay.resetTab("tab-1") : undefined),
    });
    const caret = { hash: "long", at: 200, from: "start", presses: 200 } as const;
    await h.relay("driver", { t: "text", tab: "tab-1", insert: "x", caret });
    expect(h.cdp.length).toBeLessThanOrEqual(11);
    expect(h.cdp.some(({ method }) => method === "Input.insertText")).toBe(false);
    expect(outcomes).toEqual(["refused"]);
  });

  it("drops resolving and queued inputs from a crashed document after recovery", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      rect: async () => {
        await ready;
        return { reqId: 1, ok: true, data: { x: 0, y: 0, w: 20, h: 20, visible: true } };
      },
    });
    const down = h.relay("driver", pointer("down"));
    const up = h.relay("driver", pointer("up"));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    h.relay.resetTab("tab-1");
    release();
    expect(await Promise.all([down, up])).toEqual([false, false]);
    expect(h.cdp).toEqual([]);
    expect(await h.relay("driver", pointer("move"))).toBe(true);
    expect(h.cdp).toHaveLength(1);
  });
  it("forgets everything kept for a closed tab", async () => {
    const h = harness();
    for (let index = 0; index < 50; index++) {
      const tab = `closed-${index}`;
      expect(await h.relay("driver", { ...pointer("move"), tab, buttons: 0 })).toBe(true);
    }
    expect(h.relay.trackedTabs()).toBe(50);
    for (let index = 0; index < 50; index++) h.relay.forgetTab(`closed-${index}`);
    expect(h.relay.trackedTabs()).toBe(0);
    // A tab that is still open keeps working.
    expect(await h.relay("driver", pointer("move"))).toBe(true);
  });

  it("releases a button Chromium holds when the tab is reset before the release arrives", async () => {
    const h = harness();
    await expect(h.relay("driver", pointer("down"))).resolves.toBe(true);
    expect(h.cdp.at(-1)?.params).toMatchObject({ type: "mousePressed", button: "left" });
    h.relay.resetTab("tab-1");
    expect(h.cdp.at(-1)?.params).toMatchObject({
      type: "mouseReleased",
      button: "left",
      x: 60,
      y: 40,
      buttons: 0,
    });
    const sent = h.cdp.length;
    // Nothing is held any more: another reset releases nothing.
    h.relay.resetTab("tab-1");
    expect(h.cdp).toHaveLength(sent);
  });

  it("releases the button itself when the viewer's input was locked while the press was on its way", async () => {
    let answered!: (response: CmdRes) => void;
    const lock = { value: false };
    const h = harness({
      rect: () => new Promise((resolve) => (answered = resolve)),
      pressed: () => void (lock.value = true),
      allows: () => !lock.value,
    });
    const press = h.relay("driver", pointer("down"));
    await vi.waitFor(() => expect(answered).toBeDefined());
    answered({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await press;
    // The viewer's own release is refused now, so nothing else would let go.
    await expect(h.relay("driver", pointer("up"))).resolves.toBe(false);
    expect(h.cdp.map(({ params }) => params?.type)).toEqual(["mousePressed", "mouseReleased"]);
  });

  it("releases nothing on reset once the press has been released", async () => {
    const h = harness();
    await h.relay("driver", pointer("down"));
    await h.relay("driver", pointer("up"));
    const sent = h.cdp.length;
    h.relay.resetTab("tab-1");
    expect(h.cdp).toHaveLength(sent);
  });

  it("lifts a finger Chromium holds when the tab is reset before it is lifted", async () => {
    const h = harness();
    await h.relay("driver", { ...pointer("down"), pointerType: "touch" });
    h.relay.resetTab("tab-1");
    // Canceled, not ended: the page must not take it for a tap. Until then Chromium tells the page
    // of no other touch, so the next one would be lost.
    expect(h.cdp.at(-1)).toMatchObject({
      method: "Input.dispatchTouchEvent",
      params: { type: "touchCancel", touchPoints: [] },
    });
    const sent = h.cdp.length;
    h.relay.resetTab("tab-1");
    expect(h.cdp).toHaveLength(sent);
  });

  it("releases a click where its press landed and preserves their wire order", async () => {
    let releaseFirstRect!: () => void;
    const firstRectReady = new Promise<void>((resolve) => (releaseFirstRect = resolve));
    const h = harness({
      rect: async (call) => {
        if (call === 1) await firstRectReady;
        return {
          reqId: call,
          ok: true,
          data:
            call === 1
              ? { x: 10, y: 20, w: 100, h: 80, visible: true }
              : { x: 210, y: 120, w: 100, h: 80, visible: true },
        };
      },
    });

    const down = h.relay("driver", pointer("down"));
    const up = h.relay("driver", pointer("up"));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    releaseFirstRect();
    await expect(Promise.all([down, up])).resolves.toEqual([true, true]);

    expect(h.commands).toEqual([PRESSED]);
    expect(h.cdp.map(({ params }) => params)).toEqual([
      expect.objectContaining({
        type: "mousePressed",
        x: 60,
        y: 40,
        button: "left",
        modifiers: Mod.Shift,
        clickCount: 2,
      }),
      expect.objectContaining({
        type: "mouseReleased",
        x: 60,
        y: 40,
        button: "left",
        modifiers: Mod.Shift,
        clickCount: 2,
      }),
    ]);
  });

  it("drags from where the press landed by how far the pointer moved, as a slider's thumb follows", async () => {
    // The thumb moves with the pointer in the page before the mirror shows it there.
    const h = harness({
      rect: async (call) => ({
        reqId: call,
        ok: true,
        data: { x: 10 + 100 * (call - 1), y: 20, w: 100, h: 80, visible: true },
      }),
    });
    await h.relay("driver", pointer("down"));
    await h.relay("driver", { ...pointer("move"), vx: 730, vy: 505 });
    await h.relay("driver", { ...pointer("move"), vx: 790, vy: 503 });
    await h.relay("driver", { ...pointer("up"), vx: 800, vy: 500 });
    await h.relay("driver", { ...pointer("move"), buttons: 0 });

    expect(h.rectCalls()).toBe(2);
    expect(h.cdp.map(({ params }) => [params?.type, params?.x, params?.y])).toEqual([
      ["mousePressed", 60, 40],
      ["mouseMoved", 90, 45],
      ["mouseMoved", 150, 43],
      ["mouseReleased", 160, 40],
      // Hover asks the page again.
      ["mouseMoved", 160, 40],
    ]);
  });

  it("keeps touch drags ordered and ends at the final finger position", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({
      rect: () => new Promise((resolve) => (release = resolve)),
    });
    const down = h.relay("driver", { ...pointer("down"), pointerType: "touch" });
    const move = h.relay("driver", {
      ...pointer("move"),
      pointerType: "touch",
      vx: 730,
      vy: 505,
    });
    const up = h.relay("driver", {
      ...pointer("up"),
      pointerType: "touch",
      vx: 800,
      vy: 500,
    });
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await expect(Promise.all([down, move, up])).resolves.toEqual([true, true, true]);

    expect(h.rectCalls()).toBe(1);
    expect(h.cdp.map(({ method, params }) => [method, params])).toEqual(
      [
        { type: "touchStart", touchPoints: [{ x: 60, y: 40, id: 0 }] },
        { type: "touchMove", touchPoints: [{ x: 90, y: 45, id: 0 }] },
        { type: "touchMove", touchPoints: [{ x: 160, y: 40, id: 0 }] },
        { type: "touchEnd", touchPoints: [] },
      ].map((params) => ["Input.dispatchTouchEvent", { ...params, modifiers: Mod.Shift }]),
    );
  });

  it("ignores touch hover, forwards pixel taps, and keeps wheel and mouse input unchanged", async () => {
    const h = harness();
    await h.relay("driver", { ...pointer("move"), pointerType: "touch", buttons: 0 });
    expect(h.commands).toEqual([]);
    expect(h.cdp).toEqual([]);

    for (const kind of ["down", "up"] as const)
      await h.relay("driver", {
        ...pointer(kind),
        pointerType: "touch",
        nodeId: -1,
        vx: 25,
        vy: 35,
      });
    await h.relay("driver", { ...pointer("wheel"), pointerType: "touch" });
    await h.relay("driver", pointer("down"));
    expect(h.cdp.map(({ method, params }) => [method, params?.type])).toEqual([
      ["Input.dispatchTouchEvent", "touchStart"],
      ["Input.dispatchTouchEvent", "touchEnd"],
      ["Input.dispatchMouseEvent", "mouseWheel"],
      ["Input.dispatchMouseEvent", "mousePressed"],
    ]);
    expect(h.cdp[0]?.params).toMatchObject({ touchPoints: [{ x: 25, y: 35, id: 0 }] });
    expect(h.cdp[2]?.params).toMatchObject({ deltaX: 4, deltaY: 9 });
  });

  it("does not resolve through frames a node the top document says is gone", async () => {
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: false, err: "node not found" }),
    });
    await h.relay("driver", pointer("down"));
    expect(h.commands).toEqual([PRESSED]);
  });

  it("keeps only the latest of the scrolls of one scroller waiting behind a busy page", async () => {
    let release!: (value: CmdRes) => void;
    const h = harness({
      rect: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const down = h.relay("driver", pointer("down"));
    await vi.waitFor(() => expect(h.rectCalls()).toBe(1));
    const scroll = (nodeId: number, y: number) =>
      h.relay("driver", { t: "scroll", tab: "tab-1", nodeId, x: 0, y });
    const scrolls = [scroll(7, 100), scroll(7, 200), scroll(7, 300), scroll(8, 50), scroll(8, 60)];
    release({ reqId: 1, ok: true, data: { x: 10, y: 20, w: 100, h: 80, visible: true } });
    await Promise.all([down, ...scrolls]);
    expect(h.commands.filter((command) => command.cmd === "scroll")).toEqual([
      { cmd: "scroll", nodeId: 7, x: 0, y: 300 },
      { cmd: "scroll", nodeId: 8, x: 0, y: 60 },
    ]);
  });

  it("drops a press whose node is gone, and its drag and release, instead of guessing", async () => {
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: false, err: "node not found" }),
    });
    // The replay's viewport point is where another control may be in the page.
    await expect(h.relay("driver", pointer("down"))).resolves.toBe(false);
    await expect(h.relay("driver", { ...pointer("move"), buttons: 1 })).resolves.toBe(false);
    await expect(h.relay("driver", pointer("up"))).resolves.toBe(false);
    expect(h.cdp).toEqual([]);
    expect(h.relay.rectFallbacksFor("tab-1")).toBe(1);
    // The next press is placed afresh.
    const placed = harness();
    await expect(placed.relay("driver", pointer("down"))).resolves.toBe(true);
  });

  it("drops a hover and a release whose node is gone; only a wheel uses the viewer's point", async () => {
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: false, err: "node not found" }),
    });
    await expect(h.relay("driver", { ...pointer("move"), buttons: 0 })).resolves.toBe(false);
    await expect(h.relay("driver", pointer("up"))).resolves.toBe(false);
    expect(h.cdp).toEqual([]);
    await expect(h.relay("driver", pointer("wheel"))).resolves.toBe(true);
    expect(h.cdp).toEqual([
      expect.objectContaining({
        method: "Input.dispatchMouseEvent",
        params: expect.objectContaining({ type: "mouseWheel", x: 640 - Number.EPSILON }),
      }),
    ]);
    expect(h.relay.rectFallbacksFor("tab-1")).toBe(3);
  });

  it("presses the node's small ancestor when the page has rendered the node anew", async () => {
    const h = harness({
      rect: async (call) =>
        call === 1
          ? { reqId: call, ok: false, err: "node not found" }
          : { reqId: call, ok: true, data: { x: 100, y: 300, w: 200, h: 32, visible: true } },
    });
    const down = { ...pointer("down"), anchors: [{ nodeId: 7, rx: 0.75, ry: 0.5 }] };
    await expect(h.relay("driver", down)).resolves.toBe(true);
    expect(h.commands).toEqual([PRESSED, { cmd: "rect", nodeId: 7 }]);
    expect(h.cdp[0]?.params).toMatchObject({ type: "mousePressed", x: 250, y: 316 });
    // The release lands where the press did.
    await h.relay("driver", pointer("up"));
    expect(h.cdp[1]?.params).toMatchObject({ type: "mouseReleased", x: 250, y: 316 });
  });

  it("presses where the page says that the node can be pressed", async () => {
    const h = harness({
      rect: async (call) => ({
        reqId: call,
        ok: true,
        data: { x: 0, y: -1000, w: 400, h: 1500, visible: true, press: { rx: 0.5, ry: 0.9 } },
      }),
    });
    await expect(h.relay("driver", { ...pointer("down"), clear: true })).resolves.toBe(true);
    expect(h.commands).toEqual([
      { cmd: "rect", nodeId: 42, press: { rx: 0.5, ry: 0.25, clear: true } },
    ]);
    expect(h.cdp[0]?.params).toMatchObject({ type: "mousePressed", x: 200, y: 350 });
  });

  it("presses a named stand-in for a node with something else over it, or nothing", async () => {
    const covered = { x: 0, y: 0, w: 400, h: 100, visible: true, press: null };
    const down = { ...pointer("down"), anchors: [{ nodeId: 7, rx: 0.75, ry: 0.5 }], name: "Edit" };
    const free = { ...covered, press: { rx: 0.75, ry: 0.5 } };
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: true, data: call === 1 ? covered : free }),
    });
    await expect(h.relay("driver", down)).resolves.toBe(true);
    expect(h.commands[1]).toEqual({
      cmd: "rect",
      nodeId: 7,
      press: { rx: 0.75, ry: 0.5, name: "Edit" },
    });
    expect(h.cdp[0]?.params).toMatchObject({ type: "mousePressed", x: 300, y: 50 });
    const none = harness({ rect: async (call) => ({ reqId: call, ok: true, data: covered }) });
    await expect(none.relay("driver", down)).resolves.toBe(false);
    await expect(none.relay("driver", pointer("up"))).resolves.toBe(false);
    expect(none.cdp).toEqual([]);
  });

  it("tries at most three anchors, skips garbled ones, and drops the press when none is there", async () => {
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: false, err: "node not found" }),
    });
    const anchors = [
      { nodeId: -3, rx: 0, ry: 0 },
      null,
      { nodeId: 1.5, rx: 0, ry: 0 },
      { nodeId: 5, rx: 0, ry: 0 },
      { nodeId: 6, rx: 0, ry: 0 },
    ] as unknown as Extract<Up, { t: "ptr" }>["anchors"];
    await expect(h.relay("driver", { ...pointer("down"), anchors })).resolves.toBe(false);
    expect(h.commands).toEqual([PRESSED]);
    const many = [8, 9, 10, 11].map((nodeId) => ({ nodeId, rx: 0, ry: 0 }));
    await expect(h.relay("driver", { ...pointer("down"), anchors: many })).resolves.toBe(false);
    expect(h.commands.slice(1)).toEqual([
      PRESSED,
      { cmd: "rect", nodeId: 8 },
      { cmd: "rect", nodeId: 9 },
      { cmd: "rect", nodeId: 10 },
    ]);
    expect(h.cdp).toEqual([]);
  });

  const shown = (reqId: number): CmdRes => ({
    reqId,
    ok: true,
    data: { x: 10, y: 20, w: 100, h: 80, visible: true },
  });
  const answersAfter = (ms: number) => (call: number) =>
    new Promise<CmdRes>((resolve) => setTimeout(() => resolve(shown(call)), ms));

  it.each(["down", "move"] as const)("waits for a busy page before a %s", async (kind) => {
    vi.useFakeTimers();
    try {
      const h = harness({ rect: answersAfter(700) });
      const dispatched = h.relay("driver", { ...pointer(kind), buttons: kind === "down" ? 1 : 0 });
      await vi.advanceTimersByTimeAsync(699);
      expect(h.cdp).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(dispatched).resolves.toBe(true);
      expect(h.cdp[0]?.params).toMatchObject({ x: 60, y: 40 });
      expect(h.rectCalls()).toBe(1);
      expect(h.relay.rectFallbacksFor("tab-1")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds nothing up for a hover: it gives way to what comes after it", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ rect: answersAfter(900) });
      const hover = h.relay("driver", { ...pointer("move"), buttons: 0 });
      await vi.advanceTimersByTimeAsync(250);
      const text = h.relay("driver", { t: "text", tab: "tab-1", insert: "x" });
      await vi.advanceTimersByTimeAsync(100);
      await expect(hover).resolves.toBe(false);
      await expect(text).resolves.toBe(true);
      expect(h.cdp.map(({ method }) => method)).toEqual(["Input.insertText"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a press when the page never answers, never using the viewer's point", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ rect: () => new Promise<CmdRes>(() => undefined) });
      const dispatched = h.relay("driver", pointer("down"));
      await vi.advanceTimersByTimeAsync(3_010);
      await expect(dispatched).resolves.toBe(false);
      expect(h.cdp).toEqual([]);
      expect(h.relay.rectFallbacksFor("tab-1")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["empty (display: none)", { x: 0, y: 0, w: 0, h: 0, visible: false }],
    ["scrolled out of the viewport", { x: 10, y: 600, w: 100, h: 40, visible: false }],
  ])("drops a press on a node that is %s in the page", async (_what, data) => {
    const h = harness({ rect: async (call) => ({ reqId: call, ok: true, data }) });
    await expect(h.relay("driver", pointer("down"))).resolves.toBe(false);
    expect(h.cdp).toEqual([]);
  });

  it("presses the part of a node that is in the viewport", async () => {
    // Half of the node is below the viewport: the press stays on the half that is shown, not on
    // whatever is at the viewport's edge.
    const h = harness({
      rect: async (call) => ({
        reqId: call,
        ok: true,
        data: { x: 100, y: 440, w: 100, h: 80, visible: true },
      }),
    });
    await expect(h.relay("driver", { ...pointer("down"), ry: 0.9 })).resolves.toBe(true);
    const params = h.cdp[0]?.params as { x: number; y: number };
    expect(params.x).toBe(150);
    expect(params.y).toBeGreaterThan(440);
    expect(params.y).toBeLessThan(480);
  });

  it("drops a finger's press whose node is gone, and lifts nothing", async () => {
    const h = harness({
      rect: async (call) => ({ reqId: call, ok: false, err: "node not found" }),
    });
    const touch = (kind: "move" | "down" | "up") => ({
      ...pointer(kind),
      pointerType: "touch" as const,
    });
    await h.relay("driver", { ...touch("move"), buttons: 0 });
    await expect(h.relay("driver", touch("down"))).resolves.toBe(false);
    await expect(h.relay("driver", touch("up"))).resolves.toBe(false);
    expect(h.cdp).toEqual([]);
  });

  it.each([
    [1, "left"],
    [2, "right"],
    [4, "middle"],
  ] as const)(
    "keeps held buttons %i on a drag, which would otherwise end it",
    async (buttons, button) => {
      const h = harness();
      await h.relay("driver", { ...pointer("move"), buttons });
      expect(h.cdp[0]?.params).toMatchObject({ type: "mouseMoved", button, buttons });
    },
  );

  it("forwards hover and the single wheel path through trusted CDP input", async () => {
    const h = harness();
    await h.relay("driver", { ...pointer("move"), buttons: 0 });
    await h.relay("driver", pointer("wheel"));
    expect(h.cdp.map(({ params }) => params)).toEqual([
      expect.objectContaining({ type: "mouseMoved", button: "none", x: 60, y: 40 }),
      expect.objectContaining({
        type: "mouseWheel",
        button: "none",
        x: 60,
        y: 40,
        deltaX: 4,
        deltaY: 9,
      }),
    ]);
  });

  it("maps raw key pairs and reserves insertText for paste and IME commit text", async () => {
    const h = harness();
    const messages: InputMsg[] = [
      { t: "key", tab: "tab-1", kind: "down", key: "!", code: "Digit1", mods: Mod.Shift },
      { t: "key", tab: "tab-1", kind: "up", key: "!", code: "Digit1", mods: Mod.Shift },
      { t: "text", tab: "tab-1", insert: "pasted line one\npasted line two" },
      { t: "value", tab: "tab-1", nodeId: 8, value: "selected", commit: false },
      { t: "value", tab: "tab-1", nodeId: 9, value: "on", checked: true },
      {
        t: "value",
        tab: "tab-1",
        nodeId: 10,
        value: "beta",
        values: ["beta", "gamma"],
      },
      { t: "scroll", tab: "tab-1", nodeId: 7, x: 11, y: 22 },
      { t: "scroll", tab: "tab-1", nodeId: 0, x: 0, y: 300 },
    ];
    for (const msg of messages) await h.relay("driver", msg);

    expect(h.cdp).toEqual([
      {
        sessionId: "session-1",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          modifiers: Mod.Shift,
          key: "!",
          code: "Digit1",
          text: "!",
          unmodifiedText: "!",
          windowsVirtualKeyCode: 49,
          location: 0,
          isKeypad: false,
        },
      },
      {
        sessionId: "session-1",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyUp",
          modifiers: Mod.Shift,
          key: "!",
          code: "Digit1",
          windowsVirtualKeyCode: 49,
          location: 0,
          isKeypad: false,
        },
      },
      {
        sessionId: "session-1",
        method: "Input.insertText",
        params: { text: "pasted line one\npasted line two" },
      },
    ]);
    expect(h.commands.slice(-10)).toEqual([
      { cmd: "resolve", nodeId: 8 },
      { cmd: "value", nodeId: 8, value: "selected", commit: false },
      { cmd: "resolve", nodeId: 9 },
      { cmd: "value", nodeId: 9, value: "on", checked: true },
      { cmd: "resolve", nodeId: 10 },
      { cmd: "value", nodeId: 10, value: "beta", values: ["beta", "gamma"] },
      // With hardening each scroll first asks the page whether it is a scroll up.
      { cmd: "wheelpoint", nodeId: 7, y: 22 },
      { cmd: "scroll", nodeId: 7, x: 11, y: 22 },
      { cmd: "wheelpoint", nodeId: 0, y: 300 },
      { cmd: "scroll", nodeId: 0, x: 0, y: 300 },
    ]);
  });

  it("types a key's own text as is, never through the US layout", async () => {
    const h = harness();
    const messages: InputMsg[] = [
      // A French layout's 2 key, an AltGr character and a phone's accented letter.
      { t: "key", tab: "tab-1", kind: "down", key: "é", code: "Digit2", mods: 0, text: "é" },
      {
        t: "key",
        tab: "tab-1",
        kind: "down",
        key: "@",
        code: "KeyQ",
        mods: Mod.Ctrl | Mod.Alt,
        text: "@",
      },
      { t: "key", tab: "tab-1", kind: "down", key: "Unidentified", code: "", mods: 0, text: "ü" },
      // Too long, or a control character: the key's own description stays.
      { t: "key", tab: "tab-1", kind: "down", key: "a", code: "KeyA", mods: 0, text: "123456789" },
      { t: "key", tab: "tab-1", kind: "down", key: "Enter", code: "Enter", mods: 0, text: "\r" },
    ];
    for (const msg of messages) await h.relay("driver", msg);
    expect(h.cdp.map(({ params }) => params)).toEqual([
      expect.objectContaining({ type: "keyDown", key: "é", text: "é", unmodifiedText: "é" }),
      expect.objectContaining({ type: "keyDown", key: "@", text: "@", unmodifiedText: "@" }),
      expect.objectContaining({ type: "keyDown", key: "ü", text: "ü", unmodifiedText: "ü" }),
      expect.objectContaining({ type: "keyDown", key: "a", text: "a" }),
      expect.objectContaining({ type: "keyDown", key: "Enter", text: "\r" }),
    ]);
  });

  it("places a pointer inside a frame's border, and scrolls the frame a node is in by frame id", async () => {
    const commands: { targetId: string; command: AgentCmdInput; frameId: string | undefined }[] =
      [];
    const cdp: { method: string; params?: Record<string, unknown> }[] = [];
    const agentLink: AgentLink = {
      async *msgs(): AsyncIterable<AgentMsg> {},
      async sendCmd(targetId, command, frameId) {
        commands.push({ targetId, command, frameId });
        if (command.cmd === "resolve") {
          return frameId === undefined
            ? { reqId: 1, ok: true, data: { kind: "remote", iframeNodeId: 5, remoteId: 8 } }
            : { reqId: 1, ok: true, data: { kind: "local" } };
        }
        // The top document has the iframe element, 5; the rest are inside the frame.
        if (frameId === undefined && "nodeId" in command && command.nodeId !== 5) {
          return { reqId: 1, ok: false, err: NODE_IN_FRAME_ERROR };
        }
        if (command.cmd === "rect") {
          return {
            reqId: 1,
            ok: true,
            data:
              frameId === undefined
                ? { x: 100, y: 50, w: 300, h: 300, visible: true, borderLeft: 2, borderTop: 3 }
                : { x: 10, y: 20, w: 40, h: 40, visible: true },
          };
        }
        return { reqId: 1, ok: true };
      },
    };
    const send: CdpSend = async (_sessionId, method, params) => {
      cdp.push({ method, ...(params === undefined ? {} : { params }) });
      if (method === "DOM.describeNode") return { node: { frameId: "same-process-frame" } };
      return {};
    };
    const relay = createInputRelay({
      agentLink,
      send,
      callBridge: async () => ({ result: { objectId: "iframe-object" } }),
      callFrame: async () => ({ result: { objectId: "iframe-object" } }),
      // The frame has no target of its own.
      sessionFor: (targetId) => (targetId === "tab-1" ? "top-session" : undefined),
      isDriver: () => true,
      allowsInput: () => true,
      noteInput: () => {},
      viewportFor: () => ({ w: 640, h: 480 }),
    });

    await relay("driver", { ...pointer("down"), rx: 0, ry: 0 });
    await relay("driver", { t: "scroll", tab: "tab-1", nodeId: 44, x: 0, y: 90 });

    expect(cdp.find(({ method }) => method === "Input.dispatchMouseEvent")).toMatchObject({
      params: { x: 112, y: 73, type: "mousePressed" },
    });
    expect(relay.rectFallbacksFor("tab-1")).toBe(0);
    expect(commands).toContainEqual({
      targetId: "tab-1",
      command: { cmd: "scroll", nodeId: 8, x: 0, y: 90 },
      frameId: "same-process-frame",
    });
  });

  describe("a finger in a frame", () => {
    /** Its element 5 is at 100, 50 in the page, and the node pressed at 10, 20 in it, 40 by 40. */
    const framed = (hasOwnProcess: boolean) => {
      const cdp: { method: string; params?: Record<string, unknown> }[] = [];
      const inner = { x: 10, y: 20, w: 40, h: 40, visible: true };
      const outer = { x: 100, y: 50, w: 300, h: 300, visible: true };
      const relay = createInputRelay({
        agentLink: {
          async *msgs(): AsyncIterable<AgentMsg> {},
          async sendCmd(targetId, command, frameId) {
            const isTop = targetId === "tab-1" && frameId === undefined;
            if (command.cmd === "resolve")
              return {
                ...{ reqId: 1, ok: true },
                data: isTop ? { kind: "remote", iframeNodeId: 5, remoteId: 8 } : { kind: "local" },
              };
            const isFrame = "nodeId" in command && command.nodeId === 5;
            if (isTop && !isFrame) return { reqId: 1, ok: false, err: NODE_IN_FRAME_ERROR };
            return { reqId: 1, ok: true, data: isTop ? outer : inner };
          },
        },
        async send(_sessionId, method, params) {
          if (method.startsWith("Input.")) cdp.push({ method, ...(params && { params }) });
          return method === "DOM.describeNode" ? { node: { frameId: "frame-1" } } : {};
        },
        callBridge: async () => ({ result: { objectId: "iframe-object" } }),
        callFrame: async () => ({ result: { objectId: "iframe-object" } }),
        sessionFor: (id) =>
          id === "tab-1" || (hasOwnProcess && id === "frame-1") ? id : undefined,
        ...{ isDriver: () => true, allowsInput: () => true, noteInput: () => {} },
        viewportFor: () => ({ w: 640, h: 480 }),
      });
      const finger = (kind: "move" | "down" | "up", moved = 0) =>
        relay("driver", {
          ...{ ...pointer(kind), pointerType: "touch", clicks: 1, mods: 0 },
          ...{ rx: 0.5, ry: 0.5, vx: 700 + moved },
        });
      const told = () => cdp.map(({ params }) => params?.type);
      return { relay, cdp, finger, told };
    };

    it("that has a process of its own taps with a mouse, as Chromium makes no tap of its touch", async () => {
      const { cdp, finger, told } = framed(true);
      await finger("down");
      await finger("up");
      expect(told()).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
      for (const { params } of cdp) expect(params).toMatchObject({ x: 130, y: 90 });
      expect(cdp[1]?.params).toMatchObject({ button: "left", buttons: 1, clickCount: 1 });
    });

    it("drags there as a finger, from where it was put down", async () => {
      const { cdp, finger, told } = framed(true);
      await finger("down");
      await finger("move", 30);
      await finger("up", 30);
      expect(told()).toEqual(["touchStart", "touchMove", "touchEnd"]);
      expect(cdp.map(({ params }) => params?.touchPoints)).toEqual([
        [{ x: 130, y: 90, id: 0 }],
        [{ x: 160, y: 90, id: 0 }],
        [],
      ]);
    });

    it("is not down yet for a page that goes meanwhile", async () => {
      const { relay, finger, told } = framed(true);
      await finger("down");
      relay.resetTab("tab-1");
      await finger("up");
      expect(told()).not.toContain("mousePressed");
    });

    it("of the page's own process touches", async () => {
      const { finger, told } = framed(false);
      await finger("down");
      await finger("up");
      expect(told()).toEqual(["touchStart", "touchEnd"]);
    });
  });

  it("composes and clamps OOPIF rects while routing rect, value, and scroll to the child", async () => {
    const commands: { targetId: string; command: AgentCmdInput }[] = [];
    const cdp: { sessionId: string; method: string; params?: Record<string, unknown> }[] = [];
    const agentLink: AgentLink = {
      async *msgs(): AsyncIterable<AgentMsg> {},
      async sendCmd(targetId, command) {
        commands.push({ targetId, command });
        if (
          targetId === "tab-1" &&
          command.cmd !== "resolve" &&
          "nodeId" in command &&
          command.nodeId !== 5
        ) {
          return { reqId: commands.length, ok: false, err: NODE_IN_FRAME_ERROR };
        }
        if (command.cmd === "resolve") {
          return targetId === "tab-1"
            ? {
                reqId: commands.length,
                ok: true,
                data: {
                  kind: "remote",
                  iframeNodeId: 5,
                  remoteId: command.nodeId - 35,
                },
              }
            : { reqId: commands.length, ok: true, data: { kind: "local" } };
        }
        if (command.cmd === "wheelpoint" && targetId === "child-1")
          return { reqId: commands.length, ok: true, data: { x: 5, y: 15, dy: 40 } };
        if (command.cmd === "rect") {
          return targetId === "child-1"
            ? {
                reqId: commands.length,
                ok: true,
                data: { x: -20, y: 10, w: 80, h: 40, visible: true },
              }
            : {
                reqId: commands.length,
                ok: true,
                data: { x: 100, y: 50, w: 50, h: 50, visible: true },
              };
        }
        return { reqId: commands.length, ok: true };
      },
    };
    const send: CdpSend = async (sessionId, method, params) => {
      cdp.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
      if (method === "Runtime.evaluate") return { result: { objectId: "iframe-object" } };
      if (method === "DOM.describeNode") return { node: { frameId: "child-1" } };
      return {};
    };
    const relay = createInputRelay({
      agentLink,
      send,
      sessionFor: (targetId) =>
        targetId === "tab-1" ? "top-session" : targetId === "child-1" ? "child-session" : undefined,
      isDriver: () => true,
      allowsInput: () => true,
      noteInput: () => {},
      viewportFor: () => ({ w: 640, h: 480 }),
    });

    await expect(relay("driver", { ...pointer("down"), rx: 0, ry: 0 })).resolves.toBe(true);
    await expect(
      relay("driver", { t: "value", tab: "tab-1", nodeId: 43, value: "beta" }),
    ).resolves.toBe(true);
    await expect(
      relay("driver", { t: "scroll", tab: "tab-1", nodeId: 44, x: 3, y: 90 }),
    ).resolves.toBe(true);

    const mouse = cdp.find(({ method }) => method === "Input.dispatchMouseEvent");
    expect(mouse).toMatchObject({
      sessionId: "top-session",
      params: { x: 100.01, y: 60, type: "mousePressed" },
    });
    expect(relay.rectFallbacksFor("tab-1")).toBe(0);
    expect(commands).toContainEqual({
      targetId: "child-1",
      command: { cmd: "rect", nodeId: 7, press: { rx: 0, ry: 0 } },
    });
    expect(commands).toContainEqual({
      targetId: "child-1",
      command: { cmd: "value", nodeId: 8, value: "beta" },
    });
    expect(commands).toContainEqual({
      targetId: "child-1",
      command: { cmd: "scroll", nodeId: 9, x: 3, y: 90 },
    });
    // The child's wheel point, moved by the frame element's place in the top document.
    expect(cdp.find(({ params }) => params?.type === "mouseWheel")).toMatchObject({
      sessionId: "top-session",
      params: { x: 105, y: 65, deltaY: -40 },
    });
  });

  it("notes a hover apart from input that can change the page", async () => {
    const h = harness();
    await expect(h.relay("driver", { ...pointer("move"), buttons: 0 })).resolves.toBe(true);
    // A drag, a press and a wheel are input, as the picture view must turn sharp after them.
    await expect(h.relay("driver", pointer("move"))).resolves.toBe(true);
    await expect(h.relay("driver", pointer("down"))).resolves.toBe(true);
    await expect(h.relay("driver", pointer("wheel"))).resolves.toBe(true);
    expect(h.notes).toEqual(["tab-1:hover", "tab-1", "tab-1", "tab-1"]);
  });

  it("drops follower, stale-viewport, and unknown-tab pointer, text and key input", async () => {
    const follower = harness();
    const stale = harness({ allowed: false });
    const detached = harness({ session: "" });
    // Make this explicit because an empty flat-session id is technically valid to the mock.
    const noSession = createInputRelay({
      agentLink: {
        async *msgs() {},
        async sendCmd() {
          return { reqId: 1, ok: true };
        },
      },
      send: vi.fn(),
      sessionFor: () => undefined,
      isDriver: () => true,
      allowsInput: () => true,
      noteInput: vi.fn(),
      viewportFor: () => ({ w: 1, h: 1 }),
    });

    await expect(follower.relay("viewer", pointer("down"))).resolves.toBe(false);
    await expect(stale.relay("driver", pointer("down"))).resolves.toBe(false);
    await expect(noSession("driver", pointer("down"))).resolves.toBe(false);
    const text = { t: "text", tab: "tab-1", insert: "x" } as const;
    const key = { t: "key", tab: "tab-1", kind: "down", key: "x", code: "KeyX", mods: 0 } as const;
    for (const message of [text, key]) {
      await expect(follower.relay("viewer", message)).resolves.toBe(false);
      await expect(stale.relay("driver", message)).resolves.toBe(false);
      await expect(noSession("driver", message)).resolves.toBe(false);
    }
    expect(follower.cdp).toEqual([]);
    expect(stale.cdp).toEqual([]);
    expect(detached.notes).toEqual([]);
  });
});

describe("scroll-up announcement (hardening)", () => {
  type WheelCmd = Extract<AgentCmdInput, { cmd: "wheelpoint" }>;
  const wheels = (h: ReturnType<typeof harness>) =>
    h.cdp.filter((call) => call.params?.type === "mouseWheel").map((call) => call.params);
  const wheel = (x: number, y: number, deltaY: number) => ({
    type: "mouseWheel",
    x,
    y,
    deltaX: 0,
    deltaY,
    modifiers: 0,
    pointerType: "mouse",
  });
  const scroll = (h: ReturnType<typeof harness>, nodeId: number, y: number) =>
    h.relay("driver", { t: "scroll", tab: "tab-1", nodeId, x: 0, y });

  /** An agent whose scroller is at `top`, which the test moves as the page would. */
  function page(top: number) {
    const state = { top };
    const wheelpoint = async (command: WheelCmd): Promise<CmdRes> => {
      const above = state.top - command.y;
      return {
        reqId: 1,
        ok: true,
        data: above > 3 ? { x: 60, y: 60, dy: Math.min(120, above) } : null,
      };
    };
    return { state, wheelpoint };
  }

  it("asks the page before every scroll and sends its wheel before the exact position", async () => {
    const remote = page(5_000);
    const h = harness({ wheelpoint: remote.wheelpoint });
    // The first and only message of a scroll up is announced: the page knows where it is.
    await scroll(h, 7, 4_950);
    expect(wheels(h)).toEqual([wheel(60, 60, -50)]);
    expect(h.commands.map((command) => command.cmd)).toEqual(["wheelpoint", "scroll"]);
    expect(h.commands[0]).toEqual({ cmd: "wheelpoint", nodeId: 7, y: 4_950 });
  });

  it("waits for a busy page once a gesture, as it would undo a scroll up it was not told of", async () => {
    vi.useFakeTimers();
    try {
      const remote = page(5_000);
      const h = harness({
        wheelpoint: async (command) => {
          await new Promise((done) => setTimeout(done, 600));
          return remote.wheelpoint(command);
        },
      });
      const scrolled = scroll(h, 7, 4_950);
      await vi.advanceTimersByTimeAsync(600);
      expect(await scrolled).toBe(true);
      expect(wheels(h)).toEqual([wheel(60, 60, -50)]);
      expect(h.commands.map((command) => command.cmd)).toEqual(["wheelpoint", "scroll"]);
      // It let go of its end with that: the rest of the gesture is not held up.
      const next = scroll(h, 7, 4_900);
      await vi.advanceTimersByTimeAsync(100);
      expect(await next).toBe(true);
      expect(wheels(h)).toHaveLength(1);
      // Another gesture is another matter: the page may be at its end again.
      await vi.advanceTimersByTimeAsync(1_000);
      const later = scroll(h, 7, 4_800);
      await vi.advanceTimersByTimeAsync(600);
      expect(await later).toBe(true);
      expect(wheels(h)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the page, not the viewer's earlier reports", async () => {
    const remote = page(1_000);
    const h = harness({ wheelpoint: remote.wheelpoint });
    await scroll(h, 7, 1_000);
    // The page followed its end since; the person scrolls up from there.
    remote.state.top = 5_000;
    await scroll(h, 7, 4_800);
    // After a navigation the window is near its top; a scroll down is never a wheel up.
    remote.state.top = 0;
    await scroll(h, 0, 500);
    expect(wheels(h)).toEqual([wheel(60, 60, -120)]);
  });

  it("sends no wheel when the page has no point that reaches the scroller", async () => {
    const h = harness({ wheelpoint: async () => ({ reqId: 1, ok: true, data: null }) });
    await scroll(h, 7, 100);
    expect(wheels(h)).toEqual([]);
    expect(h.commands.filter((command) => command.cmd === "scroll")).toHaveLength(1);
  });

  it("sends no wheel at a point outside the viewport, or for an agent without wheelpoint", async () => {
    for (const answer of [
      { reqId: 1, ok: true, data: { x: 700, y: 20, dy: 40 } },
      { reqId: 1, ok: true, data: { x: 10, y: -1, dy: 40 } },
      { reqId: 1, ok: false, err: "unknown command: wheelpoint" },
    ]) {
      const h = harness({ wheelpoint: async () => answer });
      await scroll(h, 7, 100);
      expect(wheels(h)).toEqual([]);
      expect(h.commands.filter((command) => command.cmd === "scroll")).toHaveLength(1);
    }
  });

  it("tells a phone's page with a finger that moves, rests and lifts short of the position", async () => {
    const h = harness({
      wheelpoint: async () => ({
        reqId: 1,
        ok: true,
        data: { x: 30, y: 40, dy: 80, touch: true },
      }),
    });
    await scroll(h, 7, 100);
    const touches = h.cdp.filter((call) => call.method === "Input.dispatchTouchEvent");
    expect(touches.map(({ params }) => [params?.type, params?.touchPoints])).toEqual([
      ["touchStart", [{ x: 30, y: 40 }]],
      ["touchMove", [{ x: 30, y: 56 }]],
      ["touchMove", [{ x: 30, y: 104 }]],
      ["touchMove", [{ x: 30, y: 104 }]],
      ["touchEnd", []],
    ]);
    const times = touches.map(({ params }) => params?.timestamp as number);
    expect(times).toEqual([...times].sort());
    // Chromium flings a page whose finger lifts while it moves.
    expect(times[4]! - times[2]!).toBeGreaterThan(0.1);
    expect(wheels(h)).toEqual([]);
    expect(h.commands.at(-1)).toMatchObject({ cmd: "scroll", y: 100 });
  });

  it("sends no wheel into a frame of a phone's page", async () => {
    const h = harness({
      phone: true,
      wheelpoint: async () => ({ reqId: 1, ok: false, err: NODE_IN_FRAME_ERROR }),
    });
    await scroll(h, 7, 100);
    expect(wheels(h)).toEqual([]);
    expect(h.commands.filter((command) => command.cmd === "wheelpoint")).toHaveLength(1);
  });

  it("is off with MIRROR_AGENT_HARDENING=0, where the agent announces the scroll itself", async () => {
    vi.stubEnv("MIRROR_AGENT_HARDENING", "0");
    try {
      const remote = page(5_000);
      const h = harness({ wheelpoint: remote.wheelpoint });
      await scroll(h, 7, 100);
      expect(wheels(h)).toEqual([]);
      expect(h.commands.some((command) => command.cmd === "wheelpoint")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
