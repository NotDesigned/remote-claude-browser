import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useAsyncAction } from "./async-action";
import { writeLocalClipboard } from "./chrome/clipboard";
import { TEMPORARY_WINDOW_HINT } from "./chrome/tabstrip";
import { Panel, useConfirm } from "./panel";
import { usePolling } from "./polling";
import { Icon, Loading, Notices, Segmented } from "./ui";
import {
  mailboxApi,
  mailboxLabel,
  type MailboxAddress,
  type MailboxContents,
  type MailboxMessage,
} from "./mailboxes";
import {
  extractSanitizedHtmlLinks,
  isPrivateMailHostname,
  MailHtmlView,
  stripBidiControls,
} from "./mail-view";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const MAX_MAIL_LINKS = 20;
const BODY_VIEWS = [
  ["html", "排版视图"],
  ["text", "纯文本"],
] as const;

/** Pulls unique HTTP(S) links out of plain-text mail without turning them into local anchors. */
export function extractMailLinks(text: string): string[] {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'\]]+/gi)) {
    let raw = match[0];
    while (raw.length > 0) {
      const last = raw[raw.length - 1]!;
      if (/[.,;:!?]/.test(last)) {
        raw = raw.slice(0, -1);
        continue;
      }
      if (last === ")") {
        const opens = (raw.match(/\(/g) ?? []).length;
        const closes = (raw.match(/\)/g) ?? []).length;
        if (closes > opens) {
          raw = raw.slice(0, -1);
          continue;
        }
      }
      break;
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (isPrivateMailHostname(parsed.hostname)) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      links.push(raw);
      if (links.length >= MAX_MAIL_LINKS) break;
    } catch {
      // Ignore malformed URL-like text fragments.
    }
  }
  return links;
}

/**
 * The links of a mail, each opened in the remote browser: in the profile itself, or in a temporary
 * window. An email sign-in link (Claude's, for one) may fail where its site is already signed in,
 * and the temporary window is the incognito window that link wants.
 */
