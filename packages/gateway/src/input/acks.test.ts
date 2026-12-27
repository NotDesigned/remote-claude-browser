import {
  EventType,
  Mod,
  UNKNOWN_FENCE_ERROR,
  editHash,
  type AgentCmdInput,
  type AgentMsg,
  type CmdRes,
  type InputAckMsg,
} from "@mirror/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabHub } from "../hub/tabhub";
import { createAckScheduler, FENCE_TIMEOUT_MS, QUIET_FENCE_MS, type AckScheduler } from "./acks";
import { createInputRelay, type InputMsg } from "./relay";

const TAB = "tab-1";
const DOC = 7;
const EPOCH = 5;

type FenceBehaviour = "answer" | "legacy" | "silent" | "lost-in-stream";

/** A page with one text field, its recorder stream (a real TabHub) and the real relay. */
function page(
  options: {
    fence?: FenceBehaviour;
    isDriver?: (viewerId: string) => boolean;
    dispatchMs?: () => number;
    fail?: (msg: InputMsg) => boolean;
  } = {},
) {
  const hub = new TabHub({ sessionId: "s", tabId: TAB, nextEpoch: () => EPOCH });
  hub.ingest({ kind: "hello", docId: DOC, url: "https://x/", isTop: true, ts: 0 });
  hub.ingest({
    kind: "rrweb",
    docId: DOC,
    e: { type: EventType.Meta, timestamp: 1, data: { href: "https://x/", width: 1, height: 1 } },
  });
  hub.ingest({
    kind: "rrweb",
    docId: DOC,
    e: {
      type: EventType.FullSnapshot,
      timestamp: 2,
      data: { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } },
    },
  });
  const state = {
    text: "",
    fences: 0,
    behaviour: options.fence ?? "answer",
    closed: false,
    stopped: false,
  };
  const acks: Array<[string, InputAckMsg]> = [];
  const mutation = (): AgentMsg => ({
    kind: "rrweb",
    docId: DOC,
    e: {
      type: EventType.IncrementalSnapshot,
      timestamp: 3,
      data: { source: 0, texts: [], attributes: [], removes: [], adds: [] },
    } as never,
  });
  const edit = () => ({
    node: 9,
    len: state.text.length,
    hash: editHash(state.text),
    sel: [state.text.length, state.text.length] as [number, number],
  });
  const sendCmd = async (_tab: string, command: AgentCmdInput): Promise<CmdRes> => {
    if (command.cmd !== "fence") return { reqId: 0, ok: true };
    state.fences += 1;
    switch (state.behaviour) {
      case "legacy":
        return { reqId: 0, ok: false, err: UNKNOWN_FENCE_ERROR };
      case "silent":
        return new Promise(() => undefined);
      case "lost-in-stream":
        return { reqId: 0, ok: true };
      case "answer":
        hub.ingest({
          kind: "fence",
          docId: DOC,
          n: command.n,
          edit: edit(),
        });
        return { reqId: 0, ok: true };
    }
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const relay = createInputRelay({
    agentLink: { async *msgs() {}, sendCmd },
    send: async (_session, method, params) => {
      await wait(options.dispatchMs?.() ?? 0);
      if (method === "Input.insertText") {
        state.text += String(params?.text ?? "");
        hub.ingest(mutation());
      }
      if (
        method === "Input.dispatchKeyEvent" &&
        params?.key === "Enter" &&
        params.type === "keyDown"
      )
        state.text = "";
      return {};
    },
    sessionFor: () => (state.closed ? undefined : "session"),
    isDriver: (viewerId) => options.isDriver?.(viewerId) ?? viewerId === "driver",
    allowsInput: () => true,
    noteInput: () => undefined,
    viewportFor: () => ({ w: 100, h: 100 }),
    showsDocument: (_tab, epoch) => hub.showsDocument(epoch),
    onDispatched: (viewerId, msg, outcome) =>
      scheduler.noteDispatched(viewerId, msg, options.fail?.(msg) === true ? "failed" : outcome),
    onReset: (tab) => scheduler.reset(tab),
  });
  const scheduler = createAckScheduler({
    fence: (tab, n) => sendCmd(tab, { cmd: "fence", n }),
    hubFor: (tab) => (tab === TAB && !state.closed ? hub : undefined),
    standsStill: () => state.stopped,
    sendTo: (viewerId, down) => acks.push([viewerId, down]),
    enqueue: relay.enqueue,
  });
  let iseq = 0;
  const text = (insert: string, viewer = "driver", stamped = true): Promise<boolean> =>
    relay(viewer, {
      t: "text",
      tab: TAB,
      insert,
      ...(stamped ? { iseq: ++iseq } : {}),
    });
  return { hub, state, acks, relay, scheduler, text, iseq: () => iseq };
}

