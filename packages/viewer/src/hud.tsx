/** Connection diagnostics, folded into the 「连接」 popover under 「诊断」. */
import type { LatencyBreakdown } from "./latency-probe";
import type { Down, TabId } from "@mirror/protocol";
import type { GatewayConnectionState } from "./ws";
import type { ResyncTabState } from "./resync";
import type { InputLabStats } from "./input/input-seq";

type Tab = Extract<Down, { t: "tabs" }>["tabs"][number];

export interface DiagnosticsProps {
  connection: GatewayConnectionState;
  rttMs: number | null;
  bufferMs: number;
  activeTab: TabId | null;
  tabs: readonly Tab[];
  modeByTab: Readonly<Record<TabId, "dom" | "px" | undefined>>;
  resyncByTab: Readonly<Record<TabId, ResyncTabState | undefined>>;
  speedBps: number | null;
  peakSpeedBps: number | null;
  frames?: FrameRates | null;
  /** Input-ack measurements; shown only with ?inputlab=1 in the address. */
  inputLab?: InputLabStats | null;
  /** Input to screen and its parts (latency-probe.ts); null before an input was answered. */
  latency?: LatencyBreakdown | null;
}

/** Pictures per second reaching each stage of the pixel view. */
export interface FrameRates {
  capture: number;
  encode: number;
  drop: number;
  display: number;
}