export function MailLinkList({
  links,
  browserProfileName,
  connected,
  onOpen,
}: {
  links: readonly string[];
  browserProfileName?: string;
  connected: boolean;
  onOpen(url: string, temporary?: boolean): void;
}) {
  return (
    <div class="stack" role="region" aria-label="邮件内链接">
      <p class="hint">
        {connected
          ? `为避免暴露本机网络地址，请通过远程浏览器${browserProfileName ? `（${browserProfileName}）` : ""}打开邮件链接。登录链接在已登录的浏览器里打不开时，可改用「在临时窗口打开」：`
          : "当前未连接远程浏览器；请勿复制到本机浏览器打开邮件链接。"}
      </p>
      <ul class="list">
        {links.map((url) => (
          <li key={url}>
            <code class="mailbox-link-url">{stripBidiControls(url)}</code>
            <span class="actions">
              <button type="button" class="btn" disabled={!connected} onClick={() => onOpen(url)}>
                在远程浏览器打开
              </button>
              <button
                type="button"
                class="btn dashed"
                disabled={!connected}
                title={TEMPORARY_WINDOW_HINT}
                onClick={() => onOpen(url, true)}
              >
                在临时窗口打开
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface MailboxPanelProps {
  onClose(): void;
  /** Active remote browser profile name, when connected. */
  browserProfileName?: string;
  /**
   * Opens a link inside the remote proxied browser instead of the viewer's local device; with
   * `temporary`, in a temporary tab (same exit and identity, none of the profile's logins).
   */
  onOpenUrlInBrowser?(url: string, options?: { temporary?: boolean }): void;
  /** Navigates to the browser profile picker when no remote browser session is open yet. */
  onChooseBrowser?(): void;
}

export function MailboxPanel({
  onClose,
  browserProfileName,
  onOpenUrlInBrowser,
  onChooseBrowser,
}: MailboxPanelProps) {
  const { confirm, dialog } = useConfirm();
  const [mailboxes, setMailboxes] = useState<Awaited<ReturnType<typeof mailboxApi.addresses>>>();
  const [addressId, setAddressId] = useState("");
  const [addressForm, setAddressForm] = useState<"create" | "claim">();
  const [claimAddress, setClaimAddress] = useState("");
  const [localPart, setLocalPart] = useState("");
  const [selectedDomain, setSelectedDomain] = useState("");
  const { busy, error, setError, run } = useAsyncAction();
  const [copied, setCopied] = useState(false);
  const [selectedMessage, setSelectedMessage] = useState<MailboxMessage>();
  const [contents, setContents] = useState<MailboxContents>();
  const [bodyView, setBodyView] = useState<"html" | "text">("html");
  const address = mailboxes?.addresses.find((item) => item.id === addressId);
  const domains = mailboxes?.domains ?? [];
  const domain = selectedDomain || mailboxes?.domain;

  // Every 5 s while an address is chosen; a failed poll shows until one succeeds.
  const polled = usePolling(() => mailboxApi.messages(addressId), 5_000, {
    enabled: addressId !== "",
    key: addressId,
  });
  const messages: MailboxMessage[] | undefined = polled.data?.messages;
  // Opening a message replaces the list (and the button pressed); returning brings it back.
  const messageHeading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<string | null>(null);
  const focusMoved = useRef(false);
  useLayoutEffect(() => {
    if (!focusMoved.current) return;
    focusMoved.current = false;
    if (selectedMessage) {
      messageHeading.current?.focus();
      return;
    }
    const id = returnTo.current;
    const button =
      id === null
        ? null
        : listHeading.current?.parentElement?.querySelector<HTMLButtonElement>(
            `[data-message-id="${CSS.escape(id)}"]`,
          );
    (button ?? listHeading.current)?.focus();
  }, [selectedMessage]);
  const openMessage = (message: MailboxMessage | undefined) => {
    if (message) {
      returnTo.current = message.id;
      setBodyView("html");
    }
    focusMoved.current = true;
    setSelectedMessage(message);
    setError(null);
  };
  const selectAddress = (selected: string) => {
    setAddressId(selected);
    setSelectedMessage(undefined);
    setContents(undefined);
    setCopied(false);
    setError(null);
  };
  useEffect(() => {
    let active = true;
    void mailboxApi.addresses().then(
      (result) => {
        if (!active) return;
        setMailboxes(result);
        setAddressId(result.addresses[0]?.id ?? "");
      },
      (failure: Error) => {
        if (active) setError(failure.message);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!selectedMessage) return;
    let active = true;
    void mailboxApi.message(addressId, selectedMessage.id).then(
      ({ message }) => {
        if (active) setContents(message);
      },
      (failure: Error) => {
        if (active) {
          setSelectedMessage(undefined);
          setError(failure.message);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [addressId, selectedMessage]);

  const addAddress = (added: MailboxAddress) => {
    const current = mailboxes!;
    setMailboxes({
      ...current,
      addresses: [...current.addresses, added],
      pendingClaim: addressForm === "claim" ? undefined : current.pendingClaim,
    });
    selectAddress(added.id);
    setAddressForm(undefined);
  };

  const deleteAddress = async () => {
    if (
      !address ||
      !mailboxes ||
      busy ||
      !(await confirm({
        title: `删除 ${address.address}？`,
        message: "工作台将移除该地址的所有邮件记录，并停止为它收件。",
        confirmLabel: "删除地址",
        danger: true,
      }))
    )
      return;
    await run(async () => {
      await mailboxApi.remove(address.id);
      const remaining = mailboxes.addresses.filter((item) => item.id !== address.id);
      setMailboxes({ ...mailboxes, addresses: remaining });
      selectAddress(remaining[0]?.id ?? "");
    });
  };

  const sendClaimCode = (target: string) =>
    run(async () => {
      const { address } = await mailboxApi.startClaim(target);
      setClaimAddress(address);
      setMailboxes((current) => ({ ...current!, pendingClaim: address }));
    });

  const activateMailUrl = (url: string, temporary = false) => {
    if (!onOpenUrlInBrowser) {
      setError("当前未连接远程浏览器；请先选择远程浏览器后再打开邮件链接。");
      return;
    }
    onOpenUrlInBrowser(url, temporary ? { temporary: true } : undefined);
  };
  const showHtml = Boolean(contents?.html) && bodyView === "html";
  const links = contents
    ? [
        ...new Set([
          ...extractSanitizedHtmlLinks(contents.html),
          ...extractMailLinks(contents.text),
        ]),
      ].slice(0, MAX_MAIL_LINKS)
    : [];

  return (
    <Panel onClose={onClose} titleId="mailbox-title" title="收件箱" closeLabel="关闭收件箱">
      <div class="dialog-body">
        <Notices errors={[error, polled.error]} />
        {!mailboxes && !error && (
          <div class="section">
            <Loading>正在读取收件地址…</Loading>
          </div>
        )}
        {mailboxes && !mailboxes.enabled && (
          <div class="section">
            <p class="hint">管理员尚未启用域名收件。</p>
          </div>
        )}
        {mailboxes && (mailboxes.enabled || address) && (
          <section class="section">
            {address && (
              <>
                <label class="field">
                  收件地址
                  <select
                    value={addressId}
                    disabled={busy}
                    onChange={(event) => selectAddress(event.currentTarget.value)}
                  >
                    {mailboxes.addresses.map((item) => (
                      <option key={item.id} value={item.id}>
                        {mailboxLabel(item)}
                      </option>
                    ))}
                  </select>
                </label>
                <div class="section-head">
                  <p class="mailbox-address">{address.address}</p>
                  <button
                    type="button"
                    class="btn"
                    onClick={() =>
                      void writeLocalClipboard(address.address).then(
                        () => setCopied(true),
                        (failure: Error) => setError(failure.message),
                      )
                    }
                  >
                    {copied ? "已复制" : "复制地址"}
                  </button>
                </div>
              </>
            )}
            {addressForm === "create" ? (
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  const label = String(new FormData(event.currentTarget).get("label"));
                  void run(async () => {
                    const { address } = await mailboxApi.create({
                      label,
                      domain,
                      ...(localPart && { localPart }),
                    });
                    addAddress(address);
                  });
                }}
              >
                {domains.length > 1 && (
                  <label class="field">
                    收件域名
                    <select
                      value={domain}
                      disabled={busy}
                      onChange={(event) => setSelectedDomain(event.currentTarget.value)}
                    >
                      {domains.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label class="field">
                  地址名称（选填）
                  <input
                    name="localPart"
                    placeholder="留空生成双词地址"
                    title="使用英文字母、数字和中间的连字符"
                    pattern="[A-Za-z0-9](?:[A-Za-z0-9\-]{0,62}[A-Za-z0-9])?"
                    maxLength={64}
                    value={localPart}
                    disabled={busy}
                    autoCapitalize="none"
                    spellcheck={false}
                    onInput={(event) => setLocalPart(event.currentTarget.value)}
                  />
                </label>
                {localPart && (
                  <p class="mailbox-address hint">
                    {localPart.toLowerCase()}@{domain}
                  </p>
                )}
                <label class="field">
                  地址备注（选填）
                  <input name="label" maxLength={80} placeholder="工作浏览器" disabled={busy} />
                </label>
                <div class="actions">
                  <button type="submit" class="btn primary" disabled={busy}>
                    {busy ? "正在创建…" : "创建地址"}
                  </button>
                  <button
                    type="button"
                    class="btn quiet"
                    disabled={busy}
                    onClick={() => setAddressForm(undefined)}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : addressForm === "claim" ? (
              <form
                class="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  if (!claimAddress) {
                    void sendClaimCode(String(fields.get("address")));
                    return;
                  }
                  void run(async () => {
                    const { address } = await mailboxApi.confirmClaim(
                      claimAddress,
                      String(fields.get("code")),
                    );
                    addAddress(address);
                  });
                }}
              >
                {claimAddress ? (
                  <>
                    <p class="mailbox-address hint" role="status">
                      在原邮箱或 Resend 收件页查看发往 {claimAddress} 的 8 位验证码。
                    </p>
                    <label class="field">
                      验证码
                      <input
                        name="code"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{8}"
                        maxLength={8}
                        disabled={busy}
                        required
                      />
                    </label>
                  </>
                ) : (
                  <label class="field">
                    已有邮箱地址
                    <input
                      name="address"
                      type="email"
                      autoComplete="email"
                      placeholder={`name@${domain}`}
                      maxLength={254}
                      disabled={busy}
                      required
                    />
                  </label>
                )}
                <div class="actions">
                  <button type="submit" class="btn primary" disabled={busy}>
                    {claimAddress ? "确认绑定" : "发送验证码"}
                  </button>
                  {claimAddress && (
                    <>
                      <button
                        type="button"
                        class="btn"
                        disabled={busy}
                        onClick={() => void sendClaimCode(claimAddress)}
                      >
                        重发验证码
                      </button>
                      <button
                        type="button"
                        class="btn"
                        disabled={busy}
                        onClick={() => setClaimAddress("")}
                      >
                        修改地址
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    class="btn quiet"
                    disabled={busy}
                    onClick={() => setAddressForm(undefined)}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <div class="actions">
                {mailboxes.enabled && (
                  <button
                    type="button"
                    class={address ? "btn" : "btn primary"}
                    disabled={busy}
                    onClick={() => {
                      setLocalPart("");
                      setAddressForm("create");
                    }}
                  >
                    新建地址
                  </button>
                )}
                {mailboxes.canClaim && (
                  <button
                    type="button"
                    class="btn"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setClaimAddress(mailboxes.pendingClaim ?? "");
                      setAddressForm("claim");
                    }}
                  >
                    添加已有地址
                  </button>
                )}
                {address && (
                  <button
                    type="button"
                    class="btn quiet danger"
                    disabled={busy}
                    onClick={() => void deleteAddress()}
                  >
                    删除地址
                  </button>
                )}
              </div>
            )}
          </section>
        )}
        {address && (
          <section class="section" aria-label="邮件">
            {selectedMessage ? (
              <>
                <div class="section-head">
                  <button type="button" class="btn quiet" onClick={() => openMessage(undefined)}>
                    <Icon name="back" />
                    返回邮件列表
                  </button>
                  {contents?.html && (
                    <Segmented
                      label="邮件显示方式"
                      value={bodyView}
                      options={BODY_VIEWS}
                      onChange={(view) => setBodyView(view)}
                    />
                  )}
                </div>
                <div class="row">
                  <h3 ref={messageHeading} tabIndex={-1}>
                    {stripBidiControls(contents?.subject ?? selectedMessage.subject) || "无主题"}
                  </h3>
                  <p class="hint">
                    {stripBidiControls(contents?.from ?? selectedMessage.from)} ·{" "}
                    {dateTime.format(selectedMessage.receivedAt)}
                  </p>
                </div>
                {contents?.authenticated === false && (
                  <p class="message" data-tone="bad" role="alert">
                    发件人域名未通过身份验证（DMARC），请警惕伪造发件人或钓鱼链接。
                  </p>
                )}
                {!contents && <Loading>正在读取邮件…</Loading>}
                {showHtml && (
                  <p class="hint">
                    已屏蔽外部图片以防追踪；点击邮件内按钮或链接将在远程浏览器打开。
                  </p>
                )}
                {!onOpenUrlInBrowser && links.length > 0 && onChooseBrowser && (
                  <div class="actions">
                    <button type="button" class="btn primary" onClick={() => onChooseBrowser()}>
                      先选择远程浏览器
                    </button>
                  </div>
                )}
                {contents &&
                  (showHtml ? (
                    <MailHtmlView html={contents.html!} onActivateLink={activateMailUrl} />
                  ) : (
                    <pre class="mailbox-body">{contents.text || "邮件没有正文。"}</pre>
                  ))}
                {links.length > 0 && (
                  <MailLinkList
                    links={links}
                    browserProfileName={browserProfileName}
                    connected={Boolean(onOpenUrlInBrowser)}
                    onOpen={activateMailUrl}
                  />
                )}
              </>
            ) : (
              <>
                <h3 ref={listHeading} tabIndex={-1}>
                  邮件
                </h3>
                {messages === undefined ? (
                  <Loading>正在读取邮件…</Loading>
                ) : messages.length === 0 ? (
                  <p class="empty" role="status">
                    还没有邮件。
                  </p>
                ) : (
                  <ul class="mailbox-list">
                    {messages.map((message) => (
                      <li key={message.id}>
                        <button
                          type="button"
                          class="item"
                          data-message-id={message.id}
                          onClick={() => {
                            setContents(undefined);
                            openMessage(message);
                          }}
                        >
                          <span class="row-title">
                            <strong>{stripBidiControls(message.subject) || "无主题"}</strong>
                          </span>
                          <span class="hint">
                            {stripBidiControls(message.from)} ·{" "}
                            {dateTime.format(message.receivedAt)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        )}
      </div>
      {dialog}
    </Panel>
  );
}
