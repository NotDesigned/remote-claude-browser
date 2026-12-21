/**
 * Viewer tab strip.
 * (The gateway half is gateway/src/session/tabs.ts.)
 * Renders the tab list and forwards browser navigation actions.
 */
import type { Down, TabId, TabMeta, Up } from "@mirror/protocol";

type ChromeState = Extract<Down, { t: "chrome" }>;
type TabNav = Extract<Up, { t: "nav" }>;

export interface TabStripProps {
  tabs: readonly TabMeta[];
  chromeByTab?: Readonly<Record<TabId, ChromeState | undefined>>;
  send(message: TabNav): void;
  onActivate(tab: TabId): void;
}

const NEW_TAB_URL = "https://claude.ai/";

/** What a temporary tab (and the inbox's button that opens one) is, for its tooltip. */
export const TEMPORARY_WINDOW_HINT =
  "临时窗口：使用当前浏览器配置的出口与指纹，但不带任何登录数据；关闭后连同 Cookie 一并丢弃";

/** What an asleep tab is, for its tooltip. */
export const ASLEEP_TAB_HINT = "已休眠：在后台久未查看，网页已关闭以节省内存；点开会重新载入";

export function TabStrip({ tabs, chromeByTab = {}, send, onActivate }: TabStripProps) {
  const activeTab = tabs.find((tab) => tab.active) ?? tabs[0];
  return (
    <nav id="tabstrip" aria-label="Browser tabs">
      <div className="tabstrip-tabs">
        <div role="tablist">
          {tabs.map((tab) => {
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
                : url;
            return (
              <div
                className="browser-tab"
                data-active={tab.active || undefined}
                data-loading={loading || undefined}
                data-temp={temp || undefined}
                data-asleep={asleep || undefined}
                key={tab.id}
              >
                <button
                  className="tab-activate"
                  type="button"
                  role="tab"
                  aria-selected={tab.active}
                  aria-controls="mirror-host"
                  aria-label={temp ? `临时 ${label}` : asleep ? `已休眠 ${label}` : undefined}
                  title={hint}
                  onClick={() => onActivate(tab.id)}
                >
                  {tab.favicon === undefined ? (
                    <span className="tab-favicon-placeholder" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" focusable="false">
                        <circle cx="12" cy="12" r="9" />
                        <path d="M3 12h18M12 3c4 4 4 14 0 18-4-4-4-14 0-18Z" />
                      </svg>
                    </span>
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
                    <span className="tab-temp-badge" aria-hidden="true">
                      临时
                    </span>
                  )}
                  <span className="tab-title">{label}</span>
                  <span
                    className="tab-loading"
                    aria-label={loading ? "Loading" : undefined}
                    title="网页加载中"
                  />
                </button>
                <button
                  className="tab-close"
                  type="button"
                  aria-label={`Close ${label}`}
                  title={`关闭 ${label}`}
                  onClick={() => send({ t: "nav", tab: tab.id, action: "close" })}
                >
                  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
                    <path d="m7 7 10 10M17 7 7 17" />
                  </svg>
                </button>
              </div>
            );
          })}
        </div>
        <button
          id="new-tab"
          type="button"
          aria-label="New tab"
          title="新建标签页"
          onClick={() =>
            send({ t: "nav", tab: activeTab?.id ?? "", action: "newtab", url: NEW_TAB_URL })
          }
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        <button
          id="new-temp-tab"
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
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
            <rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 2.4" />
            <path d="M12 8.5v7M8.5 12h7" />
          </svg>
        </button>
      </div>
    </nav>
  );
}