/** Network speeds in the unit people read them in, or a dash before the first measurement. */
export function formatSpeed(bytesPerSecond: number | null): string {
  if (bytesPerSecond === null) return "—";
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${Math.round(bytesPerSecond / 1024)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

/** Tabs that re-synchronised often lately; the popover warns about them outside 「诊断」. */
export function resyncStormTabs(
  resyncByTab: Readonly<Record<TabId, ResyncTabState | undefined>>,
): TabId[] {
  return Object.values(resyncByTab)
    .filter((state): state is ResyncTabState => state !== undefined && state.storm)
    .map((state) => state.tab);
}

export function Diagnostics({
  connection,
  rttMs,
  bufferMs,
  activeTab,
  tabs,
  modeByTab,
  resyncByTab,
  speedBps,
  peakSpeedBps,
  frames,
  inputLab,
  latency = null,
}: DiagnosticsProps) {
  const states = Object.values(resyncByTab).filter(
    (state): state is ResyncTabState => state !== undefined,
  );
  const stateByTab = new Map(states.map((state) => [state.tab, state]));
  const stormTabs = resyncStormTabs(resyncByTab);
  const totalResyncs = states.reduce((total, state) => total + state.totalResyncs, 0);
  const tabById = new Map(tabs.map((tab) => [tab.id, tab]));
  const tabIds = new Set<TabId>([
    ...tabs.map((tab) => tab.id),
    ...Object.keys(modeByTab),
    ...states.map((state) => state.tab),
  ]);
  const roundedRtt = rttMs === null ? null : Math.round(rttMs);
  const pixelMode = activeTab !== null && modeByTab[activeTab] === "px";
  const connectionLabel =
    connection === "open"
      ? "已连接"
      : connection === "connecting"
        ? "连接中…"
        : connection === "replaced"
          ? "已由另一页面接管"
          : connection === "ended"
            ? "会话已结束"
            : "正在重新连接…";

  return (
    <details
      id="resync-hud"
      class="status-diagnostics"
      data-connection={connection}
      data-resync-storm={stormTabs.length > 0 ? "true" : "false"}
      data-resync-storm-tabs={stormTabs.join(",")}
      data-resync-total={String(totalResyncs)}
      data-rtt-ms={roundedRtt === null ? "" : String(roundedRtt)}
    >
      <summary>
        <span>诊断</span>
        {stormTabs.length > 0 && <strong class="status-storm-pill">同步较多</strong>}
        <svg
          class="status-chevron"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
        >
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <dl class="status-diagnostics-metrics">
        <div>
          <dt>连接状态</dt>
          <dd>{connectionLabel}</dd>
        </div>
        <div title="网络往返延迟（RTT），不包含页面处理、回放缓冲和图像绘制耗时">
          <dt>网络往返 RTT</dt>
          <dd>{roundedRtt === null ? "测量中…" : `${roundedRtt} ms`}</dd>
        </div>
        <div title="从输入到远程页面的反应在这里显示出来，最近几次输入的中位数">
          <dt>全链路</dt>
          <dd>{latency === null ? "输入后显示" : `${latency.total} ms（${latency.count} 次）`}</dd>
        </div>
        {latency && (
          <>
            <div
              title={
                pixelMode
                  ? "页面做出反应、画面被截取和编码（全链路减去网络往返和本地解码显示）"
                  : "网关把输入交给 Chrome，到页面发生变化"
              }
            >
              <dt>{pixelMode ? "· 页面反应 + 截屏 + 编码" : "· 服务端执行 + 页面反应"}</dt>
              <dd>{latency.page === null ? "—" : `${latency.page} ms`}</dd>
            </div>
            {!pixelMode && (
              <div title="页面变化被录制、经网关处理到发出">
                <dt>· 录制 + 网关</dt>
                <dd>{latency.record === null ? "—" : `${latency.record} ms`}</dd>
              </div>
            )}
            <div title="网络往返：上行和下行各约一半">
              <dt>· 网络往返</dt>
              <dd>{latency.network === null ? "—" : `${latency.network} ms`}</dd>
            </div>
            <div title={pixelMode ? "收到画面到解码并画出来" : "收到变化到本地回放把它显示出来"}>
              <dt>{pixelMode ? "· 解码 + 显示" : "· 本地回放"}</dt>
              <dd>{`${latency.replay} ms`}</dd>
            </div>
          </>
        )}
        <div>
          <dt>DOM 回放缓冲</dt>
          <dd>{pixelMode ? "图像模式不使用" : `${Math.round(bufferMs)} ms`}</dd>
        </div>
        <div>
          <dt>当前速度</dt>
          <dd>{speedBps === null ? "测量中…" : formatSpeed(speedBps)}</dd>
        </div>
        <div>
          <dt>最高速度</dt>
          <dd>{formatSpeed(peakSpeedBps)}</dd>
        </div>
        {pixelMode && frames && (
          <>
            <div>
              <dt>显示帧率</dt>
              <dd>{frames.display} fps</dd>
            </div>
            <div>
              <dt>采集帧率</dt>
              <dd>{frames.capture} fps</dd>
            </div>
            <div>
              <dt>编码帧率</dt>
              <dd>{frames.encode} fps</dd>
            </div>
            <div>
              <dt>丢弃帧率</dt>
              <dd>{frames.drop} fps</dd>
            </div>
          </>
        )}
        <div>
          <dt>页面重新同步</dt>
          <dd>{totalResyncs} 次</dd>
        </div>
        {inputLab && (
          <>
            <div title="从发出输入到远程页面确认、且本地回放已跟上的时间">
              <dt>输入确认 p50 / p95</dt>
              <dd data-inputlab="rtt">
                {inputLab.ackRttP50 === null
                  ? "—"
                  : `${inputLab.ackRttP50} / ${inputLab.ackRttP95} ms`}
              </dd>
            </div>
            <div title="最后一次确认时，远程输入框和本地回放的校验值是否一致">
              <dt>校验一致 / 不一致</dt>
              <dd data-inputlab="hash">
                {inputLab.hashMatchAtFinal} / {inputLab.hashMismatchAtFinal}
              </dd>
            </div>
            <div title="旧逻辑在还有输入未确认时就结束了等待（会把旧文字写回）">
              <dt>未确认即超时</dt>
              <dd data-inputlab="decay">{inputLab.decayWhileOutstanding} 次</dd>
            </div>
            <div title="远程页面没有回报内容、只确认已发出的次数">
              <dt>仅确认已发出</dt>
              <dd data-inputlab="dispatch">{inputLab.dispatchOnlyAcks} 次</dd>
            </div>
          </>
        )}
      </dl>

      <div class="status-diagnostics-tabs">
        <h3>页面状态</h3>
        {tabIds.size === 0 ? (
          <p>等待网页加载…</p>
        ) : (
          <ul>
            {[...tabIds].map((tabId) => {
              const tab = tabById.get(tabId);
              const resync = stateByTab.get(tabId);
              return (
                <li key={tabId} data-active={tabId === activeTab ? "true" : "false"}>
                  <span class="status-tab-title" title={tab?.url ?? tabId}>
                    {tab?.title || tabId}
                  </span>
                  <span class="status-tab-mode" data-mode={modeByTab[tabId] ?? "dom"}>
                    {modeByTab[tabId] === "px" ? "图像" : "文字 DOM"}
                  </span>
                  <span class="status-tab-resyncs">{resync?.totalResyncs ?? 0} 次同步</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </details>
  );
}
