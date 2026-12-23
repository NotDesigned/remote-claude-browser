/** A site in the remote browser asks for a passkey: who asks, and what this configuration has. */
import type { PasskeyAnswer, PasskeyAsk } from "@mirror/protocol";
import { useEffect, useState } from "preact/hooks";

/** Longer than a double-click takes: the second press may be meant for the page under the card. */
const SETTLE_MS = 500;

export function PasskeyCard({
  ask,
  profileName = "当前配置",
  onAnswer,
}: {
  ask: PasskeyAsk;
  /** The configuration's name. */
  profileName?: string;
  onAnswer(answer: PasskeyAnswer): void;
}) {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  const create = ask.kind === "create";
  const hint = create
    ? ask.savable
      ? `账号：${ask.name}`
      : `它要的通行密钥不能保存到「${profileName}」，请换一种方式。`
    : ask.saved.length > 0
      ? `「${profileName}」里保存的：`
      : `「${profileName}」里没有能用的通行密钥，请换一种方式。`;
  /** What gives the site one, and the words on its button. */
  const ways: [PasskeyAnswer, string][] = create
    ? ask.savable
      ? [[true, `保存到「${profileName}」`]]
      : []
    : ask.saved.map(({ id, name }) => [id, `用「${name}」登录`]);
  return (
    <div id="passkey-card" class="floating stack" role="dialog" aria-label="通行密钥请求">
      <p>
        <strong>
          {ask.host} {create ? "想创建通行密钥" : "想用通行密钥登录"}
        </strong>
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
          {ways.length === 0 ? "知道了" : "取消"}
        </button>
      </div>
    </div>
  );
}
