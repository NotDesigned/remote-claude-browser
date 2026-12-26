/**
 * Viewer tab strip.
 * (The gateway half is gateway/src/session/tabs.ts.)
 * Renders the tab list and forwards browser navigation actions.
 */
import type { Down, TabGroup, TabId, TabMeta, Up } from "@mirror/protocol";
import { Icon } from "../ui";

type ChromeState = Extract<Down, { t: "chrome" }>;
type TabNav = Extract<Up, { t: "nav" }>;

export interface TabStripProps {
  tabs: readonly TabMeta[];
  chromeByTab?: Readonly<Record<TabId, ChromeState | undefined>>;
  /** The configuration's browser has the Claude extension. */
  claude?: boolean;
  send(message: TabNav): void;
  onActivate(tab: TabId): void;
}

const NEW_TAB_URL = "https://claude.ai/";

/** What a temporary tab (and the inbox's button that opens one) is, for its tooltip. */
export const TEMPORARY_WINDOW_HINT =
  "临时窗口：使用当前浏览器配置的出口与指纹，但不带任何登录数据；关闭后连同 Cookie 一并丢弃";

/** What an asleep tab is, for its tooltip. */
export const ASLEEP_TAB_HINT = "已休眠：在后台久未查看，网页已关闭以节省内存；点开会重新载入";

/** What the Claude extension's panel is, for its tooltip. It stands beside the page it works on. */
const PANEL_HINT = "Claude 面板：操作它左边的那个标签页";

const GROUP_COLOURS: Record<TabGroup["color"], string> = {
  grey: "var(--group-grey)",
  blue: "var(--group-blue)",
  red: "var(--group-red)",
  yellow: "var(--group-yellow)",
  green: "var(--group-green)",
  pink: "var(--group-pink)",
  purple: "var(--group-purple)",
  cyan: "var(--group-cyan)",
  orange: "var(--group-orange)",
};
/** What the Claude extension puts in front of its group's title, and what that says. */
const GROUP_MARKS: [string, string][] = [
  ["⌛", "进行中"],
  ["🔔", "等你处理"],
  ["✅", "已完成"],
];

function readGroup({ id, title, color }: TabGroup) {
  const [mark = "", state] = GROUP_MARKS.find(([mark]) => title.startsWith(mark)) ?? [];
  return {
    label: `tab-group-${id}`,
    title,
    mark,
    state,
    name: title.slice(mark.length).trim(),
    colour: { "--group": GROUP_COLOURS[color] },
  };
}

/**
 * Of many tabs, or on a phone, the one that comes to the front may be out of sight, and the one in
 * front may get there as others come before it: a ref for each place is called again at the next.
 */
const bringInSight: ((tab: HTMLElement | null) => void)[] = [];
const inSightAt = (place: number) =>
  (bringInSight[place] ??= (tab) => tab?.scrollIntoView({ block: "nearest", inline: "nearest" }));

