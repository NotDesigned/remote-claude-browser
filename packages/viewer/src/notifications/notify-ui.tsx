/**
 * 「网页通知」 in the ⋯ menu, and the prompt shown when a page asks to send notifications. The
 * prompt does not block the page: it sits over the top of the mirror until answered.
 */
import type { NotificationsControl } from "./use-notifications";
import { notifySummary, siteLabel } from "./policy";
import { MenuChoices } from "../shell-bar";
import { Icon } from "../ui";

export function NotificationMenuSection({ control }: { control: NotificationsControl }) {
  const { state } = control;
  if (state === null) return null;
  const summary = notifySummary(state.settings, state.device);
  const sites = Object.keys(state.settings.origins).length;
  const unsupported = state.device === "unsupported";
  return (
    <div id="shell-notify-setting" data-notify-tone={summary.tone}>
      <MenuChoices
        label="网页通知"
        value={unsupported ? null : state.settings.enabled ? "true" : "false"}
        options={NOTIFY_CHOICES}
        disabled={unsupported}
        dataAttr="data-notify-enabled"
        onChange={(value) => control.setEnabled(value === "true")}
      >
        <p class="hint">{summary.text}</p>
        {sites > 0 && (
          <button type="button" class="btn quiet" onClick={() => control.resetSites()}>
            清除 {sites} 个网站的选择
          </button>
        )}
      </MenuChoices>
    </div>
  );
}

const NOTIFY_CHOICES = [
  ["true", "开启"],
  ["false", "关闭"],
] as const;

export function NotificationPrompts({ control }: { control: NotificationsControl }) {
  const ask = control.state?.asks[0];
  if (ask === undefined) return null;
  const blocked = control.state?.device === "denied";
  // No notifications in this browser at all: an iPhone or iPad tab rather than a home-screen app.
  // An 「允许」 here could only fail, so say how to get them instead.
  if (control.state?.device === "unsupported")
    return (
      <div
        id="notify-prompt"
        class="floating"
        role="dialog"
        aria-label="网页通知请求"
        data-origin={ask.origin}
      >
        <p>
          <strong>{siteLabel(ask.origin)} 想给你发通知</strong>
          <span class="hint">
            这个浏览器不能显示网页通知。iPhone、iPad
            上需要先用分享按钮把工作台「添加到主屏幕」，再从主屏幕上的图标打开工作台，在那里允许通知（iOS
            16.4 及以上）。
          </span>
        </p>
        <div class="actions">
          <button
            type="button"
            data-notify-answer="unsupported"
            class="btn primary"
            onClick={() => control.dismiss(ask.id)}
          >
            知道了
          </button>
        </div>
      </div>
    );
  return (
    <div
      id="notify-prompt"
      class="floating"
      role="dialog"
      aria-label="网页通知请求"
      data-origin={ask.origin}
    >
      <p>
        <strong>{siteLabel(ask.origin)} 想给你发通知</strong>
        <span class="hint">
          {blocked
            ? "浏览器已阻止本站通知，请先在浏览器的网站设置里允许"
            : "允许后，任务完成等提醒会出现在这台设备上"}
        </span>
      </p>
      <div class="actions">
        <button
          type="button"
          data-notify-answer="deny"
          class="btn"
          onClick={() => control.answer(ask.id, false)}
        >
          拒绝
        </button>
        <button
          type="button"
          data-notify-answer="allow"
          class="btn primary"
          onClick={() => control.answer(ask.id, true)}
        >
          允许
        </button>
        <button
          type="button"
          class="icon-btn"
          aria-label="以后再说"
          title="以后再说"
          onClick={() => control.dismiss(ask.id)}
        >
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}
