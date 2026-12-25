import { useEffect, useRef, useState } from "preact/hooks";
import type {
  ExitHealth,
  FrontendUser,
  ProxyNodeInfo,
  ProxySourceChange,
  ProxySourceInfo,
  ProxySourceInput,
} from "@mirror/protocol";
import { useAsyncAction } from "./async-action";
import { useConfirm } from "./panel";
import { failureMessage } from "./polling";
import { FormCard, FormEnd, Loading, Notices, Row } from "./ui";
import { ExitHealthDetails } from "./exit-health";
import { proxyApi } from "./network-api";

/** Says which bound nodes a changed source no longer has, and what has to choose another one. */
function lostNodesMessage({ name, lost }: ProxySourceChange): string | null {
  if (!lost) return null;
  const shown = lost.nodes.slice(0, 3).join("」「");
  const more = lost.nodes.length > 3 ? `等 ${lost.nodes.length} 个节点` : "";
  const bound = [
    lost.profiles && `${lost.profiles} 个浏览器配置`,
    lost.credentials && `${lost.credentials} 个 CPA 授权`,
  ].filter(Boolean);
  return `「${name}」里已没有「${shown}」${more}。绑定它们的 ${bound.join("、")}失去出口，请重新选择节点。`;
}

/** Says which entries of the list were left out, and why. */
function skippedMessage({ skipped = [] }: ProxySourceChange): string {
  if (!skipped.length) return "";
  const shown = skipped.slice(0, 3).map(({ name, reason }) => `「${name}」（${reason}）`);
  return `有 ${skipped.length} 个节点不能用，没有导入：${shown.join("、")}${skipped.length > 3 ? "等" : ""}。`;
}

/** Imports a source, or changes one: its nodes stay unless something is put in their place. */
function SourceForm(props: {
  source?: ProxySourceInfo;
  admin: boolean;
  busy: boolean;
  onSave(input: ProxySourceInput): void;
  onCancel?(): void;
}) {
  const { source, busy } = props;
  const [name, setName] = useState(source?.name ?? "");
  const [visibility, setVisibility] = useState(source?.visibility ?? "private");
  const [subscription, setSubscription] = useState(source?.subscription ?? false);
  const [content, setContent] = useState("");
  const [url, setUrl] = useState("");
  return (
    <FormCard
      title={source ? `编辑「${source.name}」` : "导入代理来源"}
      onSubmit={() =>
        props.onSave({
          name: name.trim(),
          visibility,
          ...(subscription ? url.trim() && { url: url.trim() } : content.trim() && { content }),
        })
      }
      onCancel={props.onCancel}
    >
      <div class="columns">
        <div class="stack">
          <label class="field">
            来源名称
            <input
              value={name}
              maxLength={80}
              required
              disabled={busy}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>
          {props.admin && (
            <label class="field">
              可见范围
              <select
                value={visibility}
                disabled={busy}
                onChange={(event) =>
                  setVisibility(event.currentTarget.value as ProxySourceInput["visibility"])
                }
              >
                <option value="private">私有</option>
                <option value="shared">共享</option>
              </select>
            </label>
          )}
          {visibility === "private" && <p class="hint">只有所有者和管理员能用其中的节点。</p>}
          {!source && (
            <label class="field">
              导入方式
              <select
                value={subscription ? "url" : "content"}
                disabled={busy}
                onChange={(event) => setSubscription(event.currentTarget.value === "url")}
              >
                <option value="content">粘贴 YAML 或节点链接</option>
                <option value="url">订阅 URL</option>
              </select>
            </label>
          )}
        </div>
        {subscription ? (
          <label class="field">
            {source ? "替换订阅 URL（留空保留）" : "订阅 URL"}
            <input
              type="url"
              value={url}
              required={!source}
              disabled={busy}
              spellcheck={false}
              placeholder="https://…"
              onInput={(event) => setUrl(event.currentTarget.value)}
            />
          </label>
        ) : (
          <label class="field">
            {source ? "替换节点内容（留空保留）" : "节点内容"}
            <textarea
              rows={6}
              value={content}
              required={!source}
              disabled={busy}
              spellcheck={false}
              placeholder="Mihomo YAML 或每行一个节点链接"
              onInput={(event) => setContent(event.currentTarget.value)}
            />
          </label>
        )}
      </div>
      <FormEnd
        busy={busy}
        disabled={name.trim() === ""}
        submit={busy ? "处理中…" : source ? "保存来源" : "导入来源"}
        onCancel={props.onCancel}
      />
    </FormCard>
  );
}

