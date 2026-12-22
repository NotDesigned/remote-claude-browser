/**
 * The first thing a new tab shows after signing in: which browser configuration to open. Each is a
 * Chrome of its own, so the card says who it is signed in to Claude as.
 */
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
import { useConfirm } from "./panel";
import { failureMessage, usePolling } from "./polling";
import type { ThemePreference } from "./app/use-theme";
import { ThemeMenuSection } from "./shell-bar";
import { localArea, readItem, writeItem } from "./storage";
import { Icon } from "./ui";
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

/** The one form open above the list, if any: opening another closes it. */
type Editor =
  | { kind: "create" }
  | { kind: "rename"; id: string }
  | { kind: "proxy"; account: AccountInfo; choices: ProxyChoice[]; value: string }
  | { kind: "platform"; account: AccountInfo; value: BrowserPlatform };

function ProfileCard(props: {
  account: AccountInfo;
  last: boolean;
  current: boolean;
  isDefault: boolean;
  disabled: boolean;
  onPick(): void;
  onDetails(): void;
  onRename(): void;
  onDefault(): void;
  onDelete(): void;
  onProxy(): void;
  onPlatform(): void;
}) {
  const { account } = props;
  const exitRequired = !account.proxyId || account.proxyName === null;
  const signedIn = account.signedIn === true;
  const [menuOpen, setMenuOpen] = useState(false);
  const [remoteCcOpen, setRemoteCcOpen] = useState(false);
  const [remoteCcCopied, setRemoteCcCopied] = useState(false);
  const [exitCheck, setExitCheck] = useState<{
    scope: "browser" | "node";
    health: ExitHealth;
  } | null>(null);
  // A check still running when the exit changes (or the card goes away) answers for the old one.
  const exitChecks = useRef(0);
  useEffect(() => {
    exitChecks.current++;
    setExitCheck(null);
  }, [account.proxyId, account.running, account.checkedAt]);
  useEffect(
    () => () => {
      exitChecks.current++;
    },
    [],
  );
  const checkExit = async () => {
    const check = ++exitChecks.current;
    const scope = account.running ? "browser" : "node";
    setExitCheck({ scope, health: { status: "checking" } });
    let result: NonNullable<typeof exitCheck>;
    try {
      result = await checkAccountExit(account.id);
    } catch (error) {
      result = {
        scope,
        health: { status: "error", checkedAt: Date.now(), error: (error as Error).message },
      };
    }
    if (check === exitChecks.current) setExitCheck(result);
  };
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
  const action = (run: () => void) => {
    setMenuOpen(false);
    run();
  };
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
          {exitRequired && (
            <span class="badge" data-tone="warn">
              {account.proxyId ? "出口已移除" : "待绑定"}
            </span>
          )}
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
          <span
            class="profile-login-text"
            title={
              account.unavailable
                ? "Claude 已停用此账号，请登录其他账号"
                : (account.email ?? undefined)
            }
          >
            {account.unavailable ? "账号不可用" : signedIn ? (account.email ?? "已登录") : "未登录"}
          </span>
          <span class="badge">{PLATFORM_LABELS[account.platform]}</span>
        </span>
      </button>
      {exitCheck && (
        <div class="profile-detail profile-exit-health">
          <p class="hint">
            {exitCheck.scope === "browser" ? "当前浏览器出口" : "节点检查（配置尚未运行）"}
          </p>
          <ExitHealthDetails health={exitCheck.health} />
        </div>
      )}
      {remoteCcOpen && (
        <div class="profile-detail">
          <p class="hint">
            在 remote-cc 中使用（项目目录里运行一次，之后只需 <code>remote-cc</code>）
          </p>
          <code class="command">remote-cc rcb use {account.id}</code>
          <p class="hint">
            首次需要 <code>remote-cc account login --rcb {account.id}</code>
            ，登录页会在这个配置的浏览器里打开。
          </p>
          <div class="actions">
            <button
              type="button"
              class="btn"
              onClick={() =>
                void writeLocalClipboard(`remote-cc rcb use ${account.id}`)
                  .then(() => setRemoteCcCopied(true))
                  .catch(() => {})
              }
            >
              {remoteCcCopied ? "已复制" : "复制命令"}
            </button>
            <button type="button" class="btn quiet" onClick={() => setRemoteCcOpen(false)}>
              收起
            </button>
          </div>
        </div>
      )}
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
          <button
            type="button"
            class="item"
            disabled={props.disabled}
            onClick={() => action(props.onProxy)}
          >
            设置出口
          </button>
          <button
            type="button"
            class="item"
            disabled={props.disabled}
            onClick={() => action(props.onPlatform)}
          >
            设置系统
          </button>
          <button
            type="button"
            class="item"
            disabled={props.disabled || exitRequired || exitCheck?.health.status === "checking"}
            onClick={() => action(() => void checkExit())}
          >
            检查出口
          </button>
          <button
            type="button"
            class="item"
            disabled={props.disabled}
            onClick={() => action(props.onDetails)}
          >
            查看详情
          </button>
          <button
            type="button"
            class="item"
            disabled={props.disabled || exitRequired}
            onClick={() =>
              action(() => {
                setRemoteCcCopied(false);
                setRemoteCcOpen(true);
              })
            }
          >
            在 remote-cc 中使用
          </button>
          <button
            type="button"
            class="item"
            aria-label={`重命名「${account.name}」`}
            disabled={props.disabled}
            onClick={() => action(props.onRename)}
          >
            重命名
          </button>
          {!props.isDefault && (
            <>
              <button
                type="button"
                class="item"
                aria-label={`设「${account.name}」为默认`}
                disabled={props.disabled}
                onClick={() => action(props.onDefault)}
              >
                设为默认
              </button>
              <button
                type="button"
                class="item danger"
                aria-label={`删除「${account.name}」`}
                disabled={props.disabled}
                onClick={() => action(props.onDelete)}
              >
                删除
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** What a configuration or an exit is, in names and values; the empty ones are left out. */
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
  const [selection, setSelection] = useState<{ profile?: string; exit?: string }>({});
  const [editor, setEditor] = useState<Editor | null>(null);
  const creating = editor?.kind === "create";
  const editing = editor?.kind === "rename" ? editor.id : null;
  const proxyEditor = editor?.kind === "proxy" ? editor : null;
  const platformEditor = editor?.kind === "platform" ? editor : null;
  const [name, setName] = useState("");
  const [creationProxies, setCreationProxies] = useState<ProxyChoice[] | null>(null);
  const [creationProxyId, setCreationProxyId] = useState("");
  const [creationPlatform, setCreationPlatform] = useState<BrowserPlatform>("macos");
  const [proxyRefresh, setProxyRefresh] = useState(0);
  const [creationProgress, setCreationProgress] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const proxySelect = useRef<HTMLSelectElement>(null);
  const platformSelect = useRef<HTMLSelectElement>(null);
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
    if (accounts !== null && (creating || editing !== null)) {
      input.current!.focus();
      input.current!.scrollIntoView({ block: "nearest" });
    }
  }, [creating, editing, accounts === null]);
  useLayoutEffect(() => {
    if (platformEditor) {
      platformSelect.current!.focus();
      platformSelect.current!.scrollIntoView({ block: "nearest" });
    }
  }, [platformEditor?.account.id]);

  useLayoutEffect(() => {
    if (proxyEditor) {
      proxySelect.current!.focus();
      proxySelect.current!.scrollIntoView({ block: "nearest" });
    }
  }, [proxyEditor?.account.id]);

  const changed = () => {
    void polled.refresh();
    props.onChanged?.();
  };
  const rename = (event: Event) => {
    event.preventDefault();
    void run(async () => {
      const saved = await renameAccount(editing!, name.trim());
      updateList((list) => ({
        ...list,
        accounts: list.accounts.map((account) =>
          account.id === editing ? { ...account, name: saved.name } : account,
        ),
      }));
      setEditor(null);
      setName("");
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
      setEditor({ kind: "proxy", account, choices, value: account.proxyId ?? "" });
    });
  const saveProxy = async (event: Event) => {
    event.preventDefault();
    const { account, value, choices } = proxyEditor!;
    if ((account.proxyId ?? "") === value) {
      setEditor(null);
      return;
    }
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
      setEditor(null);
      changed();
      if (props.current === account.id) window.location.reload();
    });
  };

  const savePlatform = async (event: Event) => {
    event.preventDefault();
    const { account, value } = platformEditor!;
    if (account.platform === value) {
      setEditor(null);
      return;
    }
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
      setEditor(null);
      changed();
      if (props.current === account.id) window.location.reload();
    });
  };

  const open = async (id: string) => {
    await props.onPick(id);
    // Only a convenience: without storage the next tab simply highlights nothing.
    writeItem(localArea(), LAST_ACCOUNT_KEY, id);
  };

  const pick = (id: string) => run(() => open(id));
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
      setEditor(null);
      setName("");
      await open(made.id);
    } catch (reason) {
      if (!created) throw reason;
      throw new Error(`配置已创建，打开失败，可从列表重试：${failureMessage(reason, "")}`);
    } finally {
      setCreationProgress("");
    }
  };

  const groups = new Map<string | null, [AccountInfo, ...AccountInfo[]]>();
  const visible = (accounts ?? []).filter(
    (account) => !props.requiredProxyId || account.proxyId === props.requiredProxyId,
  );
  visible.sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
  for (const account of visible) {
    const exit = account.proxyId ?? null;
    const group = groups.get(exit);
    if (group) group.push(account);
    else groups.set(exit, [account]);
  }
  const selectNode = (next: typeof selection) => {
    setSelection(next);
    setEditor(null);
    setError(null);
  };
  const selected = visible.find((account) => account.id === selection.profile);
  const selectedGroup = selection.exit ? groups.get(selection.exit) : undefined;
  const editingAccount = visible.find((account) => account.id === editing);
  const closeEditor = () => {
    setEditor(null);
    setError(null);
  };
  const onEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") closeEditor();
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
          <p class="hint">
            {props.requiredProxyId
              ? "选择与授权使用相同出口的配置，打开后继续授权；也可以新建。"
              : "点浏览器直接打开。通过「⋯」设置出口，或点出口查看共用它的配置。"}
          </p>
        </header>
        {props.logoutError && (
          <p class="message" data-tone="bad" role="alert">
            {props.logoutError}
          </p>
        )}
        {loadError !== null && (
          <p class="message" data-tone="bad" role="alert">
            <span>{loadError}</span>
            <button type="button" class="btn" onClick={() => void polled.refresh()}>
              重试
            </button>
          </p>
        )}
        {error !== null && !creating && (
          <p class="message" data-tone="bad" role="alert">
            {error}
          </p>
        )}
        {proxyEditor && (
          <form class="card profile-editor profile-proxy-editor" onSubmit={saveProxy}>
            <div class="field">
              <label for="profile-proxy">「{proxyEditor.account.name}」的网络出口</label>
              <select
                id="profile-proxy"
                ref={proxySelect}
                disabled={busy}
                value={proxyEditor.value}
                onChange={(event) =>
                  setEditor({ ...proxyEditor, value: event.currentTarget.value })
                }
              >
                <option value="">未选择出口（禁止打开）</option>
                {proxyEditor.choices.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name} · {node.visibility === "shared" ? "共享" : "私有"}
                  </option>
                ))}
              </select>
            </div>
            <p class="hint">
              绑定节点后才能打开配置。同一配置的所有会话使用这个出口，网页资源、DNS 和 WebRTC
              一起切换。
            </p>
            <div class="actions">
              <button type="submit" class="btn primary" disabled={busy}>
                {busy ? "保存中…" : "保存出口"}
              </button>
              <button
                type="button"
                class="btn quiet"
                disabled={busy}
                onClick={() => setEditor(null)}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {platformEditor && (
          <form class="card profile-editor profile-platform-editor" onSubmit={savePlatform}>
            <div class="field">
              <label for="profile-platform">「{platformEditor.account.name}」的系统身份</label>
              <select
                id="profile-platform"
                ref={platformSelect}
                disabled={busy}
                value={platformEditor.value}
                onChange={(event) =>
                  setEditor({
                    ...platformEditor,
                    value: event.currentTarget.value as BrowserPlatform,
                  })
                }
              >
                {platforms.map((platform) => (
                  <option key={platform} value={platform}>
                    {PLATFORM_LABELS[platform]}
                    {platform === RECOMMENDED_PLATFORM ? "（推荐）" : ""}
                  </option>
                ))}
              </select>
            </div>
            <p class="hint">
              决定网站看到的操作系统。同一配置的所有会话使用相同身份。网络出口通常是 Linux
              服务器，TCP 指纹和 Mac 一致，出口不是 Windows 电脑时选 Mac 更不容易被识别。
            </p>
            <div class="actions">
              <button type="submit" class="btn primary" disabled={busy}>
                {busy ? "保存中…" : "保存系统"}
              </button>
              <button
                type="button"
                class="btn quiet"
                disabled={busy}
                onClick={() => setEditor(null)}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {editingAccount && (
          <form class="card profile-editor profile-rename-form" onSubmit={rename}>
            <div class="field">
              <label for="profile-rename-name">重命名「{editingAccount.name}」</label>
              <input
                id="profile-rename-name"
                ref={input}
                aria-label="配置新名称"
                value={name}
                maxLength={40}
                disabled={busy}
                onInput={(event) => setName(event.currentTarget.value)}
                onKeyDown={onEscape}
              />
            </div>
            <div class="actions">
              <button type="submit" class="btn primary" disabled={busy || name.trim() === ""}>
                {busy ? "保存中…" : "保存"}
              </button>
              <button type="button" class="btn quiet" disabled={busy} onClick={closeEditor}>
                取消
              </button>
            </div>
          </form>
        )}
        {accounts === null && loadError === null && (
          <div class="profile-map" aria-busy="true">
            <div class="card profile-skeleton" />
            <div class="card profile-skeleton" />
          </div>
        )}
        {accounts !== null && (
          <div class="profile-map" aria-label="浏览器与网络出口">
            <div class="map-head">
              <span>浏览器配置</span>
              <span>网络出口</span>
            </div>
            {Array.from(groups, ([exit, members]) => (
              <div
                class="map-group"
                role="group"
                aria-label={exit ? (members[0].proxyName ?? "节点已移除") : "未设置出口"}
                key={exit ?? "unbound"}
                data-bound={Boolean(exit)}
                data-highlight={Boolean(exit && selection.exit === exit)}
              >
                <div class="map-members">
                  {members.map((account) => (
                    <div
                      class="map-member"
                      key={account.id}
                      data-highlight={selected?.id === account.id}
                    >
                      <ProfileCard
                        account={account}
                        last={account.id === last}
                        current={account.id === props.current}
                        isDefault={account.id === defaultId}
                        disabled={busy}
                        onPick={() => void pick(account.id)}
                        onDetails={() => selectNode({ profile: account.id })}
                        onRename={() => {
                          setError(null);
                          setName(account.name);
                          setEditor({ kind: "rename", id: account.id });
                        }}
                        onDefault={() => void makeDefault(account.id)}
                        onDelete={() => void remove(account)}
                        onProxy={() => void editProxy(account)}
                        onPlatform={() => {
                          setError(null);
                          setEditor({ kind: "platform", account, value: account.platform });
                        }}
                      />
                    </div>
                  ))}
                </div>
                {exit && (
                  <button
                    type="button"
                    class="card map-exit"
                    aria-pressed={selection.exit === exit}
                    data-linked={selected?.proxyId === exit}
                    disabled={busy}
                    onClick={() => selectNode({ exit })}
                  >
                    <strong>{members[0].proxyName ?? "节点已移除"}</strong>
                    <span class="hint">
                      {members[0].proxyVisibility === "shared"
                        ? "共享 · "
                        : members[0].proxyVisibility === "private"
                          ? "私有 · "
                          : ""}
                      {members.length} 个配置
                    </span>
                  </button>
                )}
              </div>
            ))}
            {props.requiredProxyId && !visible.length && (
              <p class="empty">暂时没有绑定此出口的浏览器配置。</p>
            )}
          </div>
        )}
        {selected && editor === null && (
          <section class="floating map-detail" aria-label="配置详情">
            <div>
              <strong>{selected.name}</strong>
              <Facts
                entries={[
                  ["系统", PLATFORM_LABELS[selected.platform]],
                  ["出口", selected.proxyName ?? (selected.proxyId ? "节点已移除" : "未设置出口")],
                  ["账号", selected.signedIn === true && (selected.email ?? undefined)],
                  ["时区", selected.timeZone],
                  ["启动时 IP", selected.exitIp],
                  [
                    "会话",
                    selected.sessions > 0 &&
                      `${selected.onlineSessions} 在线 · ${selected.sessions - selected.onlineSessions} 休眠`,
                  ],
                  ["状态", selected.running && "运行中"],
                ]}
              />
            </div>
            <button
              type="button"
              class="icon-btn"
              aria-label="关闭详情"
              onClick={() => setSelection({})}
            >
              <Icon name="close" />
            </button>
          </section>
        )}
        {selectedGroup && editor === null && (
          <section class="floating map-detail" aria-label="出口详情">
            <div>
              <strong>{selectedGroup[0].proxyName ?? "节点已移除"}</strong>
              <p class="hint">{selectedGroup.map((account) => account.name).join("、")}</p>
            </div>
          </section>
        )}
        {creating ? (
          <form class="card profile-editor" onSubmit={create}>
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
                onKeyDown={onEscape}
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
                网络出口通常是 Linux 服务器，网站从连接本身（TCP 指纹）能看出它不是
                Windows。出口不是 Windows 电脑时，选 Mac 更不容易被识别。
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
                {creationProxies?.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name} · {node.visibility === "shared" ? "共享" : "私有"}
                  </option>
                ))}
              </select>
            </div>
            {creationProxies?.length === 0 ? (
              <>
                <p class="hint">还没有可用节点，先导入节点或订阅，再回来选择出口。</p>
                {props.workspace && (
                  <div class="actions">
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
              </>
            ) : (
              <p class="hint">将先检查所选出口，通过后创建并打开浏览器。</p>
            )}
            {error && (
              <p class="message" data-tone="bad" role="alert">
                {error}
              </p>
            )}
            <div class="actions">
              <button type="submit" class="btn primary" disabled={!canCreate}>
                {busy ? creationProgress : "检查并打开"}
              </button>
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
              <button type="button" class="btn quiet" disabled={busy} onClick={closeEditor}>
                取消
              </button>
            </div>
          </form>
        ) : (
          accounts !== null && (
            <button
              type="button"
              class="card profile-new"
              disabled={busy}
              onClick={() => {
                setError(null);
                setName("");
                setCreationProxyId(props.requiredProxyId ?? "");
                setCreationPlatform(defaultPlatform);
                setEditor({ kind: "create" });
              }}
            >
              <Icon name="plus" />
              新建浏览器配置
            </button>
          )
        )}
        <p class="hint">同一配置的多个会话共享网站登录；可在「我的账号」管理各设备会话。</p>
      </section>
      {dialog}
    </section>
  );
}
