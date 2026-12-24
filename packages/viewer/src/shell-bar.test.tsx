// @vitest-environment node
import type { ComponentChildren, VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import { describeConnection } from "./connection-status";
import { Diagnostics, type DiagnosticsProps } from "./hud";
import { ConnectionDetails, type ConnectionDetailsProps } from "./shell-bar";

type TestVNode = VNode<Record<string, unknown>>;

function descendants(root: VNode): TestVNode[] {
  const result: TestVNode[] = [];
  const visit = (value: ComponentChildren): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
    } else if (value !== null && typeof value === "object" && "props" in value) {
      const node = value as TestVNode;
      result.push(node);
      visit(node.props.children as ComponentChildren);
    }
  };
  visit(root.props.children as ComponentChildren);
  return result;
}

function textContent(value: ComponentChildren): string {
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (value === null || value === undefined || typeof value === "boolean") return "";
  if (typeof value === "object" && "props" in value) {
    return textContent((value as TestVNode).props.children as ComponentChildren);
  }
  return String(value);
}

const ready = { clientPhase: "ready", inputUnsynced: false, inputReady: true } as const;
const status = (change: Partial<Parameters<typeof describeConnection>[0]> = {}) =>
  describeConnection({ ...ready, connection: "open", ...change });

const diagnostics: DiagnosticsProps = {
  connection: "open",
  rttMs: 42,
  activeTab: "tab-a",
  tabs: [],
  modeByTab: {},
  resyncByTab: {
    "tab-a": {
      tab: "tab-a",
      totalResyncs: 5,
      recentResyncs: 4,
      pending: false,
      backoffMs: 0,
      storm: true,
    },
  },
  peakSpeedBps: 4096,
};

const details = (change: Partial<ConnectionDetailsProps> = {}) => {
  const tree = ConnectionDetails({
    status: status(),
    warning: null,
    clock: null,
    rttMs: 42.4,
    speedBps: 2048,
    frameRate: null,
    ...change,
  });
  return { tree, text: textContent(tree), nodes: descendants(tree) };
};
const buttons = (nodes: TestVNode[]) =>
  nodes.filter((node) => node.type === "button").map((node) => textContent(node));

describe("connection status", () => {
  it("names each state with its reason", () => {
    expect(status()).toMatchObject({ kind: "connected", text: "已连接", tone: "ok" });
    expect(status({ inputReady: false })).toMatchObject({ text: "同步中", tone: "busy" });
    expect(status({ inputUnsynced: true })).toEqual({
      kind: "input-unsynced",
      text: "输入未同步",
      tone: "bad",
      reason:
        "远程页面没有接受你在下拉框、数字或日期这类控件里设置的值，在这个控件里按回车暂时不会发送；会自动重试，也可以点「重新同步」。",
    });
    expect(status({ connection: "connecting" })).toMatchObject({ text: "连接中", tone: "busy" });
    expect(status({ connection: "closed" })).toMatchObject({
      kind: "reconnecting",
      text: "重新连接中",
      tone: "busy",
    });
    expect(status({ clientPhase: "starting" })).toMatchObject({ text: "连接中", tone: "busy" });
    expect(status({ clientPhase: "replaced" }).text).toBe("已由另一页面接管");
    expect(status({ clientPhase: "closed" }).text).toBe("已结束");
    expect(status({ clientPhase: "ending" }).text).toBe("结束中");
    expect(status({ clientPhase: "error" })).toMatchObject({ text: "未连接", tone: "bad" });
    for (const phase of ["replaced", "closed", "ending", "error", "starting"] as const)
      expect(status({ clientPhase: phase }).reason).not.toBe("");
  });

  it("says that a restart is one, until there is a connection again", () => {
    expect(status({ connection: "closed", away: "restarting" }).text).toBe("服务器重启中");
    expect(status({ connection: "open", away: "restarting" }).kind).toBe("connected");
  });

  it("says that the session is being woken up", () => {
    expect(status({ connection: "closed", away: "asleep" })).toMatchObject({
      text: "唤醒中",
      tone: "busy",
    });
  });

  it("says that typing was given up, until the connection is lost again", () => {
    const lost = status({ inputLost: true, inputReady: false });
    expect(lost).toMatchObject({ kind: "input-lost", text: "输入未同步", tone: "bad" });
    expect(lost.reason).toContain("断开太久");
    // Nothing is left to send again.
    expect(buttons(details({ status: lost, onResyncInput: () => {} }).nodes)).toEqual([]);
    expect(status({ connection: "closed", inputLost: true }).kind).toBe("reconnecting");
  });

  it("puts a lost connection ahead of an unsynchronised input", () => {
    expect(status({ connection: "closed", inputUnsynced: true }).kind).toBe("reconnecting");
  });
});

