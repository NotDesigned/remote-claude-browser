/**
 * The unified page's single top bar: view switch (页面 / 画面), the browser's tabs when it is
 * showing, the time where the remote browser is, the connection status pill (which opens the
 * 「连接」 popover) and the ⋯ menu: the workbench's pages, the settings, and the account.
 */
import {
  MenuIcon,
  WorkspaceAccount,
  WorkspaceNav,
  type WorkspaceMenuProps,
} from "./workspace-menu";
import type { PxQuality } from "@mirror/protocol";
import { Diagnostics, formatSpeed, resyncStormTabs, type DiagnosticsProps } from "./hud";
import type { ComponentChildren } from "preact";
import { dismissOnOutsideOrEscape } from "./outside-press";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { SERVER_STATUS_STALE_MS, type ReceivedServerStatus } from "./server-status";
import {
  formatStatusClock,
  msToNextMinute,
  remoteClockNow,
  type RemoteClockText,
} from "./remote-clock";
import type { ViewMode } from "./client-session";
import type { ConnectionStatus } from "./connection-status";
import { NotificationMenuSection } from "./notifications/notify-ui";
import type { NotificationsControl } from "./notifications/use-notifications";
import type { ThemePreference } from "./app/use-theme";

export type LinkTarget = "inside" | "device";

export interface ShellBarProps {
  viewMode: ViewMode;
  onViewMode(mode: ViewMode): void;
  /** False when the shared browser cannot start another pixel stream. */
  pixelAvailable: boolean;
  status: ConnectionStatus;
  /** The browser's tabs, between the view switch and the status. */
  children?: ComponentChildren;
  theme: ThemePreference;
  onTheme(theme: ThemePreference): void;
  linkTarget: LinkTarget;
  onLinkTarget(target: LinkTarget): void;
  pxQuality: PxQuality;
  onPxQuality(quality: PxQuality): void;
  serverStatus: ReceivedServerStatus | null;
  rttMs: number | null;
  /** Input to the page's answer on screen; null before any input was answered. */
  chainMs?: number | null;
  speedBps: number | null;
  /** Only in the pixel view, where it means something. */
  frameRate: number | null;
  /** The numbers behind 「诊断」; absent until a session is running. */
  diagnostics?: DiagnosticsProps | null;
  /** The current browser profile, named next to its exit. */
  profileName?: string;
  /** Offered while input is not synchronised; the button is hidden without it. */
  onResyncInput?: () => void;
  /** Offered while the connection is down; the button is hidden without it. */
  onReconnect?: () => void;
  workspace?: WorkspaceMenuProps;
  onMenuOpen?(): void;
  /** 「网页通知」, while a session runs. */
  notifications?: NotificationsControl;
}

const VIEWS: { mode: ViewMode; label: string; title: string }[] = [
  { mode: "dom", label: "页面", title: "页面：Claude 的网页，日常使用" },
  { mode: "px", label: "画面", title: "画面：远程浏览器的实时图像，用于验证码等" },
];

/** Phones show one view button, the current one; a tap switches to the other view. */
const COMPACT_VIEWS = "(max-width: 760px)";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return;
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}

type Popup = "menu" | "connection";

