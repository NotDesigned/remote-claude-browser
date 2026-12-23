/**
 * The first thing a new tab shows after signing in: which browser configuration to open. Each is a
 * Chrome of its own, so the card says who it is signed in to Claude as.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

import {
  createAccount,
  deleteAccount,
  listAccounts,
  renameAccount,
  setDefaultAccount,
  listProxyChoices,
  setAccountProxy,
  setAccountPlatform,
  checkAccountExit,
  type ProxyChoice,
  type AccountInfo,
  type AccountList,
  type BrowserPlatform,
} from "./accounts";
import { writeLocalClipboard } from "./chrome/clipboard";
import { ExitHealthDetails } from "./exit-health";
import { proxyApi, type ExitHealth } from "./network-api";
import { dismissOnOutsideOrEscape } from "./outside-press";
import { useAsyncAction } from "./async-action";
import { createBackdropDismiss, useConfirm } from "./panel";
import { failureMessage, usePolling } from "./polling";
import type { ThemePreference } from "./app/use-theme";
import { ThemeMenuSection } from "./shell-bar";
import { localArea, readItem, writeItem } from "./storage";
import { Icon, LoadError } from "./ui";
import { WorkspaceMenu, type WorkspaceMenuProps } from "./workspace-menu";

/** The configuration this device opened last, highlighted on the next picker. */
const LAST_ACCOUNT_KEY = "mirror.last-account";
const PLATFORM_LABELS: Record<BrowserPlatform, string> = {
  windows: "Windows",
  macos: "Mac",
  linux: "Linux（不推荐）",
};
/** Exits are almost always Linux servers: their TCP fingerprint (TTL 64) matches a Mac's. */
const RECOMMENDED_PLATFORM: BrowserPlatform = "macos";

/** What the ⋯ menu of a card does with its configuration. */
type CardAction =
  "proxy" | "platform" | "check" | "details" | "remote-cc" | "rename" | "default" | "delete";

/** The one thing open: a new configuration, or what the menu of card `id` opened below it. */
type Open =
  | { kind: "create" }
  | { kind: "check"; id: string; asked: number }
  | { kind: "details" | "remote-cc" | "rename"; id: string }
  | { kind: "proxy"; id: string; choices: ProxyChoice[]; value: string }
  | { kind: "platform"; id: string; value: BrowserPlatform };

/** A configuration opens only through an exit that still exists. */
const lacksExit = (account: AccountInfo) => !account.proxyId || account.proxyName === null;

/** Too long for its line, it breaks before the domain. */
function Address({ children }: { children: string }) {
  const at = children.lastIndexOf("@");
  return (
    <>
      {children.slice(0, at)}
      <wbr />
      {children.slice(at)}
    </>
  );
}

