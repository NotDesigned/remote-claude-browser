import { useEffect, useState } from "preact/hooks";
import { GATE_PATH } from "./api";
import { useAsyncAction } from "./async-action";
import { Panel, useConfirm } from "./panel";
import { Loading, Notices, Row } from "./ui";
import {
  changeMyPassword,
  endMyBrowserSession,
  myBrowserSessions,
  type FrontendUser,
  type MyBrowserSession,
  myAccount,
  type MyAccount,
} from "./users";

export function AccountPanel({
  user,
  currentSid,
  onClose,
  onSessionEnded,
  initialNotice,
}: {
  user: FrontendUser;
  currentSid?: string;
  onClose(): void;
  onSessionEnded(sid: string): void;
  /** Shown when the panel opens, e.g. after linking single sign-on. */
  initialNotice?: string;
}) {
  const { confirm, dialog } = useConfirm();
  const [sessions, setSessions] = useState<MyBrowserSession[] | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, notice, setError, setNotice, run } = useAsyncAction(initialNotice ?? null);
  // What sign-in methods the account has decides which password section shows: wait for it.
  const [account, setAccount] = useState<MyAccount | "loading" | { failed: string }>("loading");
  const [accountAttempt, setAccountAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setAccount("loading");
    void myAccount().then(
      (result) => {
        if (active) setAccount(result);
      },
      (failure: Error) => {
        if (active) setAccount({ failed: failure.message || "读取账号信息失败。" });
      },
    );
    return () => {
      active = false;
    };
  }, [accountAttempt]);
  useEffect(() => {
    let active = true;
    void myBrowserSessions()
      .then((result) => {
        if (active) setSessions(result);
      })
      .catch((failure) => {
        if (active) setError((failure as Error).message);
      });
    return () => {
      active = false;
    };
  }, []);
  const endSession = async (session: MyBrowserSession) => {
    if (
      busy ||
      !(await confirm({
        title: `结束「${session.label}」？`,
        message: "此会话中的网页会关闭，浏览器配置的网站登录和数据会保留。",
        confirmLabel: "结束会话",
        danger: true,
      }))
    )
      return;
    await run(async () => {
      await endMyBrowserSession(session.sid);
      setSessions((items) => items!.filter((item) => item.sid !== session.sid));
      setNotice("会话已结束，浏览器配置已保留。");
      onSessionEnded(session.sid);
    });
  };
  const loaded = typeof account === "object" && !("failed" in account) ? account : null;
  return (
    <Panel
      onClose={onClose}
      titleId="account-panel-title"
      title="我的账号"
      description={`${user.username} · ${user.role === "admin" ? "管理员" : "普通用户"}`}
      descriptionId="account-panel-description"
      closeLabel="关闭我的账号"
    >
      <div class="dialog-body">
        <Notices errors={[error]} notice={notice} />
        <section class="section" aria-labelledby="account-sessions-title">
          <div class="section-head">
            <h3 id="account-sessions-title">我的浏览器会话</h3>
            <button
              type="button"
              class="btn quiet"
              disabled={busy}
              onClick={() => {
                setError(null);
                void myBrowserSessions()
                  .then(setSessions)
                  .catch((failure) => setError((failure as Error).message));
              }}
            >
              刷新
            </button>
          </div>
          <p class="hint">
            包括你在其他设备打开的会话。同一配置共享网站登录；结束会话不会退出网站账号。
          </p>
          {sessions === null ? (
            <Loading>正在加载会话…</Loading>
          ) : sessions.length === 0 ? (
            <p class="empty">暂无浏览器会话。</p>
          ) : (
            <ul class="list">
              {sessions.map((session) => (
                <Row
                  key={session.sid}
                  title={session.label}
                  actions={
                    <button
                      type="button"
                      class="btn quiet danger"
                      disabled={busy}
                      aria-label={`结束会话「${session.label}」`}
                      onClick={() => void endSession(session)}
                    >
                      结束
                    </button>
                  }
                >
                  <p class="hint">
                    {session.profileName} · {session.online ? "在线" : "休眠"} ·{" "}
                    {session.sid === currentSid
                      ? "当前页面"
                      : session.currentDevice
                        ? "本设备"
                        : "其他设备"}
                  </p>
                </Row>
              ))}
            </ul>
          )}
        </section>
        {account === "loading" && (
          <div class="section">
            <Loading>正在读取账号信息…</Loading>
          </div>
        )}
        {typeof account === "object" && "failed" in account && (
          <div class="section">
            <p class="message" data-tone="bad" role="alert">
              <span>无法读取账号信息：{account.failed}</span>
              <button
                type="button"
                class="btn"
                onClick={() => setAccountAttempt((value) => value + 1)}
              >
                重试
              </button>
            </p>
          </div>
        )}
        {loaded?.sso && (
          <section class="section" aria-labelledby="account-sso-title">
            <h3 id="account-sso-title">单点登录</h3>
            {loaded.sso.linked.length > 0 ? (
              <p class="hint">
                已绑定{loaded.sso.linked[0]!.email ? `：${loaded.sso.linked[0]!.email}` : ""}
                。可以在登录页点「
                {loaded.sso.label}」登录。
              </p>
            ) : (
              <>
                <p class="hint">
                  绑定后可以在登录页点「{loaded.sso.label}」登录，原来的用户名和密码继续可用。
                </p>
                <div class="actions">
                  <a class="btn" href="/gate/oidc/link">
                    绑定单点登录账号
                  </a>
                </div>
              </>
            )}
          </section>
        )}
        {loaded && !loaded.hasPassword ? (
          <section class="section" aria-labelledby="account-password-title">
            <h3 id="account-password-title">密码</h3>
            <p class="hint">
              这个账户通过单点登录创建，没有本地密码。需要用户名和密码登录时，请管理员为你设置密码。
            </p>
          </section>
        ) : loaded ? (
          <form
            class="section"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await changeMyPassword(currentPassword, password);
                window.location.assign(GATE_PATH);
              });
            }}
          >
            <h3>修改密码</h3>
            <p class="hint">
              修改后所有设备需要重新登录工作台，浏览器内的网站登录和 remote-cc
              连接不变。要撤销连接，请在「网络与接入」→「remote-cc」中点「断开」。
            </p>
            <label class="field">
              当前密码
              <input
                type="password"
                autoComplete="current-password"
                required
                value={currentPassword}
                disabled={busy}
                onInput={(event) => setCurrentPassword(event.currentTarget.value)}
              />
            </label>
            <label class="field">
              新密码
              <input
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                value={password}
                disabled={busy}
                onInput={(event) => setPassword(event.currentTarget.value)}
              />
            </label>
            <div class="actions">
              <button type="submit" class="btn primary" disabled={busy}>
                修改密码并重新登录
              </button>
            </div>
          </form>
        ) : null}
      </div>
      {dialog}
    </Panel>
  );
}