export function TabStrip({
  tabs,
  chromeByTab = {},
  claude = false,
  send,
  onActivate,
}: TabStripProps) {
  const activeTab = tabs.find((tab) => tab.active) ?? tabs[0];
  return (
    <nav id="tabstrip" aria-label="Browser tabs">
      <div className="tabstrip-tabs">
        <div role="tablist">
          {tabs.flatMap((tab, index) => {
            const chrome = chromeByTab[tab.id];
            const url = chrome?.url ?? tab.url;
            const loading = chrome?.loading ?? false;
            const label = tab.title || url || "新标签页";
            const temp = tab.temp === true;
            const asleep = tab.asleep === true;
            const hint = temp
              ? `${TEMPORARY_WINDOW_HINT}\n${url}`
              : asleep
                ? `${ASLEEP_TAB_HINT}\n${url}`
                : tab.panel
                  ? PANEL_HINT
                  : url;
            const group = tab.group && readGroup(tab.group);
            const shown = (
              <div
                className="browser-tab"
                data-active={tab.active || undefined}
                data-loading={loading || undefined}
                data-temp={temp || undefined}
                data-asleep={asleep || undefined}
                data-group={!!group || undefined}
                style={group?.colour}
                key={tab.id}
                ref={tab.active ? inSightAt(index) : undefined}
              >
                <button
                  className="tab-activate"
                  type="button"
                  role="tab"
                  aria-selected={tab.active}
                  aria-controls="mirror-host"
                  aria-label={temp ? `临时 ${label}` : asleep ? `已休眠 ${label}` : undefined}
                  aria-describedby={group?.label}
                  title={hint}
                  onClick={() => onActivate(tab.id)}
                >
                  {group?.mark && (
                    <span className="tab-mark" aria-hidden="true">
                      {group.mark}
                    </span>
                  )}
                  {loading && <span className="spinner" aria-label="Loading" title="网页加载中" />}
                  {tab.favicon === undefined ? (
                    <Icon name={tab.panel ? "panel" : "globe"} />
                  ) : (
                    <img
                      className="tab-favicon"
                      src={tab.favicon}
                      alt=""
                      onLoad={(event) => {
                        event.currentTarget.hidden = false;
                      }}
                      onError={(event) => {
                        // The asset proxy intentionally preserves upstream failures. Hide the
                        // browser's broken-image glyph when a site's icon cannot be fetched.
                        event.currentTarget.hidden = true;
                      }}
                    />
                  )}
                  {temp && (
                    <span className="badge dashed tab-temp-badge" aria-hidden="true">
                      临时
                    </span>
                  )}
                  <span className="tab-title">{label}</span>
                </button>
                <button
                  className="tab-close"
                  type="button"
                  aria-label={`Close ${label}`}
                  title={`关闭 ${label}`}
                  onClick={() => send({ t: "nav", tab: tab.id, action: "close" })}
                >
                  <Icon name="close" />
                </button>
              </div>
            );
            if (!group || tab.group?.id === tabs[index - 1]?.group?.id) return [shown];
            return [
              <span
                className="tab-group"
                data-group
                style={group.colour}
                title={group.title}
                key={group.label}
              >
                <span role="status" id={group.label}>
                  <span className="sr-only">标签页组</span>
                  <span className="tab-group-title">
                    {group.mark && <span aria-hidden="true">{group.mark}</span>}
                    {group.name}
                  </span>
                  {group.state && <span className="sr-only">{group.state}</span>}
                </span>
                <button
                  className="tab-close"
                  type="button"
                  aria-label={`取消标签页组 ${group.name}`}
                  title="取消标签页组：标签页留着，Claude 不再操作它们"
                  onClick={() => send({ t: "nav", tab: tab.id, action: "ungroup" })}
                >
                  <Icon name="close" />
                </button>
              </span>,
              shown,
            ];
          })}
        </div>
        <button
          id="new-tab"
          className="icon-btn"
          type="button"
          aria-label="New tab"
          title="新建标签页"
          onClick={() =>
            send({ t: "nav", tab: activeTab?.id ?? "", action: "newtab", url: NEW_TAB_URL })
          }
        >
          <Icon name="plus" />
        </button>
        <button
          id="new-temp-tab"
          className="icon-btn"
          type="button"
          aria-label="新建临时标签页"
          title={`新建临时标签页（${TEMPORARY_WINDOW_HINT}）`}
          onClick={() =>
            send({
              t: "nav",
              tab: activeTab?.id ?? "",
              action: "newtab",
              url: NEW_TAB_URL,
              temp: true,
            })
          }
        >
          <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 2.4" />
            <path d="M12 8.5v7M8.5 12h7" />
          </svg>
        </button>
        {claude && (
          <button
            id="claude-panel"
            className="icon-btn"
            type="button"
            aria-label="打开 Claude 面板"
            title="用 Claude 操作当前标签页"
            // Extensions do not run in temporary tabs, and the panel has none of its own.
            disabled={!activeTab || activeTab.temp || activeTab.panel}
            onClick={() => send({ t: "nav", tab: activeTab!.id, action: "claude" })}
          >
            <Icon name="panel" />
          </button>
        )}
      </div>
    </nav>
  );
}
