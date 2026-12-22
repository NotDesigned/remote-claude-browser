import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { writeLocalClipboard } from "./chrome/clipboard";
import { ExitHealthDetails } from "./exit-health";
import type { FrontendUser } from "./users";
import { useAsyncAction } from "./async-action";
import { useConfirm } from "./panel";
import { Loading, Notices, Row } from "./ui";
import { readItem, removeItem, sessionArea, writeItem } from "./storage";
import {
  cpaApi,
  proxyApi,
  type CpaCredential,
  type CpaInstance,
  type CpaKey,
  type CpaPendingOAuth,
  type CpaBrowserAuthorization,
  type ProxyInfo,
} from "./network-api";

const INSTANCE_STATUS = { running: "运行中", stopped: "已停止", missing: "未就绪" } as const;
const AUTHORIZATION = {
  ready: "已就绪",
  empty: "尚未添加",
  "needs-binding": "需要设置出口",
  unavailable: "不可用或已停用",
  unknown: "未检查",
} as const;
const EGRESS = {
  healthy: "可用",
  error: "检查失败",
  checking: "检查中",
  unchecked: "未检查",
} as const;

function ProxySelect({
  proxies,
  value,
  disabled,
  label,
  placeholder,
  onChange,
}: {
  proxies: ProxyInfo[];
  value: string;
  disabled: boolean;
  label: string;
  placeholder: string;
  onChange(value: string): void;
}) {
  return (
    <label class="field">
      {label}
      <select
        value={proxies.some((proxy) => proxy.id === value) ? value : ""}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        <option value="" disabled>
          {placeholder}
        </option>
        {proxies.map((proxy) => (
          <option key={proxy.id} value={proxy.id}>
            {proxy.name} · {proxy.visibility === "shared" ? "共享" : "私有"}
          </option>
        ))}
      </select>
    </label>
  );
}

