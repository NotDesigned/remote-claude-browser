/** A site in the remote browser asks for a passkey: who asks, and what the person can answer with. */
import type { PasskeyAnswer, PasskeyAsk } from "@mirror/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { Command, Row } from "../ui";
import { deviceRequest, howToAllow, type DeviceResult } from "./device";

/** Why this device gave no passkey; anything else is the name of an error. */
const FAILURES: Record<Extract<DeviceResult, string>, string> = {
  refused: "这个浏览器还没允许工作台使用它的通行密钥。",
  canceled: "没有完成，可以再试一次。",
};

/** Longer than a double-click takes: the second press may be meant for the page under the card. */
const SETTLE_MS = 500;

/** A configuration's name may be too long for a button. */
function short(name: string): string {
  const letters = [...name];
  return letters.length > 12 ? `${letters.slice(0, 11).join("")}…` : name;
}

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
  const [waiting, setWaiting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The site or the person may give up while this browser's own dialog is open.
  const gone = useRef(new AbortController()).current;
  useEffect(() => () => gone.abort(), []);

  const device = deviceRequest(ask);
  const allow = howToAllow(ask);
  const askDevice = async () => {
    setWaiting(true);
    setFailure(null);
    const result = device
      ? await device(gone.signal).catch((error: Error) => error.name)
      : "refused";
    if (gone.signal.aborted) return;
    setWaiting(false);
    if (typeof result === "string") setFailure(result);
    else onAnswer(result);
  };

  const create = ask.kind === "create";
  const saved = create ? [] : ask.saved;
  const inert = waiting || !settled;
  const instead = device || allow ? "。" : "，请换一种方式。";
  const button = (primary: boolean) => (primary ? "btn primary" : "btn");
  return (
    <div id="passkey-card" class="floating stack" role="dialog" aria-label="通行密钥请求">
      <p>
        <strong>
          {new URL(ask.origin).host} {create ? "想创建通行密钥" : "想用通行密钥登录"}
        </strong>
        <span class="hint">
          {create
            ? `账号：${ask.name}`
            : saved.length > 0
              ? `「${profileName}」里保存的：`
              : `「${profileName}」里没有能用的通行密钥${instead}`}
        </span>
      </p>
      {create && !ask.savable && (
        <p class="hint">
          这个网站要的通行密钥不能保存到「{profileName}」{instead}
        </p>
      )}
      {saved.length > 0 && (
        <ul class="list">
          {saved.map(({ id, name }) => (
            <Row
              key={id}
              title={name}
              actions={
                <button
                  type="button"
                  class={button(saved.length === 1)}
                  aria-label={`用「${name}」登录`}
                  disabled={inert}
                  onClick={() => onAnswer({ by: "profile", credential: id })}
                >
                  登录
                </button>
              }
            />
          ))}
        </ul>
      )}
      {failure && (
        <p class="hint" role="alert">
          {FAILURES[failure as keyof typeof FAILURES] ?? `这台设备没能完成（${failure}）。`}
          {failure === "refused" && allow && "在终端里运行一次，再重启浏览器。"}
        </p>
      )}
      {failure === "refused" && allow && <Command>{allow}</Command>}
      <div class="actions">
        {(device || allow) && (
          <button
            type="button"
            class={button(device !== null && saved.length === 0)}
            disabled={inert}
            onClick={() => void askDevice()}
          >
            {waiting ? "在这台设备上确认…" : "用这台设备"}
          </button>
        )}
        {create && ask.savable && (
          <button
            type="button"
            class={button(device === null)}
            disabled={inert}
            onClick={() => onAnswer({ by: "profile" })}
          >
            保存到「{short(profileName)}」
          </button>
        )}
        <button
          type="button"
          class="btn quiet"
          onClick={() => onAnswer({ error: "NotAllowedError" })}
        >
          取消
        </button>
      </div>
    </div>
  );
}
