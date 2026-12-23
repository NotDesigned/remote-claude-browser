/** What a page waits for the person with: who asks, what, and the ways to answer. */
import type { PageAnswer, PageAsk } from "@mirror/protocol";
import { useEffect, useState } from "preact/hooks";

/** Longer than a double-click takes: the second press may be meant for the page under the card. */
const SETTLE_MS = 500;

interface Words {
  title: string;
  hint: string;
  /** What gives the page what it asks for, and the words on its button. */
  ways: [PageAnswer, string][];
  decline: string;
}

function wordsFor(ask: PageAsk, profileName: string): Words {
  switch (ask.kind) {
    case "passkey-create": {
      const title = `${ask.host} 想创建通行密钥`;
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
      const title = `${ask.host} 想用通行密钥登录`;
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
  }
}

export function AskCard({
  ask,
  profileName = "当前配置",
  onAnswer,
}: {
  ask: PageAsk;
  /** The configuration's name. */
  profileName?: string;
  onAnswer(answer: PageAnswer): void;
}) {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  const { title, hint, ways, decline } = wordsFor(ask, profileName);
  return (
    <div class="ask-card floating stack" role="dialog" aria-label={title}>
      <p>
        <strong>{title}</strong>
        <span class="hint">{hint}</span>
      </p>
      <div class="actions">
        {ways.map(([answer, words]) => (
          <button
            key={answer}
            type="button"
            class={ways.length === 1 ? "btn primary" : "btn"}
            disabled={!settled}
            onClick={() => onAnswer(answer)}
          >
            {words}
          </button>
        ))}
        <button
          type="button"
          class={ways.length === 0 ? "btn" : "btn quiet"}
          onClick={() => onAnswer(false)}
        >
          {decline}
        </button>
      </div>
    </div>
  );
}