function ProfileCard(props: {
  account: AccountInfo;
  last: boolean;
  current: boolean;
  isDefault: boolean;
  disabled: boolean;
  onPick(): void;
  onAction(action: CardAction): void;
  /** What the menu opened. */
  children?: ComponentChildren;
}) {
  const { account } = props;
  const exitRequired = lacksExit(account);
  const signedIn = account.signedIn === true;
  const [menuOpen, setMenuOpen] = useState(false);
  const entry = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!menuOpen) return;
    return dismissOnOutsideOrEscape(
      (target) => target instanceof Node && !!entry.current?.contains(target),
      () => setMenuOpen(false),
      () => {
        setMenuOpen(false);
        toggle.current?.focus();
      },
    );
  }, [menuOpen]);
  const item = (
    action: CardAction,
    text: string,
    { label, disabled }: { label?: string; disabled?: boolean } = {},
  ) => (
    <button
      type="button"
      class={action === "delete" ? "item danger" : "item"}
      aria-label={label}
      disabled={props.disabled || disabled}
      onClick={() => {
        setMenuOpen(false);
        props.onAction(action);
      }}
    >
      {text}
    </button>
  );
  return (
    <div class="profile-entry card" ref={entry} data-current={props.current} data-last={props.last}>
      <button
        type="button"
        class="profile-card"
        data-exit-required={exitRequired}
        disabled={props.disabled || exitRequired}
        onClick={props.onPick}
      >
        <span class="row-title">
          <span class="profile-name">{account.name}</span>
          {props.isDefault && <span class="badge">默认</span>}
          {props.current ? (
            <span class="badge">当前使用</span>
          ) : (
            props.last && <span class="badge">上次使用</span>
          )}
        </span>
        <span
          class="profile-login"
          data-tone={account.unavailable ? "bad" : signedIn ? "ok" : undefined}
        >
          <span class="dot" aria-hidden="true" />
          {account.unavailable ? (
            <>
              <span>账号不可用</span>
              <span class="hint">请登录其他账号</span>
            </>
          ) : (
            <span>
              {signedIn ? account.email ? <Address>{account.email}</Address> : "已登录" : "未登录"}
            </span>
          )}
          <span class="badge">{PLATFORM_LABELS[account.platform]}</span>
        </span>
        <span class="profile-open" aria-hidden="true">
          打开
        </span>
      </button>
      <button
        type="button"
        class="icon-btn profile-menu-toggle"
        ref={toggle}
        aria-label={`管理「${account.name}」`}
        aria-expanded={menuOpen}
        disabled={props.disabled}
        onClick={() => setMenuOpen(!menuOpen)}
      >
        <Icon name="more" />
      </button>
      {menuOpen && (
        <div class="floating popover profile-actions" role="group" aria-label="配置操作">
          {item("proxy", "设置出口")}
          {item("platform", "设置系统")}
          {item("check", "检查出口", { disabled: exitRequired })}
          {item("details", "查看详情")}
          {item("remote-cc", "在 remote-cc 中使用", { disabled: exitRequired })}
          {item("rename", "重命名", { label: `重命名「${account.name}」` })}
          {!props.isDefault && (
            <>
              {item("default", "设为默认", { label: `设「${account.name}」为默认` })}
              {item("delete", "删除", { label: `删除「${account.name}」` })}
            </>
          )}
        </div>
      )}
      {props.children}
    </div>
  );
}

/**
 * What the menu of a card opened, below the card; on a phone, a sheet like the menu itself. A form
 * ends with its own 取消, anything else has a × (`onClose` either way, and Escape).
 */
function CardDetail(props: {
  name: string;
  label: string;
  class?: string;
  onSubmit?(event: Event): void;
  onClose(): void;
  children: ComponentChildren;
}) {
  const root = useRef<HTMLElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  const [dismiss] = useState(() => createBackdropDismiss(() => close.current()));
  useLayoutEffect(() => {
    const detail = root.current!;
    const toggle = detail
      .closest(".profile-entry")!
      .querySelector<HTMLElement>(".profile-menu-toggle")!;
    (detail.querySelector<HTMLElement>("input, select") ?? detail).focus({ preventScroll: true });
    detail.scrollIntoView({ block: "nearest" });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (detail.contains(document.activeElement)) toggle.focus();
    };
  }, []);
  const Root = (props.onSubmit ? "form" : "section") as "section";
  return (
    <div class="sheet-layer" onPointerDown={dismiss.onPointerDown} onClick={dismiss.onClick}>
      <Root
        class={`sheet profile-detail ${props.class ?? ""}`}
        ref={root}
        aria-label={props.label}
        tabIndex={-1}
        onSubmit={props.onSubmit}
      >
        <h2 class="phone-only">{props.name}</h2>
        {props.children}
        {!props.onSubmit && (
          <button type="button" class="icon-btn" aria-label="关闭详情" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        )}
      </Root>
    </div>
  );
}

/** The end of a form: what went wrong, and what can be done. */
function FormEnd(props: {
  error: string | null;
  submit: string;
  busy: boolean;
  disabled?: boolean;
  onCancel(): void;
  children?: ComponentChildren;
}) {
  return (
    <>
      {props.error && (
        <p class="message" data-tone="bad" role="alert">
          {props.error}
        </p>
      )}
      <div class="actions">
        <button type="submit" class="btn primary" disabled={props.busy || props.disabled}>
          {props.submit}
        </button>
        {props.children}
        <button type="button" class="btn quiet" disabled={props.busy} onClick={props.onCancel}>
          取消
        </button>
      </div>
    </>
  );
}