export function CpaPanel({
  user,
  browserProxyId,
  open,
  browserSessionId,
  onOpenBrowser,
  onChooseBrowser,
}: {
  user: FrontendUser;
  browserProxyId?: string | null;
  open: boolean;
  browserSessionId?: string;
  onOpenBrowser(): void;
  onChooseBrowser(authorization: CpaBrowserAuthorization): void;
}) {
  const [instances, setInstances] = useState<CpaInstance[]>([]);
  const [selected, setSelected] = useState("");
  const [proxies, setProxies] = useState<ProxyInfo[]>([]);
  const [credentials, setCredentials] = useState<CpaCredential[]>([]);
  const [keys, setKeys] = useState<CpaKey[]>([]);
  const [loading, setLoading] = useState(true);
  const { busy, error, notice, setError, setNotice, run } = useAsyncAction();
  const { confirm, dialog } = useConfirm();
  const [oauth, setOAuth] = useState<CpaPendingOAuth | null>(null);
  const oauthRef = useRef(oauth);
  oauthRef.current = oauth;
  const [oauthProxy, setOAuthProxy] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [keyName, setKeyName] = useState("");
  const [issuedKey, setIssuedKey] = useState<(CpaKey & { token: string }) | null>(null);
  useLayoutEffect(() => {
    if (!open) setIssuedKey(null);
  }, [open, issuedKey]);
  const instance = instances.find((item) => item.id === selected);
  const draftKey = `mirror-cpa-callback:${user.id}:${selected}:${oauth?.state ?? ""}`;
  const callback = drafts[draftKey] ?? readItem(sessionArea(), draftKey) ?? "";
  const setCallback = (value: string) => {
    setDrafts((previous) => ({ ...previous, [draftKey]: value }));
    if (value) writeItem(sessionArea(), draftKey, value);
    else removeItem(sessionArea(), draftKey);
  };
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const detailRequest = useRef(0);
  const preferredOAuthProxy = oauthProxy ?? browserProxyId ?? "";
  const selectedOAuthProxy = proxies.some((proxy) => proxy.id === preferredOAuthProxy)
    ? preferredOAuthProxy
    : "";
  const reloadInstances = async () => {
    const result = await cpaApi.instances();
    setInstances(result.instances);
    setSelected(
      (previous) =>
        previous ||
        result.instances.find((item) => item.ownerId === user.id && item.scope === "user")?.id ||
        result.instances[0]?.id ||
        "",
    );
    return result.instances;
  };
  const reloadDetails = async (item: CpaInstance) => {
    const request = ++detailRequest.current;
    const [savedKeys, savedCredentials, pending] = await Promise.all([
      cpaApi.keys(item.id),
      item.canManage && item.status === "running"
        ? cpaApi.credentials(item.id)
        : Promise.resolve({ credentials: [] }),
      item.canManage ? cpaApi.pendingOAuth(item.id) : Promise.resolve({ sessions: [] }),
    ]);
    if (selectedRef.current === item.id && detailRequest.current === request) {
      setKeys(savedKeys.keys);
      setCredentials(savedCredentials.credentials);
      const saved = pending.sessions.at(-1) ?? null;
      if (!saved && oauthRef.current) setCallback("");
      setOAuth(saved);
      if (saved) setOAuthProxy(saved.proxyId);
    }
  };
  useEffect(() => {
    if (!open) return;
    void Promise.all([
      reloadInstances(),
      proxyApi.proxies().then((result) => setProxies(result.proxies)),
    ])
      .then(([items]) => {
        const current = items.find((item) => item.id === selectedRef.current);
        if (current) return reloadDetails(current);
      })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setLoading(false));
  }, [open]);
  useLayoutEffect(() => {
    setCredentials([]);
    setKeys([]);
    setOAuth(null);
    setIssuedKey(null);
    setError(null);
    setNotice(null);
    if (instance)
      void reloadDetails(instance).catch((reason: Error) => {
        if (selectedRef.current === instance.id) setError(reason.message);
      });
    return () => {
      detailRequest.current++;
    };
  }, [selected, instance?.status]);
  const create = (scope: CpaInstance["scope"]) =>
    void run(async () => {
      const result = await cpaApi.create(scope);
      await reloadInstances();
      setSelected(result.instance.id);
      setNotice("实例已创建，启动后可添加授权。");
    });
  const startStop = () =>
    void run(async () => {
      if (instance!.status === "running") await cpaApi.stop(instance!.id);
      else await cpaApi.start(instance!.id);
      await reloadInstances();
    });
  const credentialsChanged = async () => {
    await reloadInstances();
    await reloadDetails(instance!);
  };

  const running = instance?.status === "running";
  return (
    <div aria-busy={busy || loading}>
      <Notices errors={[error]} notice={notice} />
      <section class="section">
        <p class="hint">CPA 授权独立于浏览器网站登录。每个专用实例保存自己的凭据和 API Key。</p>
        {loading && <Loading>正在读取 CPA 实例…</Loading>}
        {!loading && instances.length === 0 && (
          <p class="empty">还没有 CPA 实例，可以先创建自己的实例。</p>
        )}
        <div class="section-head">
          {instances.length > 0 && (
            <nav class="segmented" aria-label="CPA 实例">
              {instances.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={selected === item.id}
                  disabled={busy}
                  onClick={() => setSelected(item.id)}
                >
                  {item.scope === "shared"
                    ? "共享实例"
                    : item.ownerId === user.id
                      ? "我的实例"
                      : "专用实例"}{" "}
                  <span class="hint">{INSTANCE_STATUS[item.status]}</span>
                </button>
              ))}
            </nav>
          )}
          <div class="actions">
            {!instances.some((item) => item.scope === "user" && item.ownerId === user.id) && (
              <button
                type="button"
                class="btn"
                disabled={busy || loading}
                onClick={() => create("user")}
              >
                创建我的 CPA 实例
              </button>
            )}
            {user.role === "admin" && !instances.some((item) => item.scope === "shared") && (
              <button
                type="button"
                class="btn"
                disabled={busy || loading}
                onClick={() => create("shared")}
              >
                创建共享 CPA 实例
              </button>
            )}
            <button
              type="button"
              class="btn quiet"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const items = await reloadInstances();
                  const item = items.find((entry) => entry.id === selected);
                  if (item) await reloadDetails(item);
                })
              }
            >
              刷新实例
            </button>
          </div>
        </div>
      </section>
      {instance && (
        <>
          <section class="section" aria-labelledby="cpa-instance-title">
            <div class="section-head">
              <h3 id="cpa-instance-title">
                {instance.scope === "shared" ? "共享 CPA" : "专用 CPA"}
              </h3>
              {instance.canManage && (
                <button
                  type="button"
                  class={running ? "btn" : "btn primary"}
                  disabled={busy}
                  onClick={startStop}
                >
                  {running ? "停止实例" : "启动实例"}
                </button>
              )}
            </div>
            <dl class="facts">
              <div>
                <dt>进程</dt>
                <dd>{running ? "运行中" : "未运行"}</dd>
              </div>
              <div>
                <dt>授权</dt>
                <dd>{AUTHORIZATION[instance.authorization ?? "unknown"]}</dd>
              </div>
              <div>
                <dt>出口</dt>
                <dd>{EGRESS[instance.egress ?? "unchecked"]}</dd>
              </div>
            </dl>
            {instance.authorizing && <p class="hint">正在添加授权，已有授权可继续调用。</p>}
            <p class="hint">
              {instance.scope === "shared"
                ? "共享账号池由管理员维护。每个用户管理自己的调用 Key；管理员可查看归属并撤销。"
                : "此实例属于你，授权凭据仅由你管理。浏览器网页登录与 CPA 授权互相独立。"}
              {instance.canManage &&
                "原生管理页用于实例配置、统计和诊断。对外调用 Key、Claude 授权和出口绑定在此工作台管理。"}
            </p>
            {instance.canManage && running && (
              <div class="actions">
                <button
                  type="button"
                  class="btn"
                  onClick={() =>
                    window.open(
                      `/api/cpa/instances/${encodeURIComponent(instance.id)}/manage/management.html`,
                      "_blank",
                      "noopener,noreferrer",
                    )
                  }
                >
                  打开原生管理页面
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await cpaApi.check(instance.id);
                      await credentialsChanged();
                      setNotice(
                        "出口检查已完成，不会发起模型生成。授权额度与上游账号状态仍以实际调用为准。",
                      );
                    })
                  }
                >
                  检查出口
                </button>
                {instance.authorizing && (
                  <button
                    type="button"
                    class="btn"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await cpaApi.cancelOAuth(instance.id);
                        setOAuth(null);
                        setCallback("");
                        await credentialsChanged();
                        setNotice("待完成授权已取消。");
                      })
                    }
                  >
                    取消待完成授权
                  </button>
                )}
              </div>
            )}
          </section>
          {instance.canManage && (
            <section class="section" aria-labelledby="cpa-credentials-title">
              <h3 id="cpa-credentials-title">授权凭据 · {credentials.length}</h3>
              {credentials.length === 0 && (
                <p class="empty">尚未添加授权。完成 Claude 授权后，账号和出口会显示在这里。</p>
              )}
              <ul class="list">
                {credentials.map((credential) => (
                  <Row
                    key={credential.name}
                    title={credential.email || credential.label || credential.name}
                    mark={<span class="badge">{credential.provider}</span>}
                    actions={
                      <>
                        <button
                          type="button"
                          class="btn"
                          disabled={
                            busy || !running || (credential.disabled && credential.needsBinding)
                          }
                          onClick={() =>
                            void run(async () => {
                              await cpaApi.credentialStatus(
                                instance.id,
                                credential.name,
                                !credential.disabled,
                              );
                              await credentialsChanged();
                            })
                          }
                        >
                          {credential.disabled ? "启用凭据" : "停用凭据"}
                        </button>
                        <button
                          type="button"
                          class="btn quiet danger"
                          disabled={busy || !running}
                          onClick={async () => {
                            if (
                              await confirm({
                                title: `删除凭据「${credential.email || credential.name}」？`,
                                message: "删除后需要重新授权才能使用这个账号。",
                                confirmLabel: "删除凭据",
                                danger: true,
                              })
                            )
                              void run(async () => {
                                await cpaApi.removeCredential(instance.id, credential.name);
                                await credentialsChanged();
                              });
                          }}
                        >
                          删除凭据
                        </button>
                      </>
                    }
                  >
                    <p class="hint">
                      {credential.needsBinding
                        ? "需要设置出口，暂不可调用"
                        : credential.disabled
                          ? "已停用"
                          : credential.unavailable
                            ? "凭据不可用"
                            : credential.status || "已启用"}
                    </p>
                    <ExitHealthDetails health={credential.exitHealth} />
                    {credential.timeZone && (
                      <p class="hint">
                        授权时区：{credential.timeZone} · 当地时间：
                        {new Date().toLocaleString("zh-CN", { timeZone: credential.timeZone })}
                      </p>
                    )}
                    <div class="stack">
                      {" "}
                      <ProxySelect
                        proxies={proxies}
                        value={credential.proxyId ?? ""}
                        disabled={busy || !running}
                        label={`凭据「${credential.name}」的代理`}
                        placeholder={
                          credential.proxyId ? "当前节点不可用，请重新选择" : "请选择节点"
                        }
                        onChange={async (proxyId) => {
                          if (
                            credential.proxyId &&
                            credential.proxyId !== proxyId &&
                            !(await confirm({
                              title: "更换凭据的出口？",
                              message: "频繁更换账号出口可能触发平台风控。确认理解影响并切换？",
                              confirmLabel: "切换出口",
                            }))
                          )
                            return;
                          void run(async () => {
                            await cpaApi.credentialProxy(instance.id, credential.name, proxyId);
                            await credentialsChanged();
                            setNotice("凭据出口和时区已更新。");
                          });
                        }}
                      />
                      {!credential.proxyId && (
                        <p class="hint">此凭据不会使用部署默认出口。选择节点后，再启用凭据。</p>
                      )}
                    </div>{" "}
                  </Row>
                ))}
              </ul>
            </section>
          )}
          <div class={instance.canManage ? "section columns" : "section"}>
            {instance.canManage && (
              <section class="stack" aria-labelledby="cpa-oauth-title">
                <h3 id="cpa-oauth-title">添加 Claude 授权</h3>
                <ProxySelect
                  proxies={proxies}
                  value={selectedOAuthProxy}
                  disabled={busy || !running}
                  label="授权使用的代理"
                  placeholder="请选择节点"
                  onChange={(proxyId) => {
                    setOAuthProxy(proxyId);
                    setOAuth(null);
                  }}
                />
                <p class="hint">
                  {proxies.some((proxy) => proxy.id === browserProxyId)
                    ? "默认使用当前浏览器配置的出口，可单独更改。"
                    : "请先选择授权使用的节点。"}
                </p>
                <div class="actions">
                  <button
                    type="button"
                    class="btn primary"
                    disabled={busy || !running || !selectedOAuthProxy || !!oauth}
                    onClick={() =>
                      void run(async () => {
                        setOAuth({
                          ...(await cpaApi.oauth(instance.id, selectedOAuthProxy)),
                          proxyId: selectedOAuthProxy,
                        });
                        setCallback("");
                        await reloadInstances();
                      })
                    }
                  >
                    生成 Claude 授权链接
                  </button>
                </div>
                {oauth && oauth.proxyId === selectedOAuthProxy && (
                  <>
                    <div class="actions">
                      <button
                        type="button"
                        class="btn primary"
                        disabled={busy || !browserSessionId || browserProxyId !== oauth.proxyId}
                        onClick={() =>
                          void run(async () => {
                            await cpaApi.openOAuth(browserSessionId!, instance.id, oauth.state);
                            onOpenBrowser();
                          })
                        }
                      >
                        在远程浏览器中打开授权页
                      </button>
                      {(!browserSessionId || browserProxyId !== oauth.proxyId) && (
                        <button
                          type="button"
                          class="btn"
                          disabled={busy}
                          onClick={() =>
                            onChooseBrowser({
                              userId: user.id,
                              instanceId: instance.id,
                              state: oauth.state,
                              proxyId: oauth.proxyId,
                            })
                          }
                        >
                          选择同出口浏览器
                        </button>
                      )}
                    </div>
                    <p class="hint">
                      远程浏览器会自动提交匹配的授权回调。也可在这里粘贴完整回调 URL 或授权码。
                    </p>
                    <label class="field">
                      授权回调 URL 或授权码
                      <textarea
                        rows={3}
                        value={callback}
                        spellcheck={false}
                        onInput={(event) => setCallback(event.currentTarget.value)}
                        disabled={busy}
                      />
                    </label>
                    <div class="actions">
                      <button
                        type="button"
                        class="btn"
                        disabled={busy || !callback.trim()}
                        onClick={() =>
                          void run(async () => {
                            const value = callback.trim();
                            await cpaApi.oauthCallback(instance.id, {
                              state: oauth.state,
                              ...(/^https?:\/\//i.test(value)
                                ? { redirectUrl: value }
                                : { code: value }),
                            });
                            setCallback("");
                            setNotice("回调已提交，可检查授权状态。");
                          })
                        }
                      >
                        提交授权回调
                      </button>
                      <button
                        type="button"
                        class="btn"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const status = await cpaApi.oauthStatus(instance.id, oauth.state);
                            if (status.status === "error")
                              throw new Error(status.error || "授权未完成。");
                            if (status.status === "ok") {
                              setCallback("");
                              await credentialsChanged();
                              setOAuth(null);
                              setNotice("Claude 授权已完成。");
                            } else setNotice("等待完成授权。");
                          })
                        }
                      >
                        检查授权状态
                      </button>
                    </div>
                  </>
                )}
              </section>
            )}
            <section class="stack" aria-labelledby="cpa-keys-title">
              <h3 id="cpa-keys-title">
                {instance.scope === "shared" && instance.canManage
                  ? "共享调用 Key"
                  : "我的 API Key"}
              </h3>
              <p class="hint">新 Key 归当前用户所有。停用或删除该用户后，其 Key 无法继续调用。</p>
              <label class="field">
                API Base URL
                <input readOnly value={`${window.location.origin}/v1`} />
              </label>
              <form
                class="field-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    const result = await cpaApi.createKey(instance.id, keyName.trim());
                    setIssuedKey(result.key);
                    setKeyName("");
                    await credentialsChanged();
                  });
                }}
              >
                <label class="field">
                  新 Key 名称
                  <input
                    value={keyName}
                    required
                    maxLength={80}
                    disabled={busy}
                    onInput={(event) => setKeyName(event.currentTarget.value)}
                  />
                </label>
                <button class="btn primary" type="submit" disabled={busy || !keyName.trim()}>
                  生成 API Key
                </button>
              </form>
              {issuedKey && (
                <div class="stack notable" role="status">
                  <label class="field">
                    新 API Key（仅此一次）
                    <textarea readOnly rows={3} value={issuedKey.token} />
                  </label>
                  <p class="hint">关闭面板后不再显示完整 Key，请先保存。</p>
                  <div class="actions">
                    <button
                      type="button"
                      class="btn"
                      onClick={() =>
                        void run(async () => {
                          await writeLocalClipboard(issuedKey.token);
                          setNotice("API Key 已复制。");
                        })
                      }
                    >
                      复制 Key
                    </button>
                    <button type="button" class="btn quiet" onClick={() => setIssuedKey(null)}>
                      已保存，隐藏
                    </button>
                  </div>
                </div>
              )}
              <ul class="list">
                {keys.map((key) => (
                  <Row
                    key={key.id}
                    title={key.name}
                    mark={<code class="hint">{key.prefix}…</code>}
                    actions={
                      <button
                        type="button"
                        class="btn quiet danger"
                        disabled={busy}
                        aria-label={`撤销 API Key「${key.name}」`}
                        onClick={async () => {
                          if (
                            await confirm({
                              title: `撤销 API Key「${key.name}」？`,
                              message: "使用它的客户端将无法继续调用。",
                              confirmLabel: "撤销 Key",
                              danger: true,
                            })
                          )
                            void run(async () => {
                              await cpaApi.removeKey(instance.id, key.id);
                              if (issuedKey?.id === key.id) setIssuedKey(null);
                              await credentialsChanged();
                            });
                        }}
                      >
                        撤销 Key
                      </button>
                    }
                  >
                    <p class="hint">
                      所有者：{key.userId === user.id ? "我" : (key.username ?? "已删除用户")}
                      {key.userId !== user.id && !key.username && `（${key.userId}）`}
                    </p>
                  </Row>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
      {dialog}
    </div>
  );
}