export function ShellBar(props: ShellBarProps) {
  const [open, setOpen] = useState<Popup | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const connectionRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLButtonElement>(null);
  const toggle = (popup: Popup) => setOpen((current) => (current === popup ? null : popup));
  const compactViews = useMediaQuery(COMPACT_VIEWS);
  // A phone's one view button tapped while the other view is unavailable says so briefly.
  const [viewNotice, setViewNotice] = useState<string | null>(null);
  useEffect(() => {
    if (viewNotice === null) return;
    const timer = setTimeout(() => setViewNotice(null), 2500);
    return () => clearTimeout(timer);
  }, [viewNotice]);

  useEffect(() => {
    if (open === "menu") props.onMenuOpen?.();
    // Keyboard users land inside the popover, as they would in a dialog.
    if (open === "connection") connectionRef.current?.focus();
    if (open === "menu")
      menuRef.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus();
  }, [open]);

  // Listen as soon as the popup is drawn, not after the next frame: an Escape pressed right
  // after switching from one popup to the other must still close it.
  useLayoutEffect(() => {
    if (open === null) return;
    const panel = open === "menu" ? menuRef : connectionRef;
    const trigger = open === "menu" ? toggleRef : statusRef;
    return dismissOnOutsideOrEscape(
      (target) =>
        target instanceof Node &&
        (!!panel.current?.contains(target) || !!trigger.current?.contains(target)),
      () => setOpen(null),
      () => {
        setOpen(null);
        trigger.current?.focus();
      },
    );
  }, [open]);

  // A sample older than ~10 s is stale: say nothing rather than warn on an old reading.
  const fresh = useFresh(props.serverStatus);
  const warning = fresh ? resourceWarning(props.serverStatus) : null;
  const stormTabs = props.diagnostics ? resyncStormTabs(props.diagnostics.resyncByTab) : [];
  // The zone does not go stale with the numbers: keep showing the last one heard.
  const clock = useRemoteClock(props.serverStatus);
  const { status } = props;
  const attention = warning !== null || stormTabs.length > 0;

  return (
    <header id="shell-bar">
      <div class="shell-views" role="group" aria-label="视图">
        {VIEWS.map((view) => {
          const current = props.viewMode === view.mode;
          const other = VIEWS.find((item) => item.mode !== view.mode)!;
          const otherBlocked = other.mode === "px" && !props.pixelAvailable;
          return (
            <button
              key={view.mode}
              type="button"
              data-view-mode={view.mode}
              data-current={current ? "true" : "false"}
              data-switch-blocked={current && otherBlocked ? "true" : undefined}
              title={current ? `${view.title}（手机上点按切换到${other.label}）` : view.title}
              // On a phone the one button is an action, not one of two choices.
              aria-pressed={compactViews ? undefined : current}
              aria-label={
                compactViews && current
                  ? `切换到${other.label}${otherBlocked ? "（暂不可用）" : ""}`
                  : undefined
              }
              disabled={view.mode === "px" && !current && !props.pixelAvailable}
              onClick={() => {
                if (!current) props.onViewMode(view.mode);
                else if (!compactViews) return;
                else if (otherBlocked) setViewNotice(`${other.label}暂时不可用，请稍后再试`);
                else props.onViewMode(other.mode);
              }}
            >
              {view.label}
            </button>
          );
        })}
        {viewNotice && (
          <span class="shell-view-notice" role="status">
            {viewNotice}
          </span>
        )}
      </div>

      <div class="shell-bar-tabs">{props.children}</div>

      <div class="shell-bar-end">
        {clock && (
          <span id="shell-clock" title={clock.title} aria-label={`出口当地时间 ${clock.title}`}>
            {clock.label}
          </span>
        )}
        <button
          ref={statusRef}
          type="button"
          id="shell-status"
          data-tone={status.tone}
          data-warn={attention ? "true" : undefined}
          title={`${status.text}：${status.reason}`}
          aria-label={`连接：${status.text}${attention ? "（有提醒）" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open === "connection"}
          aria-controls={open === "connection" ? "shell-connection" : undefined}
          onClick={() => toggle("connection")}
        >
          <span class="shell-status-dot" aria-hidden="true" />
          <span class="shell-status-text" aria-live="polite">
            {status.text}
          </span>
        </button>
        <button
          ref={toggleRef}
          type="button"
          class="shell-icon"
          id="shell-menu-toggle"
          aria-label="菜单"
          aria-haspopup="dialog"
          aria-expanded={open === "menu"}
          aria-controls={open === "menu" ? "shell-menu" : undefined}
          onClick={() => toggle("menu")}
        >
          <MenuIcon />
        </button>
      </div>

      {open === "connection" && (
        <div
          id="shell-connection"
          ref={connectionRef}
          role="dialog"
          aria-label="连接"
          tabIndex={-1}
          data-tone={status.tone}
        >
          <ConnectionDetails
            status={status}
            warning={warning}
            clock={clock}
            rttMs={props.rttMs}
            chainMs={props.chainMs ?? null}
            speedBps={props.speedBps}
            frameRate={props.frameRate}
            profileName={props.profileName}
            onResyncInput={props.onResyncInput}
            onReconnect={props.onReconnect}
            diagnostics={props.diagnostics}
          />
        </div>
      )}

      {open === "menu" && (
        <div id="shell-menu" ref={menuRef} role="dialog" aria-label="菜单">
          {props.workspace && (
            <WorkspaceNav
              {...props.workspace}
              onDone={() => {
                setOpen(null);
                // The panel it opens returns focus here when it closes.
                toggleRef.current?.focus();
              }}
            />
          )}
          <MenuChoices
            label="画面清晰度"
            heading="画面模式：越清晰，服务器负担越重"
            value={props.pxQuality}
            options={PX_QUALITIES}
            onChange={props.onPxQuality}
            dataAttr="data-px-quality"
          />
          <ThemeMenuSection theme={props.theme} onTheme={props.onTheme} />
          <MenuChoices
            label="页面里的外部链接"
            value={props.linkTarget}
            options={LINK_TARGETS}
            onChange={props.onLinkTarget}
          />
          {props.notifications && <NotificationMenuSection control={props.notifications} />}
          {props.workspace && <WorkspaceAccount {...props.workspace} />}
        </div>
      )}
    </header>
  );
}

const PX_QUALITIES = [
  ["smooth", "流畅"],
  ["balanced", "均衡"],
  ["sharp", "清晰"],
] as const;
const THEMES = [
  ["auto", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
] as const;
const LINK_TARGETS = [
  ["inside", "内部标签"],
  ["device", "本机浏览器"],
] as const;

/** One setting in a ⋯ menu: its name, then a button per choice, the current one pressed. */
export function MenuChoices<T extends string>(props: {
  /** The group's accessible name, also shown unless `heading` says more. */
  label: string;
  heading?: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange(value: T): void;
  /** An attribute that carries each button's value. */
  dataAttr?: string;
}) {
  return (
    <div class="shell-menu-section" role="group" aria-label={props.label}>
      <span>{props.heading ?? props.label}</span>
      <div class="shell-menu-choices">
        {props.options.map(([value, label]) => (
          <button
            key={value}
            type="button"
            {...(props.dataAttr ? { [props.dataAttr]: value } : {})}
            aria-pressed={props.value === value}
            onClick={() => props.onChange(value)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 外观, in the session's menu and the picker's alike. */
export function ThemeMenuSection(props: {
  theme: ThemePreference;
  onTheme(theme: ThemePreference): void;
}) {
  return <MenuChoices label="外观" value={props.theme} options={THEMES} onChange={props.onTheme} />;
}

export interface ConnectionDetailsProps {
  status: ConnectionStatus;
  warning: string | null;
  clock: RemoteClockText | null;
  rttMs: number | null;
  chainMs?: number | null;
  speedBps: number | null;
  frameRate: number | null;
  profileName?: string;
  onResyncInput?: () => void;
  onReconnect?: () => void;
  diagnostics?: DiagnosticsProps | null;
}

/** The 「连接」 popover's contents: state and why, what to do, the numbers, and the exit. */
export function ConnectionDetails({
  status,
  warning,
  clock,
  rttMs,
  chainMs = null,
  speedBps,
  frameRate,
  profileName,
  onResyncInput,
  onReconnect,
  diagnostics,
}: ConnectionDetailsProps) {
  const live =
    status.kind === "connected" || status.kind === "syncing" || status.kind === "input-unsynced";
  const showResync = status.kind === "input-unsynced" && onResyncInput !== undefined;
  const showReconnect =
    (status.kind === "connecting" || status.kind === "reconnecting") && onReconnect !== undefined;
  const stormTabs = diagnostics ? resyncStormTabs(diagnostics.resyncByTab) : [];
  return (
    <>
      <section class="status-state" role="status">
        <h2>
          <span class="shell-status-dot" aria-hidden="true" />
          {status.text}
        </h2>
        <p>{status.reason}</p>
      </section>
      {(showResync || showReconnect) && (
        <div class="status-actions">
          {showResync && (
            <button type="button" class="status-primary" onClick={onResyncInput}>
              重新同步
            </button>
          )}
          {showReconnect && (
            <button type="button" class="status-primary" onClick={onReconnect}>
              重新连接
            </button>
          )}
        </div>
      )}
      {live && (
        <dl class="status-metrics">
          <div title="网络往返：这台设备到服务器来回一次（双向），不含页面处理和画面更新">
            <dt>网络往返</dt>
            <dd>{rttMs === null ? "—" : `${Math.round(rttMs)} ms`}</dd>
          </div>
          <div title="全链路：从你输入到远程页面的变化在这里显示出来；只计停顿后的第一次输入，取最近 20 次的中位数">
            <dt>全链路</dt>
            <dd>{chainMs === null ? "输入后显示" : `${chainMs} ms`}</dd>
          </div>
          <div>
            <dt>速度</dt>
            <dd>{formatSpeed(speedBps)}</dd>
          </div>
          {frameRate !== null && (
            <div>
              <dt>帧率</dt>
              <dd>{frameRate} fps</dd>
            </div>
          )}
        </dl>
      )}
      {warning && <p class="status-warning">{warning}</p>}
      {stormTabs.length > 0 && (
        <p class="status-warning">
          近期有 {stormTabs.length} 个页面频繁重新同步，画面可能短暂停顿。
        </p>
      )}
      {clock && (
        <section class="status-exit" aria-label="出口">
          <h3>
            出口
            {profileName && <span class="status-profile">{profileName}</span>}
          </h3>
          <dl>
            <div>
              <dt>位置</dt>
              <dd>{clock.place}</dd>
            </div>
            <div>
              <dt>当地时间</dt>
              <dd>{clock.dateTime}</dd>
            </div>
            <div>
              <dt>时区</dt>
              <dd>{clock.zone}</dd>
            </div>
          </dl>
        </section>
      )}
      {diagnostics && <Diagnostics {...diagnostics} />}
    </>
  );
}

/** Only matters to someone opening a session, so it waits in the 「连接」 popover instead of taking up the page. */
export function resourceWarning(received: ReceivedServerStatus | null): string | null {
  const sample = received?.value;
  if (!sample) return null;
  const free =
    sample.memoryTotalBytes !== null && sample.memoryUsedBytes !== null
      ? sample.memoryTotalBytes - sample.memoryUsedBytes
      : null;
  const budget = sample.browserMemoryLimitBytes;
  const headroom = budget === null ? null : Math.max(300 * 1024 ** 2, budget * 0.1);
  if (
    (budget !== null &&
      headroom !== null &&
      sample.browserMemoryBytes !== null &&
      sample.browserMemoryBytes > budget - headroom) ||
    (free !== null && free < 256 * 1024 ** 2)
  )
    return "服务器内存紧张，新建会话可能失败；已打开的会话不受影响。";
  return null;
}

/**
 * Whether the last status sample is still fresh. Only this bar redraws when it turns stale, once,
 * instead of the whole page every second.
 */
function useFresh(sample: ReceivedServerStatus | null): boolean {
  const [, redraw] = useState(0);
  const age = sample === null ? Infinity : Date.now() - sample.receivedAt;
  const fresh = age < SERVER_STATUS_STALE_MS;
  useEffect(() => {
    if (!fresh) return;
    const timer = setTimeout(() => redraw((count) => count + 1), SERVER_STATUS_STALE_MS - age + 50);
    return () => clearTimeout(timer);
  }, [sample, fresh]);
  return fresh;
}

/**
 * The remote browser's time. Each render reads the clock, so one after a throttled background
 * timer is right anyway; the timer only redraws on each new minute.
 */
function useRemoteClock(sample: ReceivedServerStatus | null) {
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!sample?.value.timeZone) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      redraw((count) => count + 1);
      timer = setTimeout(tick, msToNextMinute(remoteClockNow(sample)) + 50);
    };
    timer = setTimeout(tick, msToNextMinute(remoteClockNow(sample)) + 50);
    return () => clearTimeout(timer);
  }, [sample]);
  return formatStatusClock(sample);
}