/** Checks the exit once, as it is shown. */
function ExitCheck({ account, onStale }: { account: AccountInfo; onStale(): void }) {
  const [{ scope, health }, setCheck] = useState<{ scope: "browser" | "node"; health: ExitHealth }>(
    { scope: account.running ? "browser" : "node", health: { status: "checking" } },
  );
  const asked = useRef(false);
  // The answer is about the exit it was asked of: when that changes, there is nothing to show.
  useEffect(() => {
    if (asked.current) return onStale();
    asked.current = true;
    let active = true;
    void checkAccountExit(account.id)
      .catch((error: Error) => ({
        scope,
        health: { status: "error" as const, checkedAt: Date.now(), error: error.message },
      }))
      .then((result) => {
        if (active) setCheck(result);
      });
    return () => {
      active = false;
    };
  }, [account.proxyId, account.running, account.checkedAt]);
  return (
    <>
      <p class="hint">{scope === "browser" ? "当前浏览器出口" : "节点检查（配置尚未运行）"}</p>
      <ExitHealthDetails health={health} />
    </>
  );
}

function RemoteCcCommands({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const command = `remote-cc rcb use ${id}`;
  return (
    <>
      <p class="hint">
        在项目目录里运行一次，之后只需 <code>remote-cc</code>：
      </p>
      <code class="command">{command}</code>
      <p class="hint">
        第一次先用 <code>remote-cc account login --rcb {id}</code>{" "}
        登录，登录页会在这个配置的浏览器里打开。
      </p>
      <div class="actions">
        <button
          type="button"
          class="btn"
          onClick={() =>
            void writeLocalClipboard(command)
              .then(() => setCopied(true))
              .catch(() => {})
          }
        >
          {copied ? "已复制" : "复制命令"}
        </button>
      </div>
    </>
  );
}

/** What a configuration is, in names and values; the empty ones are left out. */
function Facts({ entries }: { entries: [string, string | undefined | false][] }) {
  return (
    <dl class="facts">
      {entries.map(
        ([name, value]) =>
          value && (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ),
      )}
    </dl>
  );
}

function ExitOptions({ choices }: { choices: readonly ProxyChoice[] }) {
  return (
    <>
      {choices.map((node) => (
        <option key={node.id} value={node.id}>
          {node.name} · {node.visibility === "shared" ? "共享" : "私有"}
        </option>
      ))}
    </>
  );
}

export function ProfilePicker(props: {
  onPick(id: string): Promise<void>;
  current?: string | null;
  onBack?(): void;
  onChanged?(): void;
  onDeleted?(): void;
  workspace?: WorkspaceMenuProps;
  proxyManagerOpen?: boolean;
  requiredProxyId?: string;
  theme: ThemePreference;
  onTheme(theme: ThemePreference): void;

  logoutError: string | null;
}) {
  // Every 5 s while the tab is visible; a failed poll shows until one succeeds. Actions change the
  // list in place until the next poll.
  const polled = usePolling(() => listAccounts(null), 5000);
  const loadError = polled.error;
  /** Null until the first poll answers. */
  const accounts = polled.data?.accounts ?? null;
  const defaultId = polled.data?.default ?? null;
  const platforms = polled.data?.platforms ?? [];
  const defaultPlatform = polled.data?.defaultPlatform ?? "macos";
  const updateList = (change: (list: AccountList) => AccountList) =>
    polled.setData((list) => list && change(list));
  // One action (open, create, save) at a time; each failure shows as `error`.
  const { busy, error, setError, run } = useAsyncAction();
  const { confirm, dialog } = useConfirm();
  /** The exit whose configurations are pointed out. */
  const [shownExit, setShownExit] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const creating = open?.kind === "create";
  const [name, setName] = useState("");
  const [creationProxies, setCreationProxies] = useState<ProxyChoice[] | null>(null);
  const [creationProxyId, setCreationProxyId] = useState("");
  const [creationPlatform, setCreationPlatform] = useState<BrowserPlatform>("macos");
  const [proxyRefresh, setProxyRefresh] = useState(0);
  const [creationProgress, setCreationProgress] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const last = readItem(localArea(), LAST_ACCOUNT_KEY);

  useEffect(() => {
    if (!creating || props.proxyManagerOpen) return;
    let active = true;
    setCreationProxies(null);
    void listProxyChoices()
      .then((available) => {
        if (!active) return;
        const choices = available.filter(
          (node) => !props.requiredProxyId || node.id === props.requiredProxyId,
        );
        setCreationProxies(choices);
        setCreationProxyId((previous) =>
          choices.some((node) => node.id === previous) ? previous : (props.requiredProxyId ?? ""),
        );
      })
      .catch((reason: Error) => {
        if (active) setError(reason.message);
      });
    return () => {
      active = false;
    };
  }, [creating, props.proxyManagerOpen, proxyRefresh, props.requiredProxyId]);

  useEffect(() => {
    if (accounts === null || !creating) return;
    input.current!.focus();
    input.current!.scrollIntoView({ block: "nearest" });
  }, [creating, accounts === null]);

  const close = () => {
    setOpen(null);
    setError(null);
  };
  const changed = () => {
    void polled.refresh();
    props.onChanged?.();
  };
  const rename = (event: Event, id: string) => {
    event.preventDefault();
    void run(async () => {
      const saved = await renameAccount(id, name.trim());
      updateList((list) => ({
        ...list,
        accounts: list.accounts.map((account) =>
          account.id === id ? { ...account, name: saved.name } : account,
        ),
      }));
      setOpen(null);
      changed();
    });
  };
  const makeDefault = (id: string) =>
    run(async () => {
      await setDefaultAccount(id);
      updateList((list) => ({ ...list, default: id }));
      changed();
    });
  const remove = async (account: AccountInfo) => {
    if (
      busy ||
      !(await confirm({
        title: `删除「${account.name}」？`,
        message:
          "它的网站登录和浏览数据会被清除，正在使用它的本设备会话会切回默认配置。此操作不能恢复。",
        confirmLabel: "删除配置",
        danger: true,
      }))
    )
      return;
    await run(async () => {
      await deleteAccount(account.id);
      updateList((list) => ({
        ...list,
        accounts: list.accounts.filter((entry) => entry.id !== account.id),
      }));
      changed();
      if (props.current === account.id) props.onDeleted!();
    });
  };

  const editProxy = (account: AccountInfo) =>
    run(async () => {
      const choices = await listProxyChoices();
      setOpen({ kind: "proxy", id: account.id, choices, value: account.proxyId ?? "" });
    });
  const saveProxy = async (
    event: Event,
    account: AccountInfo,
    { value, choices }: Extract<Open, { kind: "proxy" }>,
  ) => {
    event.preventDefault();
    if ((account.proxyId ?? "") === value) return close();
    if (account.proxyId || account.running) {
      const previous = account.proxyName ?? "未选择出口";
      const next = choices.find((node) => node.id === value)?.name ?? "未选择出口（禁止打开）";
      const warning = [`将「${account.name}」的网络出口从「${previous}」更换为「${next}」。`];
      if (account.running) warning.push("这会关闭该配置在所有设备上打开的页面。");
      warning.push(
        account.proxyId
          ? "频繁更换账号的出口 IP 可能触发平台风控，要求重新验证或限制账号。请确认你了解影响并希望继续。"
          : "请确认你希望继续。",
      );
      if (
        !(await confirm({
          title: "更换网络出口？",
          message: warning,
          confirmLabel: "更换出口",
          danger: account.proxyId !== null && account.proxyId !== undefined,
        }))
      )
        return;
    }
    await run(async () => {
      await setAccountProxy(account.id, value || null);
      setOpen(null);
      changed();
      if (props.current === account.id) window.location.reload();
    });
  };

  const savePlatform = async (event: Event, account: AccountInfo, value: BrowserPlatform) => {
    event.preventDefault();
    if (account.platform === value) return close();
    if (
      !(await confirm({
        title: "切换系统身份？",
        message: [
          `将「${account.name}」的系统身份从「${PLATFORM_LABELS[account.platform]}」切换为「${PLATFORM_LABELS[value]}」。`,
          "这会改变网站看到的系统和设备特征，并关闭该配置在所有设备上打开的页面。重新连接时会按新身份启动。",
          "频繁切换可能触发平台风控或要求重新验证。请确认你了解影响并希望继续。",
        ],
        confirmLabel: "切换系统",
      }))
    )
      return;
    await run(async () => {
      await setAccountPlatform(account.id, value);
      setOpen(null);
      changed();
      if (props.current === account.id) window.location.reload();
    });
  };

  const openBrowser = async (id: string) => {
    await props.onPick(id);
    // Only a convenience: without storage the next tab simply highlights nothing.
    writeItem(localArea(), LAST_ACCOUNT_KEY, id);
  };

  const act = (action: CardAction, account: AccountInfo) => {
    const { id } = account;
    close();
    setShownExit(null);
    if (action === "proxy") void editProxy(account);
    else if (action === "default") void makeDefault(id);
    else if (action === "delete") void remove(account);
    else if (action === "platform") setOpen({ kind: action, id, value: account.platform });
    else if (action === "check") setOpen({ kind: action, id, asked: Date.now() });
    else {
      setName(account.name);
      setOpen({ kind: action, id });
    }
  };

  const creationProxy = creationProxies?.find((node) => node.id === creationProxyId);
  const canCreate = !busy && name.trim() !== "" && !!creationProxy;
  const create = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!canCreate || !creationProxy) return;
    await run(() => createAndOpen(creationProxy));
  };
  const createAndOpen = async (creationProxy: ProxyChoice) => {
    setCreationProgress("正在检查出口…");
    let created = false;
    try {
      const { health } = await proxyApi.check(creationProxyId);
      if (health.status !== "healthy")
        throw new Error(health.error ?? "出口检查未通过，请重试或选择其他节点");
      setCreationProgress("正在创建并打开…");
      const made = await createAccount(name.trim(), creationProxyId, undefined, creationPlatform);
      made.proxyName = creationProxy.name;
      created = true;
      updateList((list) => ({ ...list, accounts: [...list.accounts, made] }));
      changed();
      setOpen(null);
      await openBrowser(made.id);
    } catch (reason) {
      if (!created) throw reason;
      throw new Error(`配置已创建，打开失败，可从列表重试：${failureMessage(reason, "")}`);
    } finally {
      setCreationProgress("");
    }
  };

  const visible = (accounts ?? []).filter(
    (account) => !props.requiredProxyId || account.proxyId === props.requiredProxyId,
  );
  visible.sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
  /** By exit; a configuration without one stands alone, beside the button that sets it. */
  const groups = new Map<string, [AccountInfo, ...AccountInfo[]]>();
  for (const account of visible) {
    const key = lacksExit(account) ? `without:${account.id}` : account.proxyId!;
    const group = groups.get(key);
    if (group) group.push(account);
    else groups.set(key, [account]);
  }
  const startCreating = () => {
    setError(null);
    setName("");
    setCreationProxyId(props.requiredProxyId ?? "");
    setCreationPlatform(defaultPlatform);
    setOpen({ kind: "create" });
  };
  /** What the menu of this card opened. */
  const detail = (account: AccountInfo): ComponentChildren => {
    if (open === null || open.kind === "create" || open.id !== account.id) return null;
    const end = { error, busy, onCancel: close };
    const common = { key: open.kind, name: account.name, onClose: close };
    switch (open.kind) {
      case "proxy":
        return (
          <CardDetail
            {...common}
            class="profile-proxy-editor"
            label="设置出口"
            onSubmit={(event) => void saveProxy(event, account, open)}
          >
            <label class="field">
              网络出口
              <select
                aria-label={`「${account.name}」的网络出口`}
                disabled={busy}
                value={open.value}
                onChange={(event) => setOpen({ ...open, value: event.currentTarget.value })}
              >
                <option value="">未选择出口（禁止打开）</option>
                <ExitOptions choices={open.choices} />
              </select>
            </label>
            <p class="hint">网页、DNS 和 WebRTC 都经它出去，这个配置的所有会话一起切换。</p>
            <FormEnd {...end} submit={busy ? "保存中…" : "保存出口"} />
          </CardDetail>
        );
      case "platform":
        return (
          <CardDetail
            {...common}
            class="profile-platform-editor"
            label="设置系统"
            onSubmit={(event) => void savePlatform(event, account, open.value)}
          >
            <label class="field">
              系统身份
              <select
                aria-label={`「${account.name}」的系统身份`}
                disabled={busy}
                value={open.value}
                onChange={(event) =>
                  setOpen({ ...open, value: event.currentTarget.value as BrowserPlatform })
                }
              >
                {platforms.map((platform) => (
                  <option key={platform} value={platform}>
                    {PLATFORM_LABELS[platform]}
                    {platform === RECOMMENDED_PLATFORM ? "（推荐）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <p class="hint">
              网站看到的操作系统。出口通常是 Linux 服务器，它的 TCP 特征和 Mac 一致；出口不是
              Windows 电脑时，选 Mac 更不容易被识别。
            </p>
            <FormEnd {...end} submit={busy ? "保存中…" : "保存系统"} />
          </CardDetail>
        );
      case "rename":
        return (
          <CardDetail
            {...common}
            class="profile-rename-form"
            label="重命名"
            onSubmit={(event) => rename(event, account.id)}
          >
            <label class="field">
              配置名称
              <input
                aria-label="配置新名称"
                value={name}
                maxLength={40}
                disabled={busy}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <FormEnd {...end} submit={busy ? "保存中…" : "保存"} disabled={name.trim() === ""} />
          </CardDetail>
        );
      case "check":
        return (
          <CardDetail
            {...common}
            key={`check-${open.asked}`}
            class="profile-exit-health"
            label="检查出口"
          >
            <ExitCheck account={account} onStale={close} />
          </CardDetail>
        );
      case "remote-cc":
        return (
          <CardDetail {...common} label="在 remote-cc 中使用">
            <RemoteCcCommands id={account.id} />
          </CardDetail>
        );
      case "details":
        return (
          <CardDetail {...common} label="配置详情">
            <Facts
              entries={[
                ["系统", PLATFORM_LABELS[account.platform]],
                ["出口", account.proxyName ?? "未设置出口"],
                ["账号", account.signedIn === true && (account.email ?? undefined)],
                ["时区", account.timeZone],
                ["启动时 IP", account.exitIp],
                [
                  "会话",
                  account.sessions > 0 &&
                    `${account.onlineSessions} 在线 · ${account.sessions - account.onlineSessions} 休眠`,
                ],
                ["状态", account.running && "运行中"],
              ]}
            />
          </CardDetail>
        );
    }
  };
  return (
    <section class="profile-picker" role="region" aria-label="浏览器配置">
      <div class="profile-topbar">
        <div class="profile-tools">
          {props.onBack && (
            <button type="button" class="btn" disabled={busy} onClick={props.onBack}>
              {props.requiredProxyId ? "返回 CPA 授权" : "返回会话"}
            </button>
          )}
          {props.workspace && (
            <WorkspaceMenu {...props.workspace}>
              <ThemeMenuSection theme={props.theme} onTheme={props.onTheme} />
            </WorkspaceMenu>
          )}
        </div>
      </div>
      <section class="profile-panel" aria-labelledby="profile-picker-title">
        <header>
          <h1 id="profile-picker-title">
            {props.requiredProxyId ? "选择授权浏览器" : "选择浏览器配置"}
          </h1>
          {props.requiredProxyId && <p class="hint">只列出和授权使用相同出口的配置。</p>}
        </header>
        {props.logoutError && (
          <p class="message" data-tone="bad" role="alert">
            {props.logoutError}
          </p>
        )}
        {loadError !== null && (
          <LoadError error={loadError} onRetry={() => void polled.refresh()} />
        )}
        {error !== null && open === null && (
          <p class="message" data-tone="bad" role="alert">
            {error}
          </p>
        )}
        {accounts === null && loadError === null && (
          <div class="profile-map" aria-busy="true">
            <div class="card profile-skeleton" />
            <div class="card profile-skeleton" />
          </div>
        )}
        {visible.length > 0 && (
          <div class="profile-map" aria-label="浏览器与网络出口">
            <div class="map-head">
              <span>浏览器配置</span>
              <span>网络出口</span>
            </div>
            {Array.from(groups, ([key, members]) => {
              const [first] = members;
              const exit = lacksExit(first) ? null : first.proxyId!;
              return (
                <div
                  class="map-group"
                  role="group"
                  aria-label={exit ? first.proxyName! : "未设置出口"}
                  key={key}
                  data-bound={exit !== null}
                  data-highlight={exit !== null && shownExit === exit}
                >
                  <div class="map-members">
                    {members.map((account) => (
                      <div
                        class="map-member"
                        key={account.id}
                        data-highlight={
                          open !== null && open.kind !== "create" && open.id === account.id
                        }
                      >
                        <ProfileCard
                          account={account}
                          last={account.id === last}
                          current={account.id === props.current}
                          isDefault={account.id === defaultId}
                          disabled={busy}
                          onPick={() => void run(() => openBrowser(account.id))}
                          onAction={(action) => act(action, account)}
                        >
                          {detail(account)}
                        </ProfileCard>
                      </div>
                    ))}
                  </div>
                  {exit ? (
                    <button
                      type="button"
                      class="card map-exit"
                      aria-pressed={shownExit === exit}
                      disabled={busy}
                      onClick={() => {
                        close();
                        setShownExit(shownExit === exit ? null : exit);
                      }}
                    >
                      <strong>{first.proxyName}</strong>
                      <span class="hint">
                        {first.proxyVisibility === "shared" ? "共享" : "私有"} · {members.length}{" "}
                        个配置
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="card map-exit unset"
                      aria-label={`为「${first.name}」设置出口`}
                      disabled={busy}
                      onClick={() => act("proxy", first)}
                    >
                      <strong>设置出口</strong>
                      <span class="hint">
                        {first.proxyId ? "原来的节点已移除" : "设置后才能打开"}
                      </span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {creating ? (
          <form
            class="card profile-editor"
            onSubmit={create}
            onKeyDown={(event) => {
              if (event.key === "Escape") close();
            }}
          >
            <div class="field">
              <label for="profile-create-name">配置名称</label>
              <input
                id="profile-create-name"
                ref={input}
                value={name}
                maxLength={40}
                placeholder="新配置的名字，比如“工作”"
                aria-label="浏览器配置名称"
                disabled={busy}
                onInput={(event) => setName((event.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="profile-create-platform">系统身份</label>
              <select
                id="profile-create-platform"
                value={creationPlatform}
                disabled={busy}
                onChange={(event) =>
                  setCreationPlatform(event.currentTarget.value as BrowserPlatform)
                }
              >
                {platforms.map((platform) => (
                  <option key={platform} value={platform}>
                    {PLATFORM_LABELS[platform]}
                    {platform === RECOMMENDED_PLATFORM
                      ? "（推荐）"
                      : platform === defaultPlatform
                        ? "（默认）"
                        : ""}
                  </option>
                ))}
              </select>
            </div>
            {creationPlatform === "windows" && platforms.includes(RECOMMENDED_PLATFORM) && (
              <p class="hint">
                出口通常是 Linux 服务器，网站从连接本身（TCP 指纹）能看出它不是 Windows。出口不是
                Windows 电脑时，选 Mac 更不容易被识别。
              </p>
            )}
            <div class="field">
              <label for="profile-create-proxy">网络出口</label>
              <select
                id="profile-create-proxy"
                required
                value={creationProxyId}
                disabled={busy || creationProxies === null || creationProxies.length === 0}
                onChange={(event) => {
                  setCreationProxyId(event.currentTarget.value);
                  setError(null);
                }}
              >
                <option value="" disabled>
                  {creationProxies === null ? "正在加载节点…" : "请选择节点"}
                </option>
                <ExitOptions choices={creationProxies ?? []} />
              </select>
            </div>
            {creationProxies?.length === 0 && props.workspace && (
              <div class="section-head">
                <p class="hint">还没有可用节点。</p>
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => props.workspace!.onNavigate("proxies")}
                >
                  导入节点或订阅
                </button>
              </div>
            )}
            <FormEnd
              error={error}
              busy={busy}
              disabled={!canCreate}
              submit={busy ? creationProgress : "检查并打开"}
              onCancel={close}
            >
              <button
                type="button"
                class="btn quiet"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setProxyRefresh((value) => value + 1);
                }}
              >
                刷新节点
              </button>
            </FormEnd>
          </form>
        ) : visible.length > 0 ? (
          <button type="button" class="card profile-new" disabled={busy} onClick={startCreating}>
            <Icon name="plus" />
            新建浏览器配置
          </button>
        ) : (
          accounts !== null && (
            <div class="profile-none">
              <p class="hint">
                {props.requiredProxyId
                  ? "暂时没有绑定此出口的浏览器配置。"
                  : "每个配置是一套独立的浏览器，有自己的登录和出口。"}
              </p>
              <button type="button" class="btn primary" disabled={busy} onClick={startCreating}>
                新建浏览器配置
              </button>
            </div>
          )
        )}
      </section>
      {dialog}
    </section>
  );
}
