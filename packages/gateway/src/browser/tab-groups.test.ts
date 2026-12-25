import vm from "node:vm";
import type { TabGroup } from "@mirror/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPasskeyChannel, PASSKEY_WORKER } from "../passkey/channel";
import { TAB_GROUPS_WORKER, type TabGroups } from "./tab-groups";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

/** A browser with tabs and the gateway's worker in it, and what the gateway heard of its groups. */
function fakeBrowser() {
  type Listener = (...args: unknown[]) => void;
  const tabs: { id: number; groupId: number }[] = [];
  const groups = new Map<number, TabGroup & { windowId: number }>();
  let listeners: Record<string, Listener> = {};
  let context = vm.createContext({});
  let hung = false;
  const load = () => {
    hung = false;
    listeners = {};
    const event = (name: string) => ({
      addListener: (listener: Listener) => (listeners[name] = listener),
    });
    const asked = ["onIsUvpaaRequest", "onCreateRequest", "onGetRequest", "onRequestCanceled"];
    context = vm.createContext({
      setTimeout,
      chrome: {
        webAuthenticationProxy: {
          ...Object.fromEntries(asked.map((name) => [name, event(name)])),
          attach: async () => {},
        },
        debugger: {
          getTargets: async () => [
            { id: "worker" },
            ...tabs.map(({ id }) => ({ id: `page-${id}`, tabId: id })),
          ],
        },
        tabs: {
          query: async () => tabs.map((tab) => ({ ...tab })),
          onCreated: event("created"),
          onMoved: event("moved"),
          onUpdated: event("updated"),
        },
        tabGroups: {
          query: async () => [...groups.values()],
          onUpdated: event("group"),
          onRemoved: event("removed"),
        },
      },
    });
    vm.runInContext(PASSKEY_WORKER + TAB_GROUPS_WORKER, context);
  };
  load();
  const heard: [string, string, string][][] = [];
  openPasskeyChannel(
    {
      async send(_session, _method, params) {
        if (hung) return new Promise(() => {});
        const value = (await vm.runInContext(params!.expression as string, context)) as unknown;
        return { result: { value: value && JSON.parse(JSON.stringify(value)) } };
      },
    },
    { attach: async () => "session", reload: async () => load() },
    { event: () => {}, lost: () => {} },
    (now: TabGroups) => heard.push([...now].map(([tab, { title, color }]) => [tab, title, color])),
  );
  return {
    heard,
    open(id: number, groupId = -1, index = tabs.length) {
      tabs.splice(index, 0, { id, groupId });
      listeners.created!({ id });
    },
    /** As Chrome tells of it: another tab, the title or the colour of a group. */
    group(ids: number[], groupId: number, title = "", color: TabGroup["color"] = "grey") {
      const old = new Set(tabs.map((tab) => tab.groupId));
      for (const tab of tabs) {
        if (!ids.includes(tab.id) || tab.groupId === groupId) continue;
        tab.groupId = groupId;
        listeners.updated!(tab.id, { groupId });
      }
      if (groupId !== -1) {
        groups.set(groupId, { id: groupId, title, color, windowId: 1 });
        listeners.group!();
      }
      for (const id of old)
        if (!tabs.some((tab) => tab.groupId === id) && groups.delete(id)) listeners.removed!();
    },
    move(id: number, index: number) {
      const [tab] = tabs.splice(
        tabs.findIndex((other) => other.id === id),
        1,
      );
      tabs.splice(index, 0, tab!);
      listeners.moved!(id);
    },
    load: () => listeners.updated!(1, { status: "loading", title: "Shop" }),
    crash: () => (hung = true),
  };
}

it("tells which tab is in which group, in the browser's order, as that changes", async () => {
  const { heard, open, group, move, load } = fakeBrowser();
  for (const id of [1, 2, 3]) open(id);
  load();
  await settle();
  // A browser without groups has nothing to tell.
  expect(heard).toEqual([]);

  group([3], 7);
  group([3], 7, "⌛Claude", "orange");
  await settle();
  expect(heard.at(-1)).toEqual([["page-3", "⌛Claude", "orange"]]);
  group([1], 7, "Claude", "orange");
  await settle();
  expect(heard.at(-1)).toEqual([
    ["page-1", "Claude", "orange"],
    ["page-3", "Claude", "orange"],
  ]);
  // A page of the group opens another one.
  open(4, 7, 1);
  move(3, 0);
  await settle();
  expect(heard.at(-1)!.map(([tab]) => tab)).toEqual(["page-3", "page-1", "page-4"]);
  group([1, 4], -1);
  await settle();
  expect(heard.at(-1)).toEqual([["page-3", "Claude", "orange"]]);

  const before = heard.length;
  load();
  open(5);
  await settle();
  expect(heard).toHaveLength(before);
  group([3], -1);
  await settle();
  expect(heard.at(-1)).toEqual([]);
});

it("forgets them while its worker is lost, and has them again from the next one", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { heard, open, group, crash } = fakeBrowser();
  open(1);
  open(2);
  group([1], 7, "Claude", "orange");
  group([2], 8, "Claude (MCP)", "yellow");
  await settle();
  expect(heard.at(-1)).toHaveLength(2);
  crash();
  // Nobody hears that this one has ended.
  group([2], -1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(heard.at(-1)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(heard.at(-1)).toEqual([["page-1", "Claude", "orange"]]);
});
