/** What a page waits for the person with: who asks, what, and the ways to answer. */
import type { PageAnswer, PageAsk } from "@mirror/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { deepActiveElement } from "./input/keys";

/** Longer than a double-click takes: the second press may be meant for the page under the card. */
const SETTLE_MS = 500;

interface Words {
  title: string;
  hint?: string;
  /** What gives the page what it asks for, and the words on its button. */
  ways: [PageAnswer, string][];
  /** Without one there is nothing to decline. */
  decline?: string;
}

function wordsFor(ask: PageAsk, profileName: string): Words {
  const site = ask.host ? `${ask.host} ` : "这个网页";
  const who = ask.embedded ? `${site}里嵌入的内容` : site;
  switch (ask.kind) {
    case "passkey-create": {
      const title = `${who}想创建通行密钥`;
      return ask.savable
        ? {
            title,
            hint: `账号：${ask.name}`,
            ways: [[true, `保存到「${profileName}」`]],
            decline: "取消",
          }
        : {
            title,
            hint: `它要的通行密钥不能保存到「${profileName}」，请换一种方式。`,
            ways: [],
            decline: "知道了",
          };
    }
    case "passkey-get": {
      const title = `${who}想用通行密钥登录`;
      return ask.saved.length > 0
        ? {
            title,
            hint: `「${profileName}」里保存的：`,
            ways: ask.saved.map(({ id, name }) => [id, `用「${name}」登录`]),
            decline: "取消",
          }
        : {
            title,
            hint: `「${profileName}」里没有能用的通行密钥，请换一种方式。`,
            ways: [],
            decline: "知道了",
          };
    }
    case "alert":
      return { title: `${who}说`, ways: [[true, "确定"]] };
    case "confirm":
      return { title: `${who}要你确认`, ways: [[true, "确定"]], decline: "取消" };
    case "prompt":
      return { title: `${who}要你填写`, ways: [[true, "确定"]], decline: "取消" };
    case "beforeunload":
      return {
        title: `要离开${ask.host && " "}${who}吗？`,
        hint: "你在这个网页上做的修改可能没有保存。",
        ways: [[true, "离开"]],
        decline: "留下",
      };
  }
}

/** A page that stands still takes no keys: they come back to it with the answer. */
export function useKeyboardReturn(stopped: boolean): void {
  useLayoutEffect(() => {
    if (!stopped) return;
    // In a field of the replay, which loses it under `inert` if it is rich text.
    const from = [document.activeElement, deepActiveElement(document)] as (HTMLElement | null)[];
    return () => {
      if (document.activeElement !== document.body) return;
      for (const element of from) element?.focus({ preventScroll: true });
    };
  }, [stopped]);
}

export function AskCard({
  ask,
  profileName = "当前配置",
  onAnswer,
}: {
  ask: PageAsk;
  /** The configuration's name. */
  profileName?: string;
  /** `mute`: and the page's next dialogs are not shown. */
  onAnswer(answer: PageAnswer, mute?: true): void;
}) {
  const card = useRef<HTMLFormElement>(null);
  const [settled, setSettled] = useState(false);
  const [typed, setTyped] = useState(ask.kind === "prompt" ? ask.value : "");
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  // The keyboard goes to what a page stands still for; a button takes it once it can be pressed.
  useEffect(() => {
    if (ask.stopped) card.current?.querySelector<HTMLElement>("input, .primary")?.focus();
  }, [ask.stopped, settled]);
  const { title, hint, ways, decline } = wordsFor(ask, profileName);
  const answer = (way: PageAnswer) => onAnswer(ask.kind === "prompt" ? typed : way);
  return (
    <form
      ref={card}
      class="ask-card floating stack"
      role={ask.stopped ? "alertdialog" : "dialog"}
      aria-label={title}
      onSubmit={(event) => event.preventDefault()}
      onKeyDown={({ key, isComposing }) => {
        if (key === "Escape" && !isComposing && settled) onAnswer(false);
      }}
    >
      <p>
        <strong>{title}</strong>
        {hint && <span class="hint">{hint}</span>}
      </p>
      {"message" in ask && ask.message && <blockquote>{ask.message}</blockquote>}
      {ask.kind === "prompt" && (
        <div class="field">
          <input
            aria-label={title}
            value={typed}
            onInput={({ currentTarget }) => setTyped(currentTarget.value)}
            onFocus={({ currentTarget }) => currentTarget.select()}
          />
        </div>
      )}
      <div class="actions">
        {ways.map(([way, words]) => (
          <button
            key={way}
            type={ways.length === 1 ? "submit" : "button"}
            class={ways.length === 1 ? "btn primary" : "btn"}
            disabled={!settled}
            onClick={() => answer(way)}
          >
            {words}
          </button>
        ))}
        {decline && (
          <button
            type="button"
            class={ways.length === 0 ? "btn" : "btn quiet"}
            onClick={() => onAnswer(false)}
          >
            {decline}
          </button>
        )}
        {"again" in ask && ask.again && (
          <button type="button" class="btn quiet" onClick={() => onAnswer(false, true)}>
            不再显示它的对话框
          </button>
        )}
      </div>
    </form>
  );
}