/** Lets the relay's queue, its fences and their timers run. */
const settle = async (ms = QUIET_FENCE_MS + 10) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("input acks", () => {
  it("fences a burst once, when it goes quiet", async () => {
    const { acks, state, text } = page();
    void text("a");
    void text("b");
    void text("c");
    await settle(10);
    expect(state.fences).toBe(0);
    expect(acks).toEqual([]);
    await settle();
    expect(state.fences).toBe(1);
    expect(acks.map(([, ack]) => ack)).toEqual([
      {
        t: "input-ack",
        tab: TAB,
        iseq: 3,
        mode: "page",
        epoch: 5,
        seq: 4,
        edit: { node: 9, len: 3, hash: editHash("abc"), sel: [3, 3] },
        final: true,
      },
    ]);
  });

  it("fences Enter at once, however fast one types on, and the end of that as ever", async () => {
    const { acks, relay, text } = page();
    const enter = (kind: "down" | "up", iseq: number, mods = 0) =>
      relay("driver", { t: "key", tab: TAB, kind, key: "Enter", code: "Enter", mods, iseq });
    void text("a");
    void enter("down", 2);
    void enter("up", 3);
    await settle(QUIET_FENCE_MS - 20);
    expect(acks.map(([, ack]) => [ack.iseq, ack.final])).toEqual([[3, undefined]]);
    // Shift+Enter only breaks the line, wherever it is pressed.
    void enter("down", 4, Mod.Shift);
    await settle(QUIET_FENCE_MS - 20);
    expect(acks).toHaveLength(1);
    await settle();
    expect(acks.map(([, ack]) => [ack.iseq, ack.final])).toEqual([
      [3, undefined],
      [4, true],
    ]);
  });

  it("fences input that keeps coming after 64 inputs, and 2 s after the first", async () => {
    const fenced: number[] = [];
    let now = 0;
    const scheduler = createAckScheduler({
      fence: async () => ({ reqId: 0, ok: true }),
      hubFor: () => ({ docId: DOC, whenFenced: async () => "timeout" as const }),
      sendTo: () => undefined,
      enqueue: () => fenced.push(now),
      now: () => now,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    const key = (iseq: number): InputMsg => ({
      t: "text",
      tab: TAB,
      insert: "x",
      iseq,
    });
    for (let iseq = 1; iseq <= 63; iseq++) scheduler.noteDispatched("driver", key(iseq), "done");
    expect(fenced).toEqual([]);
    scheduler.noteDispatched("driver", key(64), "done");
    expect(fenced).toEqual([0]);
    now = 10;
    scheduler.noteDispatched("driver", key(65), "done");
    now = 2_009;
    scheduler.noteDispatched("driver", key(66), "done");
    expect(fenced).toEqual([0]);
    now = 2_010;
    scheduler.noteDispatched("driver", key(67), "done");
    expect(fenced).toEqual([0, 2_010]);
  });

  it("re-arms the quiet fence with every input, so a burst gets one final ack", async () => {
    const { acks, text } = page();
    for (let index = 0; index < 5; index++) {
      void text(String(index));
      await settle(QUIET_FENCE_MS - 20);
    }
    expect(acks.filter(([, ack]) => ack.final)).toHaveLength(0);
    await settle(30);
    const finals = acks.filter(([, ack]) => ack.final);
    expect(finals).toHaveLength(1);
    expect(finals[0]![1]).toMatchObject({ iseq: 5, edit: { hash: editHash("01234") } });
    // The keys came closer together than the quiet fence waits: one burst, one fence.
    expect(acks.map(([, ack]) => ack.iseq)).toEqual([5]);
  });

  it("covers every input exactly once, in order, whatever the timing", async () => {
    const random = mulberry32(42);
    for (let run = 0; run < 200; run++) {
      const failing = new Set<number>();
      const { acks, text, iseq } = page({
        dispatchMs: () => Math.floor(random() * 4),
        fail: (msg) => failing.has((msg as { iseq: number }).iseq),
      });
      const count = 1 + Math.floor(random() * 25);
      for (let index = 0; index < count; index++) {
        if (random() < 0.2) failing.add(iseq() + 1);
        void text("x");
        if (random() < 0.5) await settle(Math.floor(random() * 80));
      }
      await settle(500);
      const sequence = acks.map(([, ack]) => ack);
      // Never backwards; the same iseq again only as its final ack.
      for (let index = 1; index < sequence.length; index++) {
        const previous = sequence[index - 1]!;
        const current = sequence[index]!;
        expect(current.iseq).toBeGreaterThanOrEqual(previous.iseq);
        if (current.iseq === previous.iseq) expect(current.final).toBe(true);
      }
      expect(sequence.at(-1)!.iseq).toBe(count);
      expect(sequence.at(-1)!.final).toBe(true);
    }
  });

  it("acknowledges dispatch only, and stops fencing, when the agent knows no fence", async () => {
    const { acks, state, text } = page({ fence: "legacy" });
    void text("a");
    await settle();
    // The quiet fence's ack is final all the same: the viewer stops waiting for one.
    expect(acks.map(([, ack]) => ack)).toEqual([
      { t: "input-ack", tab: TAB, iseq: 1, mode: "dispatch", final: true },
    ]);
    const fences = state.fences;
    void text("b");
    void text("c");
    await settle();
    expect(state.fences).toBe(fences);
    expect(acks.at(-1)![1]).toEqual({
      t: "input-ack",
      tab: TAB,
      iseq: 3,
      mode: "dispatch",
      final: true,
    });
  });

  it("acknowledges dispatch only when the page does not answer in time", async () => {
    for (const behaviour of ["silent", "lost-in-stream"] as const) {
      const { acks, text } = page({ fence: behaviour });
      void text("a");
      await settle(FENCE_TIMEOUT_MS - 1);
      expect(acks).toEqual([]);
      await settle(FENCE_TIMEOUT_MS + 100);
      // The quiet fence's ack, final all the same.
      expect(acks[0]![1]).toEqual({
        t: "input-ack",
        tab: TAB,
        iseq: 1,
        mode: "dispatch",
        final: true,
      });
    }
  });

  it("acknowledges as dispatched what a reset discarded, and nothing of its fences after", async () => {
    const { acks, relay, state, text } = page({ fence: "silent" });
    void text("a");
    void text("b");
    await settle(5);
    relay.resetTab(TAB);
    expect(acks.map(([, ack]) => ack)).toEqual([
      { t: "input-ack", tab: TAB, iseq: 2, mode: "dispatch", final: true },
    ]);
    state.behaviour = "answer";
    await settle(FENCE_TIMEOUT_MS * 3);
    // The quiet fence was cancelled, and the silent fence's timeout answers nothing now.
    expect(acks).toHaveLength(1);
  });

  it("fences nothing for hovers, wheel or scroll, and they keep no final ack from coming", async () => {
    const enqueued: string[] = [];
    const sent: InputAckMsg[] = [];
    const timers: Array<{ at: number; run: () => void } | null> = [];
    let now = 0;
    const scheduler = createAckScheduler({
      fence: async () => ({ reqId: 0, ok: false, err: UNKNOWN_FENCE_ERROR }),
      hubFor: () => ({ docId: DOC, whenFenced: async () => "timeout" as const }),
      sendTo: (_viewer, ack) => sent.push(ack),
      enqueue: (_tab, task) => {
        enqueued.push("fence");
        void task();
      },
      now: () => now,
      setTimer: (run, delay) => timers.push({ at: now + delay, run }) - 1,
      clearTimer: (timer) => (timers[timer as number] = null),
    });
    const advance = async (ms: number) => {
      const until = now + ms;
      for (;;) {
        const due = timers
          .map((timer, index) => ({ timer, index }))
          .filter(({ timer }) => timer !== null && timer.at <= until)
          .sort((a, b) => a.timer!.at - b.timer!.at)[0];
        if (due === undefined) break;
        now = due.timer!.at;
        timers[due.index] = null;
        due.timer!.run();
        await Promise.resolve();
      }
      now = until;
      await Promise.resolve();
    };
    const ptr = (iseq: number, kind: "move" | "wheel"): InputMsg => ({
      t: "ptr",
      tab: TAB,
      kind,
      nodeId: 1,
      rx: 0,
      ry: 0,
      vx: 1,
      vy: 1,
      buttons: 0,
      mods: 0,
      iseq,
    });
    for (let iseq = 1; iseq <= 10; iseq++) {
      scheduler.noteDispatched("driver", ptr(iseq, iseq % 2 === 0 ? "wheel" : "move"), "done");
      await advance(33);
    }
    scheduler.noteDispatched(
      "driver",
      { t: "scroll", tab: TAB, nodeId: 0, x: 0, y: 1, iseq: 11 },
      "done",
    );
    expect(enqueued).toEqual([]);
    // A key, then the pointer keeps moving: the burst still gets its final ack.
    scheduler.noteDispatched("driver", { t: "text", tab: TAB, insert: "a", iseq: 12 }, "done");
    expect(enqueued).toEqual([]);
    for (let iseq = 13; iseq <= 20; iseq++) {
      await advance(33);
      scheduler.noteDispatched("driver", ptr(iseq, "move"), "done");
    }
    await advance(QUIET_FENCE_MS);
    expect(enqueued).toEqual(["fence"]);
    expect(sent.at(-1)).toMatchObject({ mode: "dispatch", final: true });
    expect(sent.at(-1)!.iseq).toBeGreaterThanOrEqual(12);
  });

  it("refuses at once what is typed at a page that stands still, and says what it holds after", async () => {
    const { state, acks, relay, scheduler, text } = page();
    void text("a");
    await settle();
    state.stopped = true;
    relay.resetTab(TAB);
    acks.length = 0;
    for (const iseq of [2, 3])
      scheduler.refuse("driver", { t: "text", tab: TAB, insert: "b", iseq });
    await settle();
    const refusal = { t: "input-ack", tab: TAB, iseq: 3, mode: "dispatch" };
    expect(acks).toEqual([["driver", refusal]]);
    await settle(5_000);
    expect(acks).toHaveLength(1);
    state.stopped = false;
    scheduler.resume(TAB);
    await settle(0);
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 3, mode: "page", final: true, edit: { len: 1 } });
    expect(acks).toHaveLength(2);
  });

  it("notes input refused before the relay after the input queued before it", async () => {
    let slow = true;
    const { acks, scheduler, text } = page({ dispatchMs: () => (slow ? 300 : 0) });
    void text("a");
    void text("b");
    await settle(10);
    slow = false;
    scheduler.refuse("driver", { t: "text", tab: TAB, insert: "c", iseq: 3 });
    await settle(200);
    // Nothing covers 3 while 1 and 2 are still waiting to be dispatched.
    expect(acks.filter(([, ack]) => ack.iseq >= 3)).toEqual([]);
    await settle(1_000);
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 3, final: true });
  });

  it("answers nothing more to a refusal that comes after a later input was acknowledged", async () => {
    const { acks, scheduler, state, text } = page();
    void text("a");
    void text("b");
    await settle();
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 2, final: true });
    // Input 1 again, refused late (it was queued on a chain a reset cut loose).
    scheduler.noteDispatched(
      "driver",
      { t: "value", tab: TAB, nodeId: 9, value: "a", iseq: 1 },
      "refused",
    );
    await settle();
    expect(acks).toHaveLength(1);
    expect(state.fences).toBe(1);
  });

  it("forgets a closed tab, and fences nothing for input still on its way to it", async () => {
    const { acks, relay, state, scheduler, text } = page({ dispatchMs: () => 50 });
    void text("a");
    void text("b");
    await settle(10);
    state.closed = true;
    relay.forgetTab(TAB);
    scheduler.forget(TAB);
    const fences = state.fences;
    await settle(1_000);
    expect(state.fences).toBe(fences);
    // The reset's ack covers what was dispatched; the stragglers are answered as refused.
    expect(acks[0]![1]).toMatchObject({ mode: "dispatch", final: true });
    expect(acks.at(-1)![1]).toMatchObject({ mode: "dispatch", final: true, iseq: 2 });
    expect((scheduler as AckScheduler).fenceCount()).toBe(fences);
  });

  it("sends acks to the driver only, and fences nothing for an older viewer", async () => {
    const { acks, state, text } = page();
    void text("a", "driver");
    await settle();
    expect(new Set(acks.map(([viewer]) => viewer))).toEqual(new Set(["driver"]));
    const before = state.fences;
    const sent = acks.length;
    void text("old", "driver", false);
    void text("older", "driver", false);
    await settle(500);
    expect(state.fences).toBe(before);
    expect(acks).toHaveLength(sent);
  });

  it("lets refused input of a viewer that does not drive leave the driver's acks alone", async () => {
    const { acks, text } = page();
    void text("a", "driver");
    void text("b", "spectator");
    void text("c", "driver");
    await settle();
    expect(
      acks
        .filter(([viewer]) => viewer === "driver")
        .map(([viewer, ack]) => [viewer, ack.iseq, ack.final ?? false]),
    ).toEqual([["driver", 3, true]]);
    // The spectator hears that its input was refused, and nothing is fenced for it.
    expect(acks.filter(([viewer]) => viewer === "spectator")).toEqual([
      ["spectator", { t: "input-ack", tab: TAB, iseq: 2, mode: "dispatch", final: true }],
    ]);
  });

  it("answers what the last driver sent when another viewer takes over", async () => {
    const { acks, text } = page({ isDriver: () => true, fence: "silent" });
    void text("a", "first");
    void text("b", "first");
    await settle(5);
    void text("c", "second");
    await settle(FENCE_TIMEOUT_MS + 10);
    expect(acks[0]).toEqual([
      "first",
      { t: "input-ack", tab: TAB, iseq: 2, mode: "dispatch", final: true },
    ]);
    await settle(FENCE_TIMEOUT_MS * 3);
    expect(acks.filter(([viewer]) => viewer === "first")).toHaveLength(1);
    expect(acks.filter(([viewer]) => viewer === "second").at(-1)![1]).toMatchObject({
      iseq: 3,
      final: true,
    });
  });
});

