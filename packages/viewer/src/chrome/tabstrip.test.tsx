// @vitest-environment node
import type { ComponentChildren, VNode } from "preact";
import type { Down, TabGroup, Up } from "@mirror/protocol";
import { describe, expect, it, vi } from "vitest";
import { TabStrip } from "./tabstrip";

type TestVNode = VNode<Record<string, unknown>>;

function children(node: VNode): TestVNode[] {
  const result: TestVNode[] = [];
  const visit = (value: ComponentChildren): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
    } else if (value !== null && typeof value === "object" && "props" in value) {
      const vnode = value as TestVNode;
      result.push(vnode);
      visit(vnode.props.children as ComponentChildren);
    }
  };
  visit(node.props.children as ComponentChildren);
  return result;
}

describe("P2 viewer tab strip", () => {
  it("renders tabs, proxied favicons, active/loading state, and emits lifecycle actions", () => {
    const tabs: Extract<Down, { t: "tabs" }>["tabs"] = [
      {
        id: "tab-a",
        title: "First",
        url: "https://first.example/old",
        favicon: "/s/session/a/proxied-a",
        active: false,
      },
      {
        id: "tab-b",
        title: "Second",
        url: "https://second.example/old",
        favicon: "/s/session/a/proxied-b",
        active: true,
      },
    ];
    const sent: Up[] = [];
    const activated = vi.fn();
    const tree = TabStrip({
      tabs,
      chromeByTab: {
        "tab-b": {
          t: "chrome",
          tab: "tab-b",
          url: "https://second.example/current",
          loading: true,
          canBack: true,
          canFwd: false,
        },
      },
      send: (message) => sent.push(message),
      onActivate: activated,
    });
    const descendants = children(tree);
    const renderedTabs = descendants.filter((node) => node.props.role === "tab");
    const images = descendants.filter((node) => node.type === "img");
    const tabContainers = descendants.filter((node) => node.props.className === "browser-tab");

    expect(renderedTabs).toHaveLength(2);
    expect(images.map((node) => node.props.src)).toEqual([
      "/s/session/a/proxied-a",
      "/s/session/a/proxied-b",
    ]);
    const failedImage = { hidden: false };
    (images[0]?.props.onError as (event: { currentTarget: { hidden: boolean } }) => void)({
      currentTarget: failedImage,
    });
    expect(failedImage.hidden).toBe(true);
    (images[0]?.props.onLoad as (event: { currentTarget: { hidden: boolean } }) => void)({
      currentTarget: failedImage,
    });
    expect(failedImage.hidden).toBe(false);
    expect(renderedTabs.map((node) => node.props["aria-selected"])).toEqual([false, true]);
    expect(renderedTabs[1]?.props.title).toBe("https://second.example/current");
    expect(tabContainers[1]?.props["data-loading"]).toBe(true);

    (renderedTabs[0]?.props.onClick as () => void)();
    const close = descendants.find(
      (node) => node.props.className === "tab-close" && node.props["aria-label"] === "Close First",
    );
    (close?.props.onClick as () => void)();
    const newTab = descendants.find((node) => node.props.id === "new-tab");
    (newTab?.props.onClick as () => void)();

    expect(activated).toHaveBeenCalledWith("tab-a");
    expect(sent).toEqual([
      { t: "nav", tab: "tab-a", action: "close" },
      { t: "nav", tab: "tab-b", action: "newtab", url: "https://claude.ai/" },
    ]);
  });

  it("marks a temporary tab with a badge, a dashed style and a tooltip saying what it is", () => {
    const tabs: Extract<Down, { t: "tabs" }>["tabs"] = [
      { id: "own", title: "Claude", url: "https://claude.ai/new", active: false },
      { id: "temp", title: "", url: "https://claude.ai/magic-link", active: true, temp: true },
    ];
    const tree = TabStrip({ tabs, send: vi.fn(), onActivate: vi.fn() });
    const descendants = children(tree);
    const containers = descendants.filter((node) => node.props.className === "browser-tab");
    expect(containers.map((node) => node.props["data-temp"])).toEqual([undefined, true]);
    const badges = descendants.filter((node) => node.props.children === "临时");
    expect(badges).toHaveLength(1);
    expect(badges[0]?.props.className).toContain("dashed");
    const [own, temp] = descendants.filter((node) => node.props.role === "tab");
    expect(own?.props.title).toBe("https://claude.ai/new");
    expect(temp?.props.title).toContain("不带任何登录数据");
    expect(temp?.props.title).toContain("关闭后");
    expect(temp?.props.title).toContain("https://claude.ai/magic-link");
    expect(temp?.props["aria-label"]).toBe("临时 https://claude.ai/magic-link");
  });

  it("dims an asleep tab and says in its tooltip that opening it reloads the page", () => {
    const onActivate = vi.fn();
    const tabs: Extract<Down, { t: "tabs" }>["tabs"] = [
      { id: "shown", title: "Claude", url: "https://claude.ai/new", active: true },
      {
        id: "rested",
        title: "Old chat",
        url: "https://claude.ai/chat/1",
        active: false,
        asleep: true,
      },
    ];
    const descendants = children(TabStrip({ tabs, send: vi.fn(), onActivate }));
    const containers = descendants.filter((node) => node.props.className === "browser-tab");
    expect(containers.map((node) => node.props["data-asleep"])).toEqual([undefined, true]);
    const [, rested] = descendants.filter((node) => node.props.role === "tab");
    expect(rested?.props.title).toContain("已休眠");
    expect(rested?.props.title).toContain("https://claude.ai/chat/1");
    expect(rested?.props["aria-label"]).toBe("已休眠 Old chat");
    (rested?.props.onClick as () => void)();
    expect(onActivate).toHaveBeenCalledWith("rested");
  });

  it("puts a group's title before its tabs, and says each tab's group and how Claude gets on", () => {
    const tab = (id: string, group?: TabGroup) => ({
      id,
      title: id,
      url: "https://shop.example/",
      active: id === "work",
      ...(group ? { group } : {}),
    });
    const claude: TabGroup = { id: 7, title: "🔔Claude", color: "orange" };
    const other: TabGroup = { id: 8, title: "Claude (MCP)", color: "yellow" };
    const send = vi.fn();
    const strip = TabStrip({
      tabs: [
        tab("mail"),
        tab("shop", claude),
        tab("work", claude),
        tab("code", other),
        tab("news"),
      ],
      send,
      onActivate: vi.fn(),
    });
    const labels = new Map(
      children(strip).flatMap((node) =>
        node.props.role === "status" ? [[node.props.id, node]] : [],
      ),
    );
    const shown = children(strip).filter(
      ({ props }) => labels.has(props.id) || props.role === "tab",
    );
    expect(shown.map(({ props }) => props["aria-describedby"] ?? props.id)).toEqual([
      undefined,
      "tab-group-7",
      "tab-group-7",
      "tab-group-7",
      "tab-group-8",
      "tab-group-8",
      undefined,
    ]);
    /** What a screen reader hears of it beside its name, in place of the mark. */
    const heard = (id: string) =>
      children(labels.get(id)!).flatMap(({ props }) =>
        props.className === "sr-only" ? [props.children] : [],
      );
    expect(heard("tab-group-7")).toEqual(["标签页组", "等你处理"]);
    expect(heard("tab-group-8")).toEqual(["标签页组"]);
    const [group] = children(strip).filter(({ props }) => props.className === "tab-group");
    expect(group!.props).toMatchObject({
      title: "🔔Claude",
      style: { "--group": "var(--group-orange)" },
    });
    const end = children(group!).find(({ props }) => props["aria-label"] === "取消标签页组 Claude");
    (end!.props.onClick as () => void)();
    expect(send).toHaveBeenCalledWith({ t: "nav", tab: "shop", action: "ungroup" });
  });

  it("brings the tab in front in sight as it gets there, and as others come before it", () => {
    const tab = (id: string) => ({ id, title: id, url: "https://a.example/", active: id === "a" });
    const refs = (...ids: string[]) =>
      children(TabStrip({ tabs: ids.map(tab), send: vi.fn(), onActivate: vi.fn() }))
        .filter((node) => node.props.className === "browser-tab")
        .map((node) => node.ref);
    // Preact calls a ref when an element comes, and when it has another one than before.
    const [alone] = refs("a");
    expect(refs("a", "b")).toEqual([alone, undefined]);
    const [, moved] = refs("b", "a");
    expect(moved).not.toBe(alone);
    const scrollIntoView = vi.fn();
    (moved as (element: unknown) => void)({ scrollIntoView });
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });

  it("opens a new temporary tab from its own small button", () => {
    const sent: Up[] = [];
    const tree = TabStrip({
      tabs: [{ id: "own", title: "Claude", url: "https://claude.ai/new", active: true }],
      send: (message) => sent.push(message),
      onActivate: vi.fn(),
    });
    const button = children(tree).find((node) => node.props.id === "new-temp-tab");
    expect(button?.props["aria-label"]).toBe("新建临时标签页");
    (button?.props.onClick as () => void)();
    expect(sent).toEqual([
      { t: "nav", tab: "own", action: "newtab", url: "https://claude.ai/", temp: true },
    ]);
  });

  it("asks for Claude's panel of the tab in front, where the configuration has it", () => {
    const sent: Up[] = [];
    const tab = { id: "own", title: "Shop", url: "https://shop.example/", active: true };
    const button = (tabs: Extract<Down, { t: "tabs" }>["tabs"], claude?: boolean) =>
      children(
        TabStrip({ tabs, claude, send: (message) => sent.push(message), onActivate: vi.fn() }),
      ).find((node) => node.props.id === "claude-panel");
    expect(button([tab])).toBeUndefined();
    expect(button([tab], true)?.props.disabled).toBeFalsy();
    (button([tab], true)?.props.onClick as () => void)();
    expect(sent).toEqual([{ t: "nav", tab: "own", action: "claude" }]);
    // Extensions do not run in a temporary tab, and the panel works on another tab.
    for (const other of [[{ ...tab, temp: true }], [{ ...tab, panel: true }], []])
      expect(button(other, true)?.props.disabled).toBe(true);
  });

  it("keeps New tab enabled and sends newtab when there are no tabs", () => {
    const sent: Up[] = [];
    const tree = TabStrip({ tabs: [], send: (message) => sent.push(message), onActivate: vi.fn() });
    const newTab = children(tree).find((node) => node.props.id === "new-tab");

    expect(newTab?.props.disabled).toBeUndefined();
    (newTab?.props.onClick as () => void)();

    expect(sent).toEqual([{ t: "nav", tab: "", action: "newtab", url: "https://claude.ai/" }]);
  });
});
