import { useEffect, useRef, useState } from "preact/hooks";
import type { FrontendUser } from "./users";
import { useAsyncAction } from "./async-action";
import { useConfirm } from "./panel";
import { Loading, Notices, Row } from "./ui";
import { ExitHealthDetails } from "./exit-health";
import {
  proxyApi,
  type ProxyInfo,
  type ProxySourceChange,
  type ProxySourceInfo,
  type ProxySourceInput,
  type ExitHealth,
} from "./network-api";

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

export function ProxyPanel({ user, open }: { user: FrontendUser; open: boolean }) {
  const [sources, setSources] = useState<ProxySourceInfo[]>([]);
  const [proxies, setProxies] = useState<ProxyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const { busy, error, notice, setError, setNotice, run } = useAsyncAction();
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<ProxySourceInfo | null>(null);
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<ProxySourceInput["visibility"]>("private");
  const [mode, setMode] = useState<"content" | "url">("content");
  const [content, setContent] = useState("");
  const [url, setUrl] = useState("");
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
  // Loaded each time the tab is shown, not at page start: a failure then is retried on reopening.
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(null);
    void reload()
      .catch((reason: Error) => {
        if (active) setError(reason.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open]);
  const reset = () => {
    setEditing(null);
    setName("");
    setContent("");
    setUrl("");
    setVisibility("private");
  };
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
  const save = (event: Event) => {
    event.preventDefault();
    void run(async () => {
      let lost: string | null = null;
      if (editing) {
        if (
          (visibility !== editing.visibility || content.trim() || url.trim()) &&
          !(await confirmChange(editing, "update"))
        )
          return;
        const { source } = await proxyApi.update(editing.id, {
          name: name.trim(),
          visibility,
          ...(content.trim() ? { content } : {}),
          ...(url.trim() ? { url: url.trim() } : {}),
        });
        lost = lostNodesMessage(source);
      } else
        await proxyApi.create({
          name: name.trim(),
          visibility,
          ...(mode === "url" ? { url: url.trim() } : { content }),
        });
      reset();
      await reload();
      setNotice(editing ? "来源已更新。" : "代理来源已导入。");
      setError(lost);
    });
  };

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

  return (
    <div aria-busy={busy || loading}>
      <Notices errors={[error]} notice={notice} />
      <div class="section">
        <p class="hint">
          私有来源仅所有者和管理员可使用、管理；共享来源由管理员管理，所有用户可使用。浏览器配置和
          CPA 授权可分别选择节点。
        </p>
      </div>
      <div class="section columns">
        <section class="stack" aria-labelledby="proxy-sources-title">
          <div class="section-head">
            <h3 id="proxy-sources-title">代理来源</h3>
            <button
              type="button"
              class="btn quiet"
              disabled={busy}
              onClick={() => void run(reload)}
            >
              刷新列表
            </button>
          </div>
          {loading && <Loading>正在加载代理来源…</Loading>}
          {!loading && sources.length === 0 && (
            <p class="empty">还没有代理来源，先导入节点或订阅。</p>
          )}
          <ul class="list stacked">
            {sources.map((source) => (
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
                          setEditing(source);
                          setName(source.name);
                          setVisibility(source.visibility);
                          setContent("");
                          setUrl("");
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
                              setNotice("订阅已刷新。");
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
                            if (editing?.id === source.id) reset();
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
                  所有者：{ownerLabel(source)} · {source.nodeCount} 个节点
                  {source.subscription ? " · 订阅" : " · 手动导入"}
                </p>
              </Row>
            ))}
          </ul>
        </section>
        <form class="stack" onSubmit={save}>
          <h3>{editing ? `编辑「${editing.name}」` : "导入代理来源"}</h3>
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
              {user.role === "admin" && <option value="shared">共享</option>}
            </select>
          </label>
          {!editing && (
            <label class="field">
              导入方式
              <select
                value={mode}
                disabled={busy}
                onChange={(event) => setMode(event.currentTarget.value as "content" | "url")}
              >
                <option value="content">粘贴 YAML 或节点链接</option>
                <option value="url">订阅 URL</option>
              </select>
            </label>
          )}
          {(editing ? editing.subscription : mode === "url") ? (
            <label class="field">
              {editing ? "替换订阅 URL（留空保留）" : "订阅 URL"}
              <input
                type="url"
                value={url}
                required={!editing}
                disabled={busy}
                spellcheck={false}
                placeholder="https://…"
                onInput={(event) => setUrl(event.currentTarget.value)}
              />
            </label>
          ) : (
            <label class="field">
              {editing ? "替换节点内容（留空保留）" : "节点内容"}
              <textarea
                rows={7}
                value={content}
                required={!editing}
                disabled={busy}
                spellcheck={false}
                placeholder="Mihomo YAML 或每行一个节点链接"
                onInput={(event) => setContent(event.currentTarget.value)}
              />
            </label>
          )}
          {editing?.subscription && <p class="hint">填写新地址并保存后，立即更新节点。</p>}
          <div class="actions">
            <button class="btn primary" type="submit" disabled={busy || name.trim() === ""}>
              {busy ? "处理中…" : editing ? "保存来源" : "导入来源"}
            </button>
            {editing && (
              <button type="button" class="btn quiet" disabled={busy} onClick={reset}>
                取消编辑
              </button>
            )}
          </div>
        </form>
      </div>
      <section class="section" aria-labelledby="proxy-nodes-title">
        <h3 id="proxy-nodes-title">可用节点 · {proxies.length}</h3>
        {!loading && proxies.length === 0 && (
          <p class="empty">导入代理来源后，节点会显示在这里。</p>
        )}
        <ul class="list">
          {proxies.map((proxy) => {
            const source = sources.find((source) => source.id === proxy.sourceId);
            return (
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
                {source && (
                  <p class="hint">
                    {source.name} · {ownerLabel(source)}
                  </p>
                )}
                <ExitHealthDetails health={health[proxy.id]} />
              </Row>
            );
          })}
        </ul>
      </section>
      {dialog}
    </div>
  );
}
