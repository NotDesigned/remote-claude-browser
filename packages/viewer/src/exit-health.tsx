import type { ExitHealth } from "./network-api";
import { Loading } from "./ui";

/** The last check of an exit: whether it works, where it comes out, and when it was asked. */
export function ExitHealthDetails({ health }: { health?: ExitHealth }) {
  if (!health || health.status === "unchecked") return <p class="hint">尚未检查出口</p>;
  if (health.status === "checking") return <Loading>正在检查出口…</Loading>;
  const place = [health.exitCity, health.exitCountry, health.timeZone].filter(Boolean).join(" · ");
  return (
    <div class="exit-health" role="status">
      <p class="hint" data-tone={health.status === "error" ? "bad" : "ok"}>
        <span class="dot" aria-hidden="true" />
        {health.status === "healthy" ? "出口可用" : (health.error ?? "出口不可用")}
        {health.exitIp && (
          <>
            {" "}
            · <code>{health.exitIp}</code>
          </>
        )}
      </p>
      {health.timeZone && <p class="hint">{place}</p>}
      {health.checkedAt && (
        <p class="hint">检测时间：{new Date(health.checkedAt).toLocaleString()}</p>
      )}
      {health.status === "healthy" &&
        health.browserTimeZone &&
        health.timeZone !== health.browserTimeZone && (
          <p class="message" data-tone="warn">
            出口时区已变化，浏览器仍使用 {health.browserTimeZone}
            。请结束该配置的所有会话，等待约两分钟至「运行中」消失后再打开，使本地时间与出口一致。
          </p>
        )}
    </div>
  );
}