describe("the 「连接」 popover", () => {
  it("says the state, latency and speed, and leaves frame rate out of the page view", () => {
    const { text, nodes } = details();
    expect(text).toContain("已连接");
    expect(text).toContain("页面已同步");
    expect(text).toContain("网络往返42 ms");
    expect(text).toContain("全链路—");
    expect(text).toContain("速度2 KB/s");
    expect(text).not.toContain("帧率");
    expect(buttons(nodes)).toEqual([]);
  });

  it("shows the full-chain latency once an input was answered", () => {
    expect(details({ chainMs: 180 }).text).toContain("全链路180 ms");
  });

  it("shows the frame rate when there is one", () => {
    expect(details({ frameRate: 24 }).text).toContain("帧率24 fps");
  });

  it("offers 「重新同步」 only while input is unsynchronised and the app can resync", () => {
    const onResyncInput = vi.fn();
    const unsynced = status({ inputUnsynced: true });
    expect(buttons(details({ status: unsynced }).nodes)).toEqual([]);
    const { nodes, text } = details({ status: unsynced, onResyncInput });
    expect(text).toContain("回车暂时不会发送");
    expect(buttons(nodes)).toEqual(["重新同步"]);
    (nodes.find((node) => node.type === "button")!.props.onClick as () => void)();
    expect(onResyncInput).toHaveBeenCalledOnce();
    expect(buttons(details({ onResyncInput }).nodes)).toEqual([]);
  });

  it("offers 「重新连接」 only while the connection is down", () => {
    const onReconnect = vi.fn();
    expect(buttons(details({ onReconnect }).nodes)).toEqual([]);
    for (const connection of ["closed", "connecting"] as const) {
      const { nodes, text } = details({ status: status({ connection }), onReconnect });
      expect(buttons(nodes)).toEqual(["重新连接"]);
      // Numbers from before the drop would mislead.
      expect(text).not.toContain("延迟");
    }
    expect(
      buttons(details({ status: status({ clientPhase: "replaced" }), onReconnect }).nodes),
    ).toEqual([]);
  });

  it("shows the resource warning and the resync storm, but no server-wide numbers", () => {
    const { text } = details({
      warning: "服务器内存紧张，新建会话可能失败；已打开的会话不受影响。",
      diagnostics,
    });
    expect(text).toContain("服务器内存紧张");
    expect(text).toContain("近期有 1 个页面频繁重新同步");
    for (const gone of ["在线设备", "会话数", "CPU", "整机内存", "服务内存"])
      expect(text).not.toContain(gone);
  });

  it("puts the exit's place, local time and zone on separate lines under 「出口」", () => {
    const { nodes } = details({
      profileName: "工作",
      clock: {
        label: "Los Angeles · 08:47",
        title: "",
        place: "Los Angeles，United States",
        dateTime: "2026-11-25 周三 08:47",
        zone: "America/Los_Angeles（GMT-8）",
      },
    });
    const exit = nodes.find((node) => node.props["aria-label"] === "出口")!;
    expect(textContent(descendants(exit).find((node) => node.type === "h3")!)).toBe("出口工作");
    const rows = descendants(exit)
      .filter((node) => node.type === "div")
      .map((node) => textContent(node));
    expect(rows).toEqual([
      "位置Los Angeles，United States",
      "当地时间2026-11-25 周三 08:47",
      "时区America/Los_Angeles（GMT-8）",
    ]);
  });

  it("folds the diagnostics into a closed 「诊断」 section", () => {
    const { nodes } = details({ diagnostics });
    const section = nodes.find((node) => (node.type as unknown) === Diagnostics);
    expect(section?.props).toMatchObject({ rttMs: 42 });
    expect(Diagnostics(diagnostics).props.open).toBeUndefined();
    expect(details().nodes.some((node) => (node.type as unknown) === Diagnostics)).toBe(false);
  });
});
