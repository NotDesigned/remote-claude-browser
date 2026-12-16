import { editHash, expectHead, normalizeEditableText, type TabId, type Up } from "@mirror/protocol";
import { keyMessage } from "./encode";
import type { SettledAck } from "./input-seq";
import { isImePlaceholderKey } from "./keys";
import "./buffered.css";

interface Options {
  enabled(tab: TabId): boolean;
  nodeId(element: Element): number;
  send(message: Up): boolean;
  lastStamped(tab: TabId): number;
}

interface Draft {
  text: string;
  warning: string;
  previous: string;
}

/** Outside the replay: neither a subtree replacement nor an input ack can edit a composition. */
export function createBufferedInput(options: Options) {
  const drafts = new Map<TabId, Draft>();
  const panel = document.createElement("section");
  panel.className = "buffered-input";
  const input = document.createElement("textarea");
  input.setAttribute("aria-label", "本地草稿");
  input.placeholder = "本地草稿 · Enter 发送，Shift+Enter 换行";
  input.rows = 3;
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const button = (label: string, click: () => void) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.onclick = click;
    return el;
  };
  const send = button("发送", () => submit());
  const close = button("收起", () => hide());
  const recovery = document.createElement("textarea");
  recovery.readOnly = true;
  recovery.setAttribute("aria-label", "未确认的上一条草稿");
  const dismiss = button("移除上一条副本", () => {
    if (!target) return;
    target.draft.previous = "";
    target.draft.warning = "";
    render();
  });
  panel.append(recovery, dismiss, input, status, close, send);
  let target: { tab: TabId; field: Element; node: number; draft: Draft } | null = null;
  let composing = false;
  let pending: {
    text: string;
    seq: number;
    entering: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  function render() {
    status.textContent = pending ? "正在同步…" : target?.draft.warning || "本地草稿";
    const previous = target?.draft.previous ?? "";
    if (recovery.value !== previous) recovery.value = previous;
    recovery.hidden = dismiss.hidden = !previous;
    send.disabled = !!pending || !!previous || !input.value.trim();
  }

  function finish(ok: boolean) {
    if (!pending || !target) return;
    clearTimeout(pending.timer);
    if (!ok) {
      target.draft.warning = "未确认发送，请先核对远端内容";
      // Never write into an active IME. Keep the submitted copy separate until recovery.
      if (input.value || composing) {
        target.draft.previous = pending.text;
      } else input.value = pending.text;
    }
    pending = null;
    render();
  }

  function hide() {
    if (!target) return;
    finish(false);
    target.draft.text = input.value;
    window.visualViewport?.removeEventListener("resize", reposition);
    window.visualViewport?.removeEventListener("scroll", reposition);
    recovery.value = "";
    target = null;
    panel.remove();
    input.value = "";
    composing = false;
  }

  function reposition() {
    const viewport = window.visualViewport;
    const inset = viewport
      ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      : 0;
    panel.style.bottom = "max(" + (inset + 12) + "px, env(safe-area-inset-bottom))";
  }

  function show(tab: TabId, field: Element) {
    const node = options.nodeId(field);
    if (node < 0 || !options.enabled(tab)) return;
    if (target?.field !== field) {
      hide();
      const draft = drafts.get(tab) ?? { text: "", warning: "", previous: "" };
      drafts.set(tab, draft);
      target = { tab, field, node, draft };
      input.value = draft.text;
      document.body.append(panel);
      window.visualViewport?.addEventListener("resize", reposition);
      window.visualViewport?.addEventListener("scroll", reposition);
      reposition();
      render();
    }
    input.focus({ preventScroll: true });
  }

  function valid() {
    return (
      target &&
      options.enabled(target.tab) &&
      target.field.isConnected &&
      options.nodeId(target.field) === target.node
    );
  }

  function submit() {
    if (!target || composing || pending || target.draft.previous || !input.value.trim()) return;
    const { node, tab, draft } = target;
    const text = input.value;
    const expect = { node, len: 0, hash: editHash(""), head: expectHead("") };
    if (!valid() || !options.send({ t: "text", tab, insert: text, buffered: true, expect })) {
      draft.warning = "未发送，请重新聚焦聊天框";
      render();
      return;
    }
    pending = {
      text,
      seq: options.lastStamped(tab),
      entering: false,
      timer: setTimeout(() => finish(false), 10000),
    };
    draft.warning = "";
    input.value = "";
    input.focus();
    render();
  }

  function settled(ack: SettledAck) {
    if (!pending || !target || ack.tab !== target.tab || ack.iseq < pending.seq) return;
    const { node, tab } = target;
    const edit = ack.edit;
    if (ack.failed.includes(pending.seq) || ack.mode !== "page" || edit?.node !== node)
      return finish(false);
    if (pending.entering) return finish(edit.len === 0 && edit.hash === editHash(""));
    const text = normalizeEditableText(pending.text);
    const expect = { node, len: text.length, hash: editHash(text), head: expectHead(text) };
    if (!valid() || edit.len !== expect.len || edit.hash !== expect.hash) return finish(false);
    if (!options.send({ ...keyMessage(tab, "down", "Enter", "Enter", 0), buffered: true, expect }))
      return finish(false);
    pending.entering = true;
    pending.seq = options.lastStamped(tab);
    options.send(keyMessage(tab, "up", "Enter", "Enter", 0));
  }

  input.addEventListener("compositionstart", () => {
    composing = true;
  });
  input.addEventListener("compositionend", () => {
    composing = false;
  });
  input.oninput = render;
  // Avoid blurring the textarea to commit a candidate on a press of the send button.
  send.onpointerdown = (event) => event.preventDefault();
  input.onkeydown = (event) => {
    if (composing || isImePlaceholderKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      hide();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) submit();
  };

  function attach(tab: TabId, frame: Window) {
    const focus = (event: Event) => {
      if (!options.enabled(tab)) return;
      const field = (event.target as Element | null)?.closest?.(
        '.ProseMirror[contenteditable="true"][role="textbox"]',
      );
      if (!field) {
        if (target?.tab === tab) hide();
        return;
      }
      queueMicrotask(() => {
        if (field.isConnected && field.ownerDocument.activeElement === field) show(tab, field);
      });
    };
    frame.addEventListener("focusin", focus, true);
    frame.addEventListener("click", focus, true);
    return () => {
      frame.removeEventListener("focusin", focus, true);
      frame.removeEventListener("click", focus, true);
      if (target?.tab === tab) hide();
    };
  }
  return {
    attach,
    settled,
    hide,
    forget(tab: TabId) {
      if (target?.tab === tab) hide();
      drafts.delete(tab);
    },
  };
}