export function ProxyPanel({ user, open }: { user: FrontendUser; open: boolean }) {
  const [sources, setSources] = useState<ProxySourceInfo[]>([]);
  const [proxies, setProxies] = useState<ProxyNodeInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const { busy, error, notice, setError, setNotice, run } = useAsyncAction();
  const { confirm, dialog } = useConfirm();
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The one form open: a new source, or the source of this id. */
  const [form, setForm] = useState<{ source?: string } | null>(null);
  const [health, setHealth] = useState<Record<string, ExitHealth>>({});

  // Only the newest load may fill the lists: an older one can finish after it.
  const loads = useRef(0);
  const reload = async () => {
    const load = ++loads.current;
    const [catalog, nodes] = await Promise.all([proxyApi.sources(), proxyApi.proxies()]);
    if (load !== loads.current) return;
    setSources(catalog.sources);
    setProxies(nodes.proxies);
    setHealth({});
  };
  const load = async () => {
    setLoadError(null);
    await reload().catch((failure) => setLoadError(failureMessage(failure)));
    setLoading(false);
  };
  // Loaded each time the tab is shown, not at page start.
  useEffect(() => {
    if (open) void load();
  }, [open]);
  const ownerLabel = (source: ProxySourceInfo) =>
    source.ownerId === user.id ? "你" : (source.ownerName ?? "已删除用户");
  const confirmChange = async (
    source: ProxySourceInfo,
    action: "delete" | "update" | "refresh",
  ) => {
    const { usage } = await proxyApi.usage(source.id);
    const question =
      action === "delete"
        ? `删除来源「${source.name}」及其节点？`
        : action === "refresh"
          ? `刷新「${source.name}」的订阅节点？`
          : `更改「${source.name}」的节点或可见范围？`;
    const impact =
      usage.profiles || usage.credentials
        ? `当前绑定 ${usage.profiles} 个浏览器配置、${usage.credentials} 个 CPA 授权。${
            action === "delete"
              ? "删除后，相关浏览器会话会关闭，CPA 授权失去出口，需要重新选择节点。"
              : "节点或可见范围发生变化时，相关浏览器会话会断开重连；不可用的节点需要重新选择。"
          }`
        : "当前没有浏览器配置或 CPA 授权绑定这些节点。";
    return confirm({
      title: question,
      message: `所有者：${ownerLabel(source)}。${impact}`,
      confirmLabel: action === "delete" ? "删除" : "继续",
      danger: action === "delete",
    });
  };
  const save = (input: ProxySourceInput, source?: ProxySourceInfo) =>
    void run(async () => {
      if (
        source &&
        (input.visibility !== source.visibility || input.content || input.url) &&
        !(await confirmChange(source, "update"))
      )
        return;
      const { source: changed } = source
        ? await proxyApi.update(source.id, input)
        : await proxyApi.create(input);
      setForm(null);
      await reload();
      setNotice((source ? "来源已更新。" : "代理来源已导入。") + skippedMessage(changed));
      setError(lostNodesMessage(changed));
    });

  const check = async (id: string) => {
    setHealth((all) => ({ ...all, [id]: { status: "checking" } }));
    try {
      const result = await proxyApi.check(id);
      setHealth((all) => ({ ...all, [id]: result.health }));
    } catch (failure) {
      setHealth((all) => ({
        ...all,
        [id]: { status: "error", checkedAt: Date.now(), error: (failure as Error).message },
      }));
    }
  };

  const sourceForm = (source?: ProxySourceInfo, onCancel?: () => void) => (
    <SourceForm
      key={source?.id ?? "new"}
      source={source}
      admin={user.role === "admin"}
      busy={busy}
      onSave={(input) => save(input, source)}
      onCancel={onCancel}
    />
  );
  const close = () => setForm(null);
  const loaded = !loading && !loadError;

  return (
    <div aria-busy={busy || loading}>
      <Notices errors={[error]} polled={{ error: loadError, refresh: load }} notice={notice} />
      <section class="section" aria-label="代理来源">
        {sources.length > 0 && (
          <div class="section-head">
            <h3>代理来源</h3>
            {!form && (
              <button type="button" class="btn" disabled={busy} onClick={() => setForm({})}>
                导入
              </button>
            )}
          </div>
        )}
        {loading && <Loading>正在加载代理来源…</Loading>}
        {form && !form.source
          ? sourceForm(undefined, close)
          : loaded && sources.length === 0 && sourceForm()}
        <ul class="list">
          {sources.map((source) =>
            form?.source === source.id ? (
              <li key={source.id}>{sourceForm(source, close)}</li>
            ) : (
              <Row
                key={source.id}
                title={source.name}
                mark={<span class="badge">{source.visibility === "shared" ? "共享" : "私有"}</span>}
                actions={
                  source.canManage && (
                    <>
                      <button
                        type="button"
                        class="btn"
                        disabled={busy}
                        aria-label={`编辑来源「${source.name}」`}
                        onClick={() => {
                          setForm({ source: source.id });
                          setError(null);
                        }}
                      >
                        编辑
                      </button>
                      {source.subscription && (
                        <button
                          type="button"
                          class="btn"
                          disabled={busy}
                          aria-label={`刷新订阅「${source.name}」`}
                          onClick={() =>
                            void run(async () => {
                              if (!(await confirmChange(source, "refresh"))) return;
                              const changed = await proxyApi.refresh(source.id);
                              await reload();
                              setNotice(`订阅已刷新。${skippedMessage(changed.source)}`);
                              setError(lostNodesMessage(changed.source));
                            })
                          }
                        >
                          刷新订阅
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn quiet danger"
                        disabled={busy}
                        aria-label={`删除来源「${source.name}」`}
                        onClick={() =>
                          void run(async () => {
                            if (!(await confirmChange(source, "delete"))) return;
                            await proxyApi.remove(source.id);
                            await reload();
                            setNotice("来源已删除。");
                          })
                        }
                      >
                        删除
                      </button>
                    </>
                  )
                }
              >
                <p class="hint">
                  {[
                    `${source.nodeCount} 个节点`,
                    source.subscription ? "订阅" : "手动导入",
                    source.ownerId !== user.id && `所有者：${ownerLabel(source)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </Row>
            ),
          )}
        </ul>
      </section>
      {proxies.length > 0 && (
        <section class="section" aria-labelledby="proxy-nodes-title">
          <h3 id="proxy-nodes-title">可用节点 · {proxies.length}</h3>
          <ul class="list">
            {proxies.map((proxy) => (
              <Row
                key={proxy.id}
                title={proxy.name}
                mark={<span class="badge">{proxy.type}</span>}
                actions={
                  <button
                    type="button"
                    class="btn"
                    disabled={busy || health[proxy.id]?.status === "checking"}
                    onClick={() => void check(proxy.id)}
                  >
                    检查出口
                  </button>
                }
              >
                <p class="hint">{sources.find(({ id }) => id === proxy.sourceId)?.name}</p>
                <ExitHealthDetails health={health[proxy.id]} />
              </Row>
            ))}
          </ul>
        </section>
      )}
      {dialog}
    </div>
  );
}