describe("a page's input over its connections", () => {
  /** A page that connects again and again, and types on whatever connection it has. */
  function connecting(options: Parameters<typeof page>[0] = {}) {
    let connection = 0;
    const p = page({ ...options, isDriver: (viewerId) => viewerId === `viewer-${connection}` });
    const connect = (key: string | undefined = "page", nextSeq = 1) =>
      p.scheduler.greet(`viewer-${++connection}`, key, [{ tab: TAB, epoch: EPOCH, nextSeq }]);
    const type = (iseq: number, epoch?: number) => {
      const viewerId = `viewer-${connection}`;
      const message: InputMsg = { t: "text", tab: TAB, insert: String(iseq), iseq, epoch };
      if (p.scheduler.take(viewerId, message)) void p.relay(viewerId, message);
    };
    return { ...p, connect, type };
  }

  it("says nothing on the first, and then how far it came: what was lost on the way is not in it", async () => {
    const { connect, type, state } = connecting();
    expect(connect()).toBeUndefined();
    type(1);
    type(2);
    // 3 and 4 went into a connection that was gone.
    expect(connect("page", 1)).toEqual({ [TAB]: 2 });
    type(3);
    type(4);
    // And once more, before anything was typed on this one.
    expect(connect("page", 3)).toEqual({ [TAB]: 4 });
    expect(connect("page", 3)).toEqual({ [TAB]: 4 });
    await settle();
    expect(state.text).toBe("1234");
  });

  it("does what came in on a lost connection, and acknowledges it on the next", async () => {
    const { connect, type, state, acks } = connecting({ dispatchMs: () => 100 });
    connect();
    for (let iseq = 1; iseq <= 3; iseq++) type(iseq);
    await settle(150);
    expect(state.text).toBe("1");
    expect(connect("page", 1)).toEqual({ [TAB]: 3 });
    type(4);
    await settle(1_000);
    expect(state.text).toBe("1234");
    expect(acks.filter(([viewer]) => viewer === "viewer-2").at(-1)![1]).toMatchObject({
      iseq: 4,
      mode: "page",
      final: true,
      edit: { hash: editHash("1234") },
    });
  });

  it("acknowledges it also when nothing more is typed, and not when the page has heard of it", async () => {
    const { connect, type, acks } = connecting();
    connect();
    type(1);
    connect("page", 1);
    await settle();
    expect(acks.at(-1)).toMatchObject(["viewer-2", { iseq: 1, final: true }]);
    const heard = acks.length;
    connect("page", 2);
    await settle();
    expect(acks).toHaveLength(heard);
  });

  it("does nothing twice that is sent twice", async () => {
    const { connect, type, state } = connecting();
    connect();
    type(1);
    type(1);
    connect("page", 1);
    type(1);
    type(2);
    await settle();
    expect(state.text).toBe("12");
  });

  it("says how far it came also when the tab shows another document by now, or is closed", async () => {
    const { connect, type, state, hub, acks } = connecting();
    connect();
    type(1);
    await settle();
    hub.ingest({ kind: "hello", docId: DOC + 1, url: "https://y/", isTop: true, ts: 1 });
    expect(connect("page", 1)).toEqual({ [TAB]: 1 });
    await settle(FENCE_TIMEOUT_MS + QUIET_FENCE_MS);
    expect(acks.at(-1)).toMatchObject(["viewer-2", { iseq: 1, final: true }]);
    state.closed = true;
    expect(connect("page", 1)).toEqual({ [TAB]: 1 });
    await settle();
    expect(acks.at(-1)).toMatchObject(["viewer-3", { iseq: 1, mode: "dispatch", final: true }]);
  });

  it("gives typing to no other document than the one it was made on, and says so until heard", async () => {
    const { connect, type, state, acks } = connecting();
    connect();
    type(1, EPOCH);
    await settle();
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 1, final: true });
    expect(acks.at(-1)![1].lost).toBeUndefined();
    // Made on the page before, and sent as the tab showed the next one already.
    type(2, EPOCH - 1);
    type(3, EPOCH - 1);
    connect("page", 2);
    type(4, EPOCH);
    await settle();
    expect(state.text).toBe("14");
    // On the connection there is now, whichever it was made on.
    expect(acks.at(-1)).toMatchObject(["viewer-2", { iseq: 4, lost: 3, final: true }]);
  });

  it("says nothing is lost of a key let go, a press, or what the page itself did not take", async () => {
    const { scheduler, acks } = connecting({ fail: (msg) => msg.t === "value" });
    scheduler.greet("driver", "page", []);
    const refused: InputMsg[] = [
      { t: "key", tab: TAB, kind: "up", key: "Enter", code: "Enter", mods: 0, iseq: 1 },
      {
        ...{ t: "ptr", tab: TAB, kind: "down", nodeId: 1, rx: 0, ry: 0, vx: 0, vy: 0 },
        buttons: 1,
        mods: 0,
        iseq: 2,
      },
    ];
    for (const message of refused) {
      scheduler.take("driver", message);
      scheduler.refuse("driver", message);
    }
    const value: InputMsg = { t: "value", tab: TAB, nodeId: 9, value: "a", iseq: 3 };
    scheduler.take("driver", value);
    scheduler.noteDispatched("driver", value, "failed");
    await settle();
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 3, final: true });
    expect(acks.some(([, ack]) => ack.lost !== undefined)).toBe(false);
  });

  it("says what waited is lost at a page that stands still, not what was typed as it began to", async () => {
    const { scheduler, state, acks } = connecting();
    scheduler.greet("driver", "page", []);
    state.stopped = true;
    const refuse = (iseq: number, late: { epoch?: number }) => {
      const message: InputMsg = { t: "text", tab: TAB, insert: "a", iseq, ...late };
      scheduler.take("driver", message);
      scheduler.refuse("driver", message);
    };
    refuse(1, {});
    await settle();
    expect(acks.at(-1)![1].lost).toBeUndefined();
    refuse(2, { epoch: EPOCH });
    await settle();
    expect(acks.at(-1)![1]).toMatchObject({ iseq: 2, lost: 2 });
  });

  it("does not know a page after another one had the session, or of before pages said who they are", () => {
    const { connect, type } = connecting();
    connect("one");
    type(1);
    expect(connect("two")).toBeUndefined();
    expect(connect("one", 1)).toBeUndefined();
    connect(undefined);
    expect(connect("one", 1)).toBeUndefined();
  });
});

/** A small seeded generator, so a failing interleaving can be run again. */
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
