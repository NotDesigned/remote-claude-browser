// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputAckMsg, InputUp } from "@mirror/protocol";
import { createInputSequencer, MAX_IDLE_MS, type SettledAck } from "./input-seq";

const key = (tab = "T1", name = "a"): InputUp => ({
  t: "key",
  tab,
  kind: "down",
  key: name,
  code: "KeyA",
  mods: 0,
});
const text = (insert: string, tab = "T1"): InputUp => ({ t: "text", tab, insert });
const press = (kind: "down" | "up"): InputUp => ({
  t: "ptr",
  tab: "T1",
  kind,
  nodeId: 1,
  rx: 0,
  ry: 0,
  vx: 1,
  vy: 1,
  buttons: kind === "down" ? 1 : 0,
  mods: 0,
});
const edit = { node: 7, len: 3, hash: "0badf00d", sel: [3, 3] as [number, number] };
const pageAck = (iseq: number, seq: number, extra: Partial<InputAckMsg> = {}): InputAckMsg => ({
  t: "input-ack",
  tab: "T1",
  iseq,
  mode: "page",
  epoch: 1,
  seq,
  edit,
  ...extra,
});

function setup() {
  let time = 0;
  let inView = true;
  /** The connection takes messages; the tab takes input. */
  const link = { open: true, ready: true };
  const wire: string[] = [];
  const lost: Array<[string, boolean]> = [];
  const sequencer = createInputSequencer({
    now: () => time,
    inView: () => inView,
    send(msg) {
      if (!link.open) return false;
      wire.push(
        `${msg.iseq} ${msg.t === "text" ? msg.insert : msg.t === "ptr" ? msg.kind : "key"}`,
      );
      return true;
    },
    onLost: (tab, value) => lost.push([tab, value]),
  });
  const settled: SettledAck[] = [];
  sequencer.subscribe((ack) => settled.push(ack));
  const goOffline = () => void (link.open = link.ready = false);
  return {
    sequencer,
    settled,
    lost,
    link,
    /** What went out since this was last asked. */
    sent: () => wire.splice(0),
    type: (msg: InputUp, { keep = true, epoch = 1 } = {}) =>
      sequencer.push({ msg, now: link.ready, epoch, keep }),
    goOffline,
    /** Back on a gateway that says how far it took the input; the tab takes input again. */
    comeBack(taken: Record<string, number> | undefined, epoch = 1, tab = "T1") {
      link.open = true;
      sequencer.resume(taken);
      link.ready = true;
      sequencer.flush(tab, epoch);
    },
    advance: (ms: number) => (time += ms),
    setInView: (value: boolean) => (inView = value),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("input over lost connections", () => {
  it("numbers the input of each tab, and goes on after a lost connection", () => {
    const { sequencer, sent, type, goOffline, comeBack } = setup();
    type(text("a"));
    type(text("b"));
    type(text("c", "T2"));
    expect(sent()).toEqual(["1 a", "2 b", "1 c"]);
    expect(sequencer.lastStamped("T1")).toBe(2);
    goOffline();
    comeBack({ T1: 2, T2: 1 });
    type(text("d"));
    expect(sent()).toEqual(["3 d"]);
    // Taken, but not acknowledged yet.
    expect(sequencer.outstanding("T1")).toBe(3);
  });

  it("sends again only what the gateway has not taken, before anything new", () => {
    const { sequencer, sent, type, goOffline, comeBack } = setup();
    for (const letter of "abc") type(text(letter));
    sent();
    goOffline();
    type(text("d"));
    type(press("down"));
    type(press("up"));
    type(text("e"));
    expect(sent()).toEqual([]);
    expect(sequencer.waiting("T1")).toBe(4);
    // "a" was taken, and its acknowledgement lost; "b" and "c" never came.
    comeBack({ T1: 1 });
    type(text("f"));
    expect(sent()).toEqual(["2 b", "3 c", "4 d", "5 down", "6 up", "7 e", "8 f"]);
    expect(sequencer.waiting("T1")).toBe(0);
  });

  it("does so when the connection is lost twice in a row, also before it could send", () => {
    const { sent, type, link, goOffline, comeBack } = setup();
    type(text("a"));
    goOffline();
    type(text("b"));
    comeBack({ T1: 1 });
    goOffline();
    type(text("c"));
    comeBack({ T1: 1 });
    expect(sent()).toEqual(["1 a", "2 b", "2 b", "3 c"]);
    goOffline();
    // The socket is gone again by the time the size is agreed.
    comeBack({ T1: 2 });
    link.open = false;
    type(text("d"));
    comeBack({ T1: 3 });
    expect(sent()).toEqual(["3 c", "4 d"]);
  });

  it("waits while the size is not agreed yet, with the connection up", () => {
    const { sequencer, sent, type, link } = setup();
    link.ready = false;
    type(text("a"));
    expect(sequencer.outstanding("T1")).toBe(1);
    link.ready = true;
    type(text("b"));
    expect(sent()).toEqual(["1 a", "2 b"]);
  });

  it("settles by an acknowledgement that came before the loss, once the replay is there", () => {
    const { sequencer, settled, type, goOffline, comeBack } = setup();
    type(text("a"));
    sequencer.applied("T1", 1, 3);
    sequencer.onAck(pageAck(1, 3, { final: true }));
    goOffline();
    comeBack({ T1: 1 });
    sequencer.applied("T1", 1, 4);
    expect(settled.map((ack) => [ack.iseq, ack.mode])).toEqual([[1, "page"]]);
    expect(sequencer.outstanding("T1")).toBe(0);
  });

  it("drops presses that nothing typed depends on", () => {
    const { sequencer, sent, lost, type, goOffline, comeBack } = setup();
    type(press("down"), { keep: false });
    type(press("up"), { keep: false });
    type(text("a"));
    sent();
    goOffline();
    expect(type(press("down"), { keep: false })).toBe(false);
    comeBack({ T1: 0 });
    expect(sent()).toEqual(["3 a"]);
    expect(lost).toEqual([]);
    expect(sequencer.pressOutstanding("T1")).toBe(false);
    // One that did not get into the socket was never made: its number is the next one's.
    goOffline();
    expect(sequencer.push({ msg: press("down"), now: true, epoch: 1, keep: false })).toBe(false);
    comeBack({ T1: 3 });
    type(text("b"));
    expect(sent()).toEqual(["4 b"]);
  });

  it("sends a finger's press as a mouse's when it goes out late, not when it goes at once", () => {
    const sent: InputUp[] = [];
    let open = true;
    const sequencer = createInputSequencer({
      send: (msg) => open && sent.push(msg) > 0,
    });
    const tap = { ...press("down"), pointerType: "touch" } as InputUp;
    const push = (now: boolean) => sequencer.push({ msg: tap, now, epoch: 1, keep: true });
    push(true);
    open = false;
    push(false);
    open = true;
    sequencer.resume({ T1: 0 });
    sequencer.flush("T1", 1);
    expect(sent.map((msg) => msg.t === "ptr" && [msg.iseq, msg.pointerType])).toEqual([
      [1, "touch"],
      [1, undefined],
      [2, undefined],
    ]);
  });

  it("keeps a tab's input until that tab takes input again", () => {
    const { sequencer, sent, type, goOffline, comeBack } = setup();
    type(text("a"));
    goOffline();
    type(text("b"));
    sent();
    comeBack({ T1: 1, T2: 0 }, 4, "T2");
    type(text("x", "T2"), { epoch: 4 });
    expect(sent()).toEqual(["1 x"]);
    sequencer.flush("T1", 1);
    expect(sent()).toEqual(["2 b"]);
  });

  it("gives it up, and says so, when the gateway does not know the page or the tab moved on", () => {
    for (const taken of [undefined, {}]) {
      const { sequencer, settled, sent, lost, type, goOffline, comeBack } = setup();
      type(text("a"));
      goOffline();
      type(text("b"));
      sent();
      comeBack(taken);
      expect(sent()).toEqual([]);
      expect(sequencer.outstanding("T1")).toBe(0);
      // Whoever waits for the page to answer hears that nothing comes any more.
      expect(settled.map(({ iseq, mode, final }) => [iseq, mode, final])).toEqual([
        [2, "dispatch", true],
      ]);
      expect(lost).toEqual([["T1", true]]);
      // Until the page has what is typed from then on.
      type(text("c"));
      sequencer.applied("T1", 1, 9);
      sequencer.onAck(pageAck(3, 3, { final: true }));
      expect(lost).toEqual([
        ["T1", true],
        ["T1", false],
      ]);
    }
  });

  it("gives up what waited while its tab went to another document", () => {
    const { sequencer, sent, lost, type, link } = setup();
    link.ready = false;
    type(text("a"));
    link.ready = true;
    sequencer.flush("T1", 2);
    type(text("b"), { epoch: 2 });
    expect(sent()).toEqual(["2 b"]);
    expect(lost).toEqual([["T1", true]]);
  });

  it("goes on in a document the gateway took a new snapshot of", () => {
    const { sent, type, goOffline, comeBack } = setup();
    type(text("a"));
    goOffline();
    comeBack({ T1: 0 }, 2);
    expect(sent()).toEqual(["1 a", "1 a"]);
  });

  it("gives up what was typed long ago, but for what the gateway had taken", () => {
    const { sequencer, sent, lost, type, goOffline, comeBack } = setup();
    type(text("a"));
    type(text("b"));
    sent();
    goOffline();
    vi.advanceTimersByTime(MAX_IDLE_MS - 1);
    type(text("c"));
    vi.advanceTimersByTime(MAX_IDLE_MS - 1);
    comeBack({ T1: 0 });
    // Typing went on until a moment ago: all of it is wanted.
    expect(sent()).toEqual(["1 a", "2 b", "3 c"]);
    goOffline();
    vi.advanceTimersByTime(MAX_IDLE_MS + 1);
    comeBack({ T1: 1 });
    expect(sent()).toEqual([]);
    expect(sequencer.outstanding("T1")).toBe(1);
    expect(lost).toEqual([["T1", true]]);
    type(text("d"));
    expect(sent()).toEqual(["2 d"]);
    // The acknowledgement of what was taken says nothing of what was typed since.
    sequencer.applied("T1", 1, 9);
    sequencer.onAck(pageAck(1, 3));
    expect(lost).toHaveLength(1);
    sequencer.onAck(pageAck(2, 4));
    expect(lost).toHaveLength(2);
  });

  it("asks about every tab whose input is not acknowledged, and about the page in view", () => {
    const { sequencer, type, goOffline } = setup();
    expect(sequencer.cursors(null)).toEqual([]);
    expect(sequencer.cursors({ tab: "T1", epoch: 1 })).toEqual([
      { tab: "T1", epoch: 1, nextSeq: 1 },
    ]);
    type(text("a"));
    type(text("b"));
    type(text("x", "T2"), { epoch: 4 });
    sequencer.onAck({ t: "input-ack", tab: "T1", iseq: 1, mode: "dispatch" });
    goOffline();
    expect(sequencer.cursors({ tab: "T3", epoch: 6 })).toEqual([
      { tab: "T3", epoch: 6, nextSeq: 1 },
      { tab: "T1", epoch: 1, nextSeq: 2 },
      { tab: "T2", epoch: 4, nextSeq: 1 },
    ]);
  });
});

describe("acknowledgements", () => {
  it("settles an ack only once the replay has applied its stream position", () => {
    const { sequencer, settled, advance, type } = setup();
    type(key());
    type(key());
    sequencer.applied("T1", 1, 5);
    advance(40);
    // The page's effects are in the stream up to seq 5; the replay has only up to 4.
    sequencer.onAck(pageAck(2, 5, { final: true }));
    expect(settled).toHaveLength(0);
    expect(sequencer.outstanding("T1")).toBe(2);
    sequencer.applied("T1", 1, 6);
    expect(settled).toEqual([
      {
        tab: "T1",
        iseq: 2,
        mode: "page",
        fenced: true,
        edit,
        final: true,
        rtt: 40,
      },
    ]);
    expect(sequencer.outstanding("T1")).toBe(0);
  });

  it("settles as dispatch only an ack of another epoch, or one the gateway could not fence", () => {
    const { sequencer, settled, type } = setup();
    for (let index = 0; index < 3; index++) type(key());
    sequencer.applied("T1", 2, 9);
    sequencer.onAck(pageAck(1, 3));
    sequencer.onAck({ t: "input-ack", tab: "T1", iseq: 3, mode: "dispatch" });
    expect(settled.map((ack) => [ack.iseq, ack.mode, ack.edit])).toEqual([
      [1, "dispatch", undefined],
      [3, "dispatch", undefined],
    ]);
    expect(sequencer.stats().dispatchOnlyAcks).toBe(2);
  });

  it("keeps acks in order: a dispatch ack waits behind a page ack still held", () => {
    const { sequencer, settled, type } = setup();
    for (let index = 0; index < 3; index++) type(key());
    sequencer.applied("T1", 1, 2);
    sequencer.onAck(pageAck(2, 4));
    sequencer.onAck({ t: "input-ack", tab: "T1", iseq: 3, mode: "dispatch" });
    expect(settled).toHaveLength(0);
    sequencer.applied("T1", 1, 5);
    expect(settled.map((ack) => [ack.iseq, ack.mode])).toEqual([
      [2, "page"],
      [3, "dispatch"],
    ]);
  });

  it("settles every ack the replay has reached, in order, and no later one", () => {
    const { sequencer, settled, type } = setup();
    for (let index = 0; index < 3; index++) type(key());
    sequencer.applied("T1", 1, 2);
    sequencer.onAck(pageAck(1, 3));
    sequencer.onAck(pageAck(2, 4));
    sequencer.onAck(pageAck(3, 9));
    sequencer.applied("T1", 1, 6);
    expect(settled.map((ack) => ack.iseq)).toEqual([1, 2]);
    sequencer.applied("T1", 1, 10);
    expect(settled.map((ack) => ack.iseq)).toEqual([1, 2, 3]);
  });

  it("settles as dispatch only when the page is replaced first, or is not the one in view", () => {
    const { sequencer, settled, setInView, type } = setup();
    type(key());
    sequencer.applied("T1", 1, 3);
    sequencer.onAck(pageAck(1, 3));
    expect(settled).toHaveLength(0);
    sequencer.applied("T1", 2, 1);
    expect(settled[0]).toMatchObject({ iseq: 1, mode: "dispatch" });
    type(key());
    sequencer.applied("T1", 1, 9);
    setInView(false);
    sequencer.onAck(pageAck(2, 3));
    expect(settled[1]).toMatchObject({ iseq: 2, mode: "dispatch", fenced: true });
  });

  it("says whether the page has answered the newest press, whatever was typed since", () => {
    const { sequencer, type } = setup();
    sequencer.applied("T1", 1, 9);
    type(key());
    expect(sequencer.pressOutstanding("T1")).toBe(false);
    type(press("down"));
    type(press("up"));
    type(key());
    sequencer.onAck(pageAck(2, 3));
    expect(sequencer.pressOutstanding("T1")).toBe(true);
    sequencer.onAck(pageAck(3, 3));
    expect(sequencer.pressOutstanding("T1")).toBe(false);
    expect(sequencer.outstanding("T1")).toBe(1);
    expect(sequencer.pressOutstanding("T2")).toBe(false);
  });
});
