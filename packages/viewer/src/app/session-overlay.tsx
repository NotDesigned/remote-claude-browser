/** The card over the page while there is no running session: starting, ending, ended, failed. */
import { gateUrl } from "../api";
import { clientReturnUrl } from "../client-session";
import { mayPass, type SessionState } from "./session-state";

export interface ClientSessionOverlayProps {
  session: SessionState;
  /** Retry what failed: starting the session, or ending it. */
  onRetry(): void;
}

function title({ phase, error, endFailure }: SessionState): string {
  if (phase === "replaced") return "此会话已在另一页面打开";
  if (phase === "closed") return "当前会话已结束";
  if (phase === "ending") return "正在结束会话…";
  if (phase === "error") return endFailure ? "未能结束会话" : "暂时无法打开会话";
  return error ? "正在重新打开会话…" : "正在打开独立会话…";
}

function detail({ phase, error }: SessionState): string | undefined {
  if (phase === "replaced") return "可以在那里继续，或另开一个。";
  if (phase === "error" || phase === "starting") return error?.message;
  return undefined;
}

export function ClientSessionOverlay({ session: state, onRetry }: ClientSessionOverlayProps) {
  const { phase, error, endFailure, picked, session } = state;
  const reason = detail(state);
  const failure = phase === "error" || phase === "starting" ? error : null;
  const owned = failure?.ownedSessions ?? [];
  // Trying the same again is the last thing to do where something else would help.
  const exitFailure = failure?.code.startsWith("EXIT_") === true;
  const otherWay = owned.length > 0 || failure?.status === 401 || exitFailure;
  return (
    <section
      id="client-session-overlay"
      class="page-cover"
      data-phase={phase}
      aria-labelledby="client-session-title"
    >
      <div class="floating client-session-card">
        {/* Only what happened is announced, not the buttons below it. */}
        <div role={phase === "error" || phase === "replaced" ? "alert" : "status"}>
          <h1 id="client-session-title">
            {(phase === "starting" || phase === "ending") && (
              <span class="spinner" aria-hidden="true" />
            )}
            {title(state)}
          </h1>
          {reason && <p class="hint">{reason}</p>}
          {mayPass(state) && <p class="hint">会自动重试。</p>}
        </div>
        <div class="actions client-session-actions">
          {owned.map(({ sid, label }) => (
            <a
              class={owned.length === 1 ? "btn primary" : "btn"}
              key={sid}
              href={clientReturnUrl(sid)}
            >
              返回{label}
            </a>
          ))}
          {phase === "replaced" && (
            <a class="btn primary" href="/?new=1" target="_blank" rel="noopener">
              另开独立会话
            </a>
          )}
          {phase === "closed" && (
            <button
              id="client-session-reopen"
              type="button"
              class="btn primary"
              onClick={() => window.location.assign("/?new=1")}
            >
              重新开启会话
            </button>
          )}
          {failure?.status === 401 && (
            <a class="btn primary" href={gateUrl(window.location)}>
              重新登录
            </a>
          )}
          {exitFailure && (
            <a class="btn primary" href="/?new=1">
              重新选择配置并设置出口
            </a>
          )}
          {phase === "error" && (
            <button
              id="client-session-retry"
              type="button"
              class={otherWay ? "btn quiet" : "btn primary"}
              onClick={onRetry}
            >
              {endFailure ? "重试结束" : "重试"}
            </button>
          )}
          {failure !== null && !endFailure && !otherWay && picked !== null && (
            <a class="btn" href="/?new=1">
              重新选择配置
            </a>
          )}
          {phase === "error" && endFailure && session !== null && (
            <a class="btn" href={clientReturnUrl(session.sid)}>
              返回当前会话
            </a>
          )}
        </div>
      </div>
    </section>
  );
}
