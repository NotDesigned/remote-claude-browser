import { editHash, expectHead, normalizeEditableText, type TabId, type Up } from "@mirror/protocol";
import { keyMessage } from "./encode";
import { domField, type HybridField } from "./hybrid-input";
import type { SettledAck } from "./input-seq";
import { collectSubtreeNodeIds, isImePlaceholderKey, pastedFiles } from "./keys";

interface Options {
  enabled(tab: TabId): boolean;
  nodeId(node: Node): number;
  send(message: Up): boolean;
  lastStamped(tab: TabId): number;
  files(tab: TabId, files: File[]): void;
}

interface Draft {
  text: string;
  previous: string[];
  warning: string;
}

const composer = '.ProseMirror[contenteditable="true"][role="textbox"]';
const sendControl =
  'button[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="发送消息"]';

/** The existing replay host stays the native editor. Only a submission crosses the wire. */
export function createBufferedInput(options: Options) {
  const drafts = new Map<TabId, Draft>();
  let current: {
    tab: TabId;
    field: HybridField;
    node: number;
    ids: Set<number>;
    draft: Draft;
  } | null = null;
  let pending: {
    text: string;
    seq: number;
    entering: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let composing = false;
  const notice = document.createElement("button");
  notice.onpointerdown = (event) => event.preventDefault();
  notice.type = "button";
  notice.style.cssText =
    "position:fixed;top:12%;left:50%;transform:translateX(-50%);z-index:30;padding:8px 16px;border-radius:10px;background:Canvas;color:CanvasText";
  function render() {
    if (!current || (!current.draft.warning && !current.draft.previous.length)) {
      notice.remove();
      return;
    }
    notice.textContent = current.draft.previous.length
      ? "有保留的草稿，点此切换"
      : current.draft.warning;
    if (!notice.isConnected) document.body.append(notice);
  }
  notice.onclick = () => {
    if (!current || pending || composing) return;
    const { draft, field } = current;
    const previous = draft.previous.shift();
    if (previous !== undefined) {
      if (field.text()) draft.previous.push(field.text());
      field.element.focus({ preventScroll: true });
      write(field, previous);
    }
    draft.warning = "";
    render();
  };

  function write(field: HybridField, text: string) {
    // Start each message with a clean paragraph, including after native multiline edits.
    const host = field.element;
    const doc = host.ownerDocument;
    const p = doc.createElement("p");
    p.append(doc.createElement("br"));
    host.replaceChildren(p);
    field.write(text, { anchor: text.length, head: text.length });
  }

  function finish(ok: boolean) {
    if (!current || !pending) return;
    const { draft, field } = current;
    clearTimeout(pending.timer);
    if (!ok) {
      draft.warning = "未确认发送，请核对对话后再试";
      if (composing || field.text()) draft.previous.push(pending.text);
      else write(field, pending.text);
    }
    pending = null;
    render();
  }

  function hide() {
    if (!current) return;
    finish(false);
    current.draft.text = current.field.text();
    current = null;
    composing = false;
    notice.remove();
  }

  function valid() {
    return (
      current &&
      options.enabled(current.tab) &&
      current.field.element.isConnected &&
      options.nodeId(current.field.element) === current.node
    );
  }

  function submit() {
    if (!current || pending || composing) return;
    const { draft, field, node, tab } = current;
    const text = field.text();
    if (!text.trim()) return;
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
    write(field, "");
    render();
  }

  function settled(ack: SettledAck) {
    if (!pending || !current || ack.tab !== current.tab || ack.iseq < pending.seq) return;
    const { node, tab } = current;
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
  function attach(tab: TabId, frame: Window) {
    function focus(event: Event) {
      if (current?.tab === tab && current.field.element === event.target) return;
      if (!options.enabled(tab)) return;
      const element = (event.target as Element)?.closest?.(composer);
      if (!element || current?.field.element === element) return;
      const field = domField(element);
      const node = options.nodeId(element);
      if (!field || node < 0) return;
      hide();
      const draft = drafts.get(tab) ?? { text: "", previous: [], warning: "" };
      drafts.set(tab, draft);
      current = {
        tab,
        field,
        node,
        draft,
        ids: new Set(collectSubtreeNodeIds(element, options.nodeId)),
      };
      if (draft.text && draft.text !== field.text()) {
        if (!field.text()) write(field, draft.text);
        else draft.previous.push(draft.text);
      }
      draft.text = "";
      render();
    }
    const inside = (event: Event) =>
      current?.tab === tab && current.field.element.contains(event.target as Node);
    const start = (event: Event) => {
      if (inside(event)) composing = true;
    };
    const end = (event: Event) => {
      if (inside(event)) composing = false;
    };
    const key = (event: KeyboardEvent) => {
      if (
        !inside(event) ||
        composing ||
        isImePlaceholderKey(event) ||
        event.key !== "Enter" ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      if (!event.repeat) submit();
    };
    const before = (event: InputEvent) => {
      if (
        inside(event) &&
        !composing &&
        !event.isComposing &&
        event.inputType === "insertParagraph"
      ) {
        event.preventDefault();
        submit();
      }
    };
    const input = (event: Event) => {
      if (!inside(event)) return;
      const element = current!.field.element;
      if (element.textContent)
        for (const p of element.querySelectorAll("[data-placeholder]")) {
          p.removeAttribute("data-placeholder");
          p.classList.remove("is-empty", "is-editor-empty");
        }
    };
    const paste = (event: ClipboardEvent) => {
      if (!inside(event)) return;
      const files = pastedFiles(event.clipboardData);
      if (files.length) options.files(tab, files);
      // Do not import rich HTML or remote resources into the local draft.
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain");
      if (text) frame.document.execCommand("insertText", false, text);
    };
    const press = (event: Event) => {
      if (!current || current.tab !== tab || !(event.target as Element)?.closest?.(sendControl))
        return;
      if (!current.field.text().trim() && !pending) return;
      event.stopPropagation();
      if (event.type === "mousedown") event.preventDefault();
      if (event.type === "click") {
        event.preventDefault();
        submit();
      }
    };
    const listeners: Array<[string, (event: never) => void]> = [
      ["focusin", focus],
      ["keydown", focus],
      ["beforeinput", focus],
      ["compositionstart", focus],
      ["compositionstart", start],
      ["compositionend", end],
      ["keydown", key],
      ["beforeinput", before],
      ["input", input],
      ["paste", paste],
      ...[
        "pointerdown",
        "pointerup",
        "mousedown",
        "mouseup",
        "touchstart",
        "touchend",
        "click",
      ].map((type) => [type, press] as [string, typeof press]),
    ];
    for (const [type, fn] of listeners) frame.addEventListener(type, fn as EventListener, true);
    return () => {
      for (const [type, fn] of listeners)
        frame.removeEventListener(type, fn as EventListener, true);
      if (current?.tab === tab) hide();
    };
  }
  return {
    attach,
    settled,
    hide,
    owns: (element: Element) => current?.field.element === element,
    ids: (tab: TabId) =>
      current?.tab === tab && current.field.element.isConnected ? current.ids : undefined,
    forget(tab: TabId) {
      if (current?.tab === tab) hide();
      drafts.delete(tab);
    },
  };
}
