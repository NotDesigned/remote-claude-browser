import { useEffect, useState } from "preact/hooks";
import { useAsyncAction } from "./async-action";
import { Panel, useConfirm } from "./panel";
import { FormCard, FormEnd, Loading, Notices, Row } from "./ui";
import { usePolling } from "./polling";
import { adminMailboxApi, mailboxLabel } from "./mailboxes";
import {
  actAs,
  createUser,
  deleteUser,
  adminOverview,
  endAdminSession,
  type AdminOverview,
  type AdminSession,
  updateUser,
  type FrontendUser,
  type ManagedUser,
  type NewUser,
  type UserChanges,
  type UserRole,
} from "./users";

/** A number field: empty is null. */
const countOrNull = (value: string) => (value === "" ? null : Number(value));
const countField = (value: number | null | undefined) => (value == null ? "" : String(value));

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
      class="card stack"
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
      )}
      {error && (
        <p class="message" data-tone="bad" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Makes a user, or changes one: only what differs from when the form opened is sent. */
function UserForm(props: {
  user?: ManagedUser;
  /** Nobody locks themselves out. */
  self?: boolean;
  keepOfflineDefault?: number;
  busy: boolean;
  onCreate?(user: NewUser): void;
  onChange?(changes: UserChanges): void;
  onDelete?(): void;
  onCancel(): void;
}) {
  const { busy } = props;
  const [user] = useState(props.user);
  const [username, setUsername] = useState(user?.username ?? "");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<UserRole>(user?.role ?? "user");
  const [enabled, setEnabled] = useState(user?.enabled ?? true);
  const [maxSessions, setMaxSessions] = useState(countField(user?.maxSessions));
  const [keepOffline, setKeepOffline] = useState(countField(user?.keepOffline));
  const fields = {
    username: username.trim(),
    role,
    maxSessions: countOrNull(maxSessions),
    keepOffline: countOrNull(keepOffline),
  };
  const changes: UserChanges = {
    ...(password ? { password } : {}),
    ...Object.fromEntries(
      Object.entries({ ...fields, enabled }).filter(
        ([name, value]) => user && value !== user[name as keyof ManagedUser],
      ),
    ),
  };
  return (
    <FormCard
      title={user ? `编辑「${user.username}」` : "新建用户"}
      onSubmit={() => (user ? props.onChange!(changes) : props.onCreate!({ ...fields, password }))}
      onCancel={props.onCancel}
    >
      <div class="columns">
        <div class="stack">
          <label class="field">
            用户名
            <input
              name="username"
              autoComplete="off"
              autoCapitalize="none"
              spellcheck={false}
              required
              maxLength={64}
              value={username}
              disabled={busy}
              onInput={(event) => setUsername(event.currentTarget.value)}
            />
          </label>
          <label class="field">
            {user ? "新密码（留空则保持）" : "初始密码"}
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              required={!user}
              value={password}
              disabled={busy}
              onInput={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
          <label class="field">
            权限
            <select
              name="role"
              value={role}
              disabled={busy}
              onChange={(event) => setRole(event.currentTarget.value as UserRole)}
            >
              <option value="user">普通用户</option>
              <option value="admin">管理员</option>
            </select>
          </label>
        </div>
        <div class="stack">
          <label class="field">
            会话上限（留空不限）
            <input
              type="number"
              min="0"
              step="1"
              value={maxSessions}
              disabled={busy}
              onInput={(event) => setMaxSessions(event.currentTarget.value)}
            />
          </label>
          <p class="hint">在线和休眠的会话都算，0 禁止新建。</p>
          <label class="field">
            离线保留（留空用默认）
            <input
              type="number"
              min="0"
              step="1"
              value={keepOffline}
              disabled={busy}
              onInput={(event) => setKeepOffline(event.currentTarget.value)}
            />
          </label>
          <p class="hint">
            设备都断开后仍保留页面的会话数，默认 {props.keepOfflineDefault ?? "—"} 个，0 很快休眠。
          </p>
          {user && (
            <>
              <label class="check">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy || props.self}
                  onChange={(event) => setEnabled(event.currentTarget.checked)}
                />
                启用账号
              </label>
              {!enabled && (
                <p class="hint">立即结束会话，停止私有 CPA 和 API Key；数据和授权保留。</p>
              )}
            </>
          )}
        </div>
      </div>
      <FormEnd
        busy={busy}
        disabled={user && Object.keys(changes).length === 0}
        submit={busy ? "处理中…" : user ? "保存更改" : "创建用户"}
        onCancel={props.onCancel}
      >
        {user && !props.self && (
          <button class="btn quiet danger" type="button" disabled={busy} onClick={props.onDelete}>
            删除用户与数据
          </button>
        )}
      </FormEnd>
    </FormCard>
  );
}

const gigabytes = (value: number | null) =>
  value === null ? "—" : `${(value / 1024 ** 3).toFixed(1)} GB`;

/** What the server has and what it is doing: how full it is first, then how much there is. */
function Resources({ resources, sessions, runningProfiles }: AdminOverview) {
  const { cpuPercent } = resources;
  const meters: [string, string, number | null, number | null][] = [
    [
      "服务内存",
      `${gigabytes(resources.browserMemoryBytes)} / ${gigabytes(resources.browserMemoryLimitBytes)}`,
      resources.browserMemoryBytes,
      resources.browserMemoryLimitBytes,
    ],
    [
      "整机内存",
      `${gigabytes(resources.memoryUsedBytes)} / ${gigabytes(resources.memoryTotalBytes)}`,
      resources.memoryUsedBytes,
      resources.memoryTotalBytes,
    ],
    [
      "整机 CPU",
      `${cpuPercent === null ? "—" : `${cpuPercent.toFixed(1)}%`} · ${resources.cpuCount} 核`,
      cpuPercent,
      100,
    ],
  ];
  const counts: [string, number][] = [
    ["运行中的浏览器", runningProfiles],
    ["运行中的会话", sessions.filter((session) => session.running).length],
    ["全部会话", resources.clientsAllocated],
    ["在线设备", resources.clientsOnline],
  ];
  return (
    <section class="section" aria-label="服务资源">
      <dl class="admin-resources">
        {meters.map(([name, value, used, total]) => (
          <div key={name} class="meter">
            <dt>{name}</dt>
            <dd>
              {value}
              <progress
                aria-label={name}
                max={total ?? 1}
                value={total === null ? 0 : (used ?? 0)}
              />
            </dd>
          </div>
        ))}
        {counts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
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
  // Every 5 s: a failed poll shows until one succeeds, apart from the actions' own messages.
  const polled = usePolling(adminOverview, 5000);
  const overview = polled.data ?? null;
  const users = overview?.users ?? [];
  const [tab, setTab] = useState<"users" | "sessions" | "resources">("users");
  const [sessionUser, setSessionUser] = useState("");
  /** The one form open: a new user, or the user of this id. */
  const [form, setForm] = useState<{ user?: string } | null>(null);
  const loading = polled.data === undefined && polled.error === null;
  const { busy, error, notice, setNotice, run } = useAsyncAction();
  const close = () => setForm(null);

  // Through the poller, so an older poll still in flight cannot overwrite the result.
  const reload = () => polled.refresh();
  /** Changes the users, closes the form and says what happened. */
  const change = (action: () => Promise<string>) =>
    run(async () => {
      const done = await action();
      setNotice(done);
      close();
      onChanged();
      await reload();
    });
  const create = (user: NewUser) =>
    void change(async () => `已创建用户「${(await createUser(user)).username}」。`);
  const update = (id: string, changes: UserChanges) =>
    void change(async () => {
      await updateUser(id, changes);
      return "更改已保存。";
    });
  const remove = async (user: ManagedUser) => {
    if (
      busy ||
      !(await confirm({
        title: `删除用户「${user.username}」及其数据？`,
        message: [
          "这会永久删除浏览器资料、私有代理来源、私有 CPA 授权和个人 API Key，无法恢复。",
          "需要保留资料时，请改用停用。",
        ],
        confirmLabel: "删除用户与数据",
        danger: true,
      }))
    )
      return;
    await change(async () => {
      await deleteUser(user.id);
      return "用户及其数据已删除。";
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
  const visibleSessions =
    overview?.sessions.filter((session) => !sessionUser || session.userId === sessionUser) ?? [];

  return (
    <Panel
      wide
      onClose={onClose}
      titleId="user-panel-title"
      title="管理后台"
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
      </nav>
      <div class="dialog-body">
        <Notices errors={[error]} polled={polled} notice={notice} />
        {/* Kept while another tab shows, with what has been typed. */}
        <div hidden={tab !== "users"}>
          <section class="section" aria-label="前端用户" aria-busy={busy || loading}>
            {users.length > 0 && (
              <div class="section-head">
                <h3>用户 · {users.length}</h3>
                {!form && (
                  <button type="button" class="btn" disabled={busy} onClick={() => setForm({})}>
                    新建用户
                  </button>
                )}
              </div>
            )}
            {loading && <Loading>正在加载用户…</Loading>}
            {form && !form.user && (
              <UserForm
                busy={busy}
                keepOfflineDefault={overview?.keepOfflineDefault}
                onCreate={create}
                onCancel={close}
              />
            )}
            <ul class="list">
              {users.map((user) =>
                form?.user === user.id ? (
                  <li key={user.id}>
                    <UserForm
                      user={user}
                      self={user.id === current.id}
                      busy={busy}
                      keepOfflineDefault={overview?.keepOfflineDefault}
                      onChange={(changes) => update(user.id, changes)}
                      onDelete={() => void remove(user)}
                      onCancel={close}
                    />
                    <UserMailboxes userId={user.id} enabled={user.enabled} />
                  </li>
                ) : (
                  <Row
                    key={user.id}
                    title={user.username}
                    mark={
                      <>
                        {user.id === current.id && <span class="badge">当前用户</span>}
                        {!user.enabled && (
                          <span class="badge" data-tone="warn">
                            已停用
                          </span>
                        )}
                      </>
                    }
                    actions={
                      <>
                        {user.sessionCount > 0 && (
                          <button
                            type="button"
                            class="btn"
                            aria-label={`查看「${user.username}」的会话`}
                            onClick={() => {
                              setSessionUser(user.id);
                              setTab("sessions");
                            }}
                          >
                            查看会话
                          </button>
                        )}
                        {user.enabled && user.id !== current.id && (
                          <button
                            type="button"
                            class="btn"
                            disabled={busy}
                            aria-label={`以「${user.username}」的身份进入`}
                            onClick={() => void run(() => actAs(user.id))}
                          >
                            以此身份进入
                          </button>
                        )}
                        <button
                          type="button"
                          class="btn"
                          disabled={busy}
                          aria-label={`编辑用户「${user.username}」`}
                          onClick={() => setForm({ user: user.id })}
                        >
                          编辑
                        </button>
                      </>
                    }
                  >
                    <p class="hint">
                      {[
                        user.role === "admin" ? "管理员" : "普通用户",
                        user.enabled && (user.onlineSessions > 0 ? "在线" : "离线"),
                        typeof user.sso === "string" &&
                          `单点登录${user.sso ? `（${user.sso}）` : ""}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    <p class="hint">
                      {user.profileCount} 个配置 · {user.onlineSessions} 在线 / {user.sessionCount}{" "}
                      个会话
                      {user.maxSessions !== null && ` · 上限 ${user.maxSessions}`}
                      {user.keepOffline !== null && ` · 离线保留 ${user.keepOffline}`}
                    </p>
                  </Row>
                ),
              )}
            </ul>
          </section>
        </div>
        {tab === "sessions" && (
          <section class="section" aria-label="会话管理">
            {!!overview?.sessions.length && (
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
            )}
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
        {tab === "resources" && overview && <Resources {...overview} />}
      </div>
      {dialog}
    </Panel>
  );
}
