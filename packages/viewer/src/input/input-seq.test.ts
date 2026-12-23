// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { InputAckMsg, SocketUp } from "@mirror/protocol";
import { createInputSequencer, type SettledAck } from "./input-seq";

const key = (tab = "T1"): SocketUp => ({
  t: "key",
  tab,
  kind: "down",
  key: "a",
  code: "KeyA",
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
  const sequencer = createInputSequencer({
    now: () => time,
    inView: () => inView,
  });
  const settled: SettledAck[] = [];
  sequencer.subscribe((ack) => settled.push(ack));
  return {
    sequencer,
    settled,
    advance: (ms: number) => (time += ms),
    setInView: (value: boolean) => (inView = value),
  };
}

describe("input sequence numbers", () => {
  it("stamps input that can change a field, and nothing else", () => {
    const { sequencer } = setup();
    expect(sequencer.stamp(key())).toMatchObject({ iseq: 1 });
    expect(sequencer.stamp({ t: "text", tab: "T1", insert: "x" })).toMatchObject({ iseq: 2 });
    expect(sequencer.stamp({ t: "value", tab: "T1", nodeId: 4, value: "x" })).toMatchObject({
      iseq: 3,
    });
    // Hovers, drags, wheel and scroll go unstamped: nothing is fenced or awaited for them.
    const scroll: SocketUp = { t: "scroll", tab: "T1", nodeId: 0, x: 0, y: 1 };
    expect(sequencer.stamp(scroll)).toBe(scroll);
    const hover: SocketUp = {
      t: "ptr",
      tab: "T1",
      kind: "move",
      nodeId: 1,
      rx: 0,
      ry: 0,
      vx: 1,
      vy: 1,
      buttons: 0,
      mods: 0,
    };
    expect(sequencer.stamp(hover)).toBe(hover);
    expect(sequencer.stamp({ ...hover, kind: "wheel" })).not.toHaveProperty("iseq");
    expect(sequencer.stamp({ ...hover, kind: "down", buttons: 1 })).toMatchObject({ iseq: 4 });
    expect(sequencer.stamp({ ...hover, kind: "up" })).toMatchObject({ iseq: 5 });
    // Per tab.
    expect(sequencer.stamp(key("T2"))).toMatchObject({ iseq: 1 });
    // Not input: unchanged.
    const nav: SocketUp = { t: "nav", tab: "T1", action: "reload" } as SocketUp;
    expect(sequencer.stamp(nav)).toBe(nav);
    expect(sequencer.lastStamped("T1")).toBe(5);
    expect(sequencer.outstanding("T1")).toBe(5);
  });

  it("numbers from 1 again on each connection", () => {
    const { sequencer } = setup();
    sequencer.stamp(key());
    sequencer.stamp(key());
    sequencer.reset();
    expect(sequencer.stamp(key())).toMatchObject({ iseq: 1 });
  });
});

describe("acknowledgements", () => {
  it("settles an ack only once the replay has applied its stream position", () => {
    const { sequencer, settled, advance } = setup();
    sequencer.stamp(key());
    sequencer.stamp(key());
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
    expect(sequencer.rtt()).toBe(40);
  });

  it("settles as dispatch only an ack of another epoch, or one the gateway could not fence", () => {
    const { sequencer, settled } = setup();
    for (let index = 0; index < 3; index++) sequencer.stamp(key());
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
    const { sequencer, settled } = setup();
    for (let index = 0; index < 3; index++) sequencer.stamp(key());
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
    const { sequencer, settled } = setup();
    for (let index = 0; index < 3; index++) sequencer.stamp(key());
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
    const { sequencer, settled, setInView } = setup();
    sequencer.stamp(key());
    sequencer.applied("T1", 1, 3);
    sequencer.onAck(pageAck(1, 3));
    expect(settled).toHaveLength(0);
    sequencer.applied("T1", 2, 1);
    expect(settled[0]).toMatchObject({ iseq: 1, mode: "dispatch" });
    sequencer.stamp(key());
    sequencer.applied("T1", 1, 9);
    setInView(false);
    sequencer.onAck(pageAck(2, 3));
    expect(settled[1]).toMatchObject({ iseq: 2, mode: "dispatch", fenced: true });
  });

  it("says whether the page has answered the newest press, whatever was typed since", () => {
    const { sequencer } = setup();
    const press = (kind: "down" | "up"): SocketUp => ({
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
    sequencer.applied("T1", 1, 9);
    sequencer.stamp(key());
    expect(sequencer.pressOutstanding("T1")).toBe(false);
    sequencer.stamp(press("down"));
    sequencer.stamp(press("up"));
    sequencer.stamp(key());
    sequencer.onAck(pageAck(2, 3));
    expect(sequencer.pressOutstanding("T1")).toBe(true);
    sequencer.onAck(pageAck(3, 3));
    expect(sequencer.pressOutstanding("T1")).toBe(false);
    expect(sequencer.outstanding("T1")).toBe(1);
    expect(sequencer.pressOutstanding("T2")).toBe(false);
  });

  it("gives up what is outstanding when the connection goes", () => {
    const { sequencer, settled } = setup();
    sequencer.stamp(key());
    sequencer.stamp(key());
    sequencer.applied("T1", 1, 3);
    sequencer.onAck(pageAck(1, 3));
    sequencer.reset();
    expect(settled.map((ack) => [ack.iseq, ack.mode])).toEqual([
      [1, "dispatch"],
      [2, "dispatch"],
    ]);
    // The replay catching up settles nothing more of the old connection.
    sequencer.applied("T1", 1, 9);
    expect(settled).toHaveLength(2);
    expect(sequencer.outstanding("T1")).toBe(0);
  });
});
