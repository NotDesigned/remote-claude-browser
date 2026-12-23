/** An administrator acting as another user: how it starts, and the line above everything after. */
import type { FrontendUser } from "@mirror/protocol";
import { useAsyncAction } from "./async-action";
import { actAs } from "./users";

export function ActingBar({ user }: { user: FrontendUser }) {
  const { busy, error, run } = useAsyncAction();
  return (
    <p id="acting-bar" class="message" data-tone="warn" role="status">
      <span>{error ?? `正在以 ${user.username} 的身份操作`}</span>
      <button type="button" class="btn" disabled={busy} onClick={() => void run(() => actAs(null))}>
        退出
      </button>
    </p>
  );
}
