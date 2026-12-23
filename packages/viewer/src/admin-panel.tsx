import { useEffect, useRef, useState } from "preact/hooks";
import { useAsyncAction } from "./async-action";
import { Panel, useConfirm } from "./panel";
import { Loading, Notices, Row } from "./ui";
import { usePolling } from "./polling";
import { adminMailboxApi, mailboxLabel } from "./mailboxes";
import {
  actAs,
  createUser,
  deleteUser,
  adminOverview,
  endAdminSession,
  type AdminSession,
  updateUser,
  type FrontendUser,
  type ManagedUser,
  type UserChanges,
  type UserRole,
} from "./users";

interface UserFields {
  id: string | null;
  username: string;
  password: string;
  role: UserRole;
  enabled: boolean;
  maxSessions: string;
  keepOffline: string;
}

const emptyUser = (): UserFields => ({
  id: null,
  username: "",
  password: "",
  role: "user",
  enabled: true,
  maxSessions: "",
  keepOffline: "",
});

/** A number field: empty is null. */
const countOrNull = (value: string) => (value === "" ? null : Number(value));
const countField = (value: number | null) => (value === null ? "" : String(value));

function UserMailboxes({ userId, enabled }: { userId: string; enabled: boolean }) {
  const [mailboxes, setMailboxes] =
    useState<Awaited<ReturnType<typeof adminMailboxApi.addresses>>>();
  const { busy: assigning, error, setError, run } = useAsyncAction();
  useEffect(() => {
    let active = true;
    void adminMailboxApi.addresses(userId).then(
      (result) => {
        if (active) setMailboxes(result);
      },
      (failure: Error) => {
        if (active) setError(failure.message);
      },
    );
    return () => {
      active = false;
    };
  }, [userId]);

  if (!mailboxes?.enabled && !error) return null;
  const assign = (form: HTMLFormElement) => {
    const current = mailboxes!;
    const address = String(new FormData(form).get("address"));
    return run(async () => {
      const result = await adminMailboxApi.assign(userId, address);
      setMailboxes({ ...current, addresses: [...current.addresses, result.address] });
      form.reset();
    });
  };
  return (
    <form
      class="section"
      aria-busy={assigning}
      onSubmit={(event) => {
        event.preventDefault();
        void assign(event.currentTarget);
      }}
    >
      <h3>收件地址</h3>
      {mailboxes?.addresses.length ? (
        <ul class="list">
          {mailboxes.addresses.map((address) => (
            <li key={address.id}>{mailboxLabel(address)}</li>
          ))}
        </ul>
      ) : (
        mailboxes && <p class="empty">尚未分配地址</p>
      )}
      {mailboxes?.enabled && enabled && (
        <>
          <div class="field-row">
            <label class="field">
              已有邮箱地址
              <input
                type="email"
                name="address"
                maxLength={254}
                placeholder={mailboxes.domain ? `name@${mailboxes.domain}` : undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellcheck={false}
                disabled={assigning}
                required
              />
            </label>
            <button type="submit" class="btn" disabled={assigning}>
              {assigning ? "正在分配…" : "分配地址"}
            </button>
          </div>
        </>
      )}
      {error && (
        <p class="message" data-tone="bad" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function AdminPanel({
  current,
  onClose,
  onChanged,
}: {
  current: FrontendUser;
  onClose(): void;
  onChanged(): void;
}) {
  const { confirm, dialog } = useConfirm();
  const baseline = useRef<ManagedUser | null>(null);
  // Every 5 s: a failed poll shows until one succeeds, apart from the actions' own messages.
  const polled = usePolling(adminOverview, 5000);
  const overview = polled.data ?? null;
  const users = overview?.users ?? [];
  const [tab, setTab] = useState<"users" | "sessions" | "resources">("users");
  const [sessionUser, setSessionUser] = useState("");
  const [fields, setFields] = useState<UserFields>(emptyUser);
  const loading = polled.data === undefined && polled.error === null;
  const { busy, error, notice, setError, setNotice, run } = useAsyncAction();

  const choose = (user?: ManagedUser) => {
    baseline.current = user ?? null;
    setFields(
      user
        ? {
            ...user,
            password: "",
            maxSessions: countField(user.maxSessions),
            keepOffline: countField(user.keepOffline),
          }
        : emptyUser(),
    );
    setError(null);
    setNotice(null);
  };
  const changes: UserChanges = {
    ...(fields.username.trim() !== baseline.current?.username
      ? { username: fields.username.trim() }
      : {}),
    ...(fields.role !== baseline.current?.role ? { role: fields.role } : {}),
    ...(fields.enabled !== baseline.current?.enabled ? { enabled: fields.enabled } : {}),
    ...(fields.password ? { password: fields.password } : {}),
    ...(countOrNull(fields.maxSessions) !== baseline.current?.maxSessions
      ? { maxSessions: countOrNull(fields.maxSessions) }
      : {}),
    ...(countOrNull(fields.keepOffline) !== baseline.current?.keepOffline
      ? { keepOffline: countOrNull(fields.keepOffline) }
      : {}),
  };
  const hasChanges = fields.id === null || Object.keys(changes).length > 0;
  // Through the poller, so an older poll still in flight cannot overwrite the result.
  const reload = () => polled.refresh();
  const save = async () => {
    if (!hasChanges) return;
    await run(async () => {
      const saved =
        fields.id === null
          ? await createUser({
              username: fields.username.trim(),
              password: fields.password,
              role: fields.role,
              maxSessions: countOrNull(fields.maxSessions),
              keepOffline: countOrNull(fields.keepOffline),
            })
          : await updateUser(fields.id, changes);
      baseline.current = saved;
      setFields({
        ...saved,
        password: "",
        maxSessions: countField(saved.maxSessions),
        keepOffline: countField(saved.keepOffline),
      });
      setNotice(fields.id === null ? `已创建用户「${saved.username}」。` : "更改已保存。");
      onChanged();
      await reload();
    });
  };
  const remove = async () => {
    if (
      !fields.id ||
      busy ||
      !(await confirm({
        title: `删除用户「${fields.username}」及其数据？`,
        message: [
          "这会永久删除浏览器资料、私有代理来源、私有 CPA 授权和个人 API Key，无法恢复。",
          "需要保留资料时，请改用停用。",
        ],
        confirmLabel: "删除用户与数据",
        danger: true,
      }))
    )
      return;
    const id = fields.id;
    await run(async () => {
      await deleteUser(id);
      baseline.current = null;
      setFields(emptyUser());
      setNotice("用户及其数据已删除。");
      onChanged();
      await reload();
    });
  };

  const endSession = async (session: AdminSession) => {
    if (
      busy ||
      !(await confirm({
        title: `结束「${session.username}」的${session.label}？`,
        message: "远程页面会关闭，浏览器登录资料保留。",
        confirmLabel: "结束会话",
        danger: true,
      }))
    )
      return;
    await run(async () => {
      await endAdminSession(session.sid);
      await reload();
      setNotice("会话已结束。");
      onChanged();
    });
  };
  const gigabytes = (value: number | null | undefined) =>
    value == null ? "—" : `${(value / 1024 ** 3).toFixed(1)} GB`;
  const visibleSessions =
    overview?.sessions.filter((session) => !sessionUser || session.userId === sessionUser) ?? [];
  const resources: [string, string | number][] = overview
    ? [
        [
          "服务内存",
          `${gigabytes(overview.resources.browserMemoryBytes)} / ${gigabytes(overview.resources.browserMemoryLimitBytes)}`,
        ],
        [
          "整机内存",
          `${gigabytes(overview.resources.memoryUsedBytes)} / ${gigabytes(overview.resources.memoryTotalBytes)}`,
        ],
        [
          "整机 CPU",
          `${overview.resources.cpuPercent == null ? "—" : `${overview.resources.cpuPercent.toFixed(1)}%`} · ${overview.resources.cpuCount} 核`,
        ],
        ["运行中的浏览器", overview.runningProfiles],
        ["运行中的会话", overview.sessions.filter((session) => session.running).length],
        ["全部会话", overview.resources.clientsAllocated],
        ["在线设备", overview.resources.clientsOnline],
      ]
    : [];

  return (
    <Panel
      wide
      onClose={onClose}
      titleId="user-panel-title"
      title="管理后台"
      description="管理用户、会话与服务资源。浏览器资料按用户隔离。"
      descriptionId="user-panel-description"
      closeLabel="关闭管理后台"
    >
      <nav class="tabs" aria-label="管理栏目">
        {(
          [
            ["users", "用户"],
            ["sessions", "会话"],
            ["resources", "资源"],
          ] as const
        ).map(([value, label]) => (
          <button
            type="button"
            key={value}
            aria-pressed={tab === value}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          class="admin-refresh"
          disabled={busy || loading}
          onClick={() => void reload().catch((failure: Error) => setError(failure.message))}
        >
          刷新
        </button>
      </nav>
      <div class="dialog-body">
        <Notices errors={[error, polled.error]} notice={notice} />
        {overview && (
          <div class="admin-summary hint" aria-label="运行概况">
            <span>{users.length} 个用户</span>
            <span>{users.filter((user) => user.onlineSessions > 0).length} 人在线</span>
            <span>{overview.sessions.filter((session) => session.online).length} 个在线会话</span>
            <span>{overview.sessions.length} 个会话</span>
          </div>
        )}
        {tab === "users" && (
          <div class="admin-users" aria-busy={busy || loading}>
            <nav aria-label="前端用户">
              <button
                type="button"
                class="item"
                disabled={busy}
                aria-pressed={fields.id === null}
                onClick={() => choose()}
              >
                ＋ 新建用户
              </button>
              {loading && <Loading>正在加载用户…</Loading>}
              {users.map((user) => (
                <button
                  type="button"
                  key={user.id}
                  disabled={busy}
                  class="item"
                  aria-pressed={fields.id === user.id}
                  onClick={() => choose(user)}
                >
                  <span class="row-title">
                    <strong>{user.username}</strong>
                    {user.id === current.id && <span class="badge">当前用户</span>}
                  </span>
                  <span class="hint">
                    {user.role === "admin" ? "管理员" : "普通用户"}
                    {!user.enabled ? " · 已停用" : user.onlineSessions > 0 ? " · 在线" : " · 离线"}
                    {typeof user.sso === "string" &&
                      ` · 单点登录${user.sso ? `（${user.sso}）` : ""}`}
                  </span>
                  <span class="hint">
                    {user.profileCount} 个配置 · {user.onlineSessions} 在线 / {user.sessionCount}{" "}
                    个会话
                    {user.maxSessions !== null && ` · 上限 ${user.maxSessions}`}
                    {user.keepOffline !== null && ` · 离线保留 ${user.keepOffline}`}
                  </span>
                </button>
              ))}
            </nav>
            <div>
              <form
                class="section"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save();
                }}
              >
                <div class="section-head">
                  <h3>{fields.id === null ? "新建用户" : "编辑用户"}</h3>
                  {baseline.current?.enabled && fields.id !== current.id && (
                    <button
                      type="button"
                      class="btn quiet"
                      disabled={busy}
                      onClick={() => void run(() => actAs(fields.id))}
                    >
                      以此用户身份进入
                    </button>
                  )}
                  {fields.id !== null && (
                    <button
                      type="button"
                      class="btn quiet"
                      onClick={() => {
                        setSessionUser(fields.id!);
                        setTab("sessions");
                      }}
                    >
                      查看此用户的会话
                    </button>
                  )}
                </div>
                <label class="field">
                  用户名
                  <input
                    name="username"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellcheck={false}
                    required
                    maxLength={64}
                    value={fields.username}
                    disabled={busy}
                    onInput={(event) =>
                      setFields({ ...fields, username: event.currentTarget.value })
                    }
                  />
                </label>
                <label class="field">
                  {fields.id === null ? "初始密码" : "新密码（留空则保持）"}
                  <input
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    required={fields.id === null}
                    value={fields.password}
                    disabled={busy}
                    onInput={(event) =>
                      setFields({ ...fields, password: event.currentTarget.value })
                    }
                  />
                </label>
                {fields.id !== null && (
                  <p class="hint">
                    仅重置密码时，该用户需要重新登录工作台，已批准的 remote-cc 连接继续有效。
                  </p>
                )}
                <label class="field">
                  权限
                  <select
                    name="role"
                    value={fields.role}
                    disabled={busy}
                    onChange={(event) =>
                      setFields({ ...fields, role: event.currentTarget.value as UserRole })
                    }
                  >
                    <option value="user">普通用户</option>
                    <option value="admin">管理员</option>
                  </select>
                </label>
                <label class="field">
                  会话上限（留空不限）
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={fields.maxSessions}
                    disabled={busy}
                    onInput={(event) =>
                      setFields({ ...fields, maxSessions: event.currentTarget.value })
                    }
                  />
                </label>
                <p class="hint">
                  包含在线和休眠会话。0 禁止新建；调整上限不结束已有会话，重连不占新名额。
                </p>
                <label class="field">
                  离线保留（留空用默认）
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={fields.keepOffline}
                    disabled={busy}
                    onInput={(event) =>
                      setFields({ ...fields, keepOffline: event.currentTarget.value })
                    }
                  />
                </label>
                <p class="hint">
                  所有设备都断开后仍保留页面的会话数，默认 {overview?.keepOfflineDefault ?? "—"}{" "}
                  个。超出时最久未用的先休眠，正在生成回复的除外；0 表示断开后很快休眠。
                </p>
                {fields.id !== null && (
                  <>
                    <label class="check">
                      <input
                        type="checkbox"
                        checked={fields.enabled}
                        disabled={busy || fields.id === current.id}
                        onChange={(event) =>
                          setFields({ ...fields, enabled: event.currentTarget.checked })
                        }
                      />
                      启用账号
                    </label>
                    <p class="hint">
                      停用会立即结束所有浏览器会话、停止私有 CPA，并使该用户的个人 API Key
                      无法调用；浏览器数据和授权凭据保留，重新启用后可继续使用。私有 CPA
                      需要手动启动。
                    </p>
                  </>
                )}
                <footer class="actions">
                  <button
                    class="btn primary"
                    type="submit"
                    disabled={busy || loading || !hasChanges}
                  >
                    {busy ? "处理中…" : fields.id === null ? "创建用户" : "保存更改"}
                  </button>
                  {fields.id !== null && fields.id !== current.id && (
                    <button
                      class="btn quiet danger"
                      type="button"
                      disabled={busy}
                      onClick={() => void remove()}
                    >
                      删除用户与数据
                    </button>
                  )}
                </footer>
              </form>
              {fields.id !== null && (
                <UserMailboxes
                  key={fields.id}
                  userId={fields.id}
                  enabled={baseline.current!.enabled}
                />
              )}
            </div>
          </div>
        )}
        {tab === "sessions" && (
          <section class="section" aria-label="会话管理">
            <label class="field">
              所属用户
              <select
                aria-label="所属用户"
                value={sessionUser}
                onChange={(event) => setSessionUser(event.currentTarget.value)}
              >
                <option value="">全部用户</option>
                {users.map((user) => (
                  <option value={user.id}>{user.username}</option>
                ))}
              </select>
            </label>
            <p class="hint">离线会话仍占名额；结束会话会释放名额并关闭页面，保留浏览器登录资料。</p>
            {visibleSessions.length === 0 && <p class="empty">没有会话。</p>}
            <ul class="list">
              {visibleSessions.map((session) => (
                <Row
                  key={session.sid}
                  title={`${session.username} · ${session.label}`}
                  mark={session.currentDevice && <span class="badge">当前设备</span>}
                  actions={
                    <button
                      type="button"
                      class="btn quiet danger"
                      disabled={busy}
                      onClick={() => void endSession(session)}
                    >
                      结束会话
                    </button>
                  }
                >
                  <p class="hint">
                    {session.profileName} · {session.online ? "在线" : "离线"} ·{" "}
                    {session.running ? "页面运行中" : "已休眠"}
                  </p>
                  <p class="hint">创建于 {new Date(session.createdAt).toLocaleString()}</p>
                </Row>
              ))}
            </ul>
          </section>
        )}
        {tab === "resources" && overview && (
          <section class="section" aria-label="服务资源">
            <dl class="admin-resources">
              {resources.map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <p class="hint">
              资源每 5 秒更新；新建和恢复会话仍受可用内存限制。离线页面 15
              分钟后回收，无会话使用的浏览器空闲 15 分钟后退出。
            </p>
          </section>
        )}
      </div>
      {dialog}
    </Panel>
  );
}
