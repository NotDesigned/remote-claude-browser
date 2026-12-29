/**
 * The page people sign in on. It looks like the workbench because it is made of the workbench's own
 * style sheets, and it is self-contained: nothing else is served before signing in.
 */
import { readFileSync } from "node:fs";

/** A file's text. build.mjs puts the text itself in the bundle, which has no source tree. */
const inline = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const STYLE = [
  inline("../../../viewer/src/styles/tokens.css"),
  inline("../../../viewer/src/styles/ui.css"),
  inline("./gate-page.css"),
].join("\n");
const ICON = encodeURIComponent(inline("../../../viewer/src/icon.svg"));

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export function renderGatePage(error?: string, oidcLabel?: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${ICON}">
<title>登录 · 远程 Claude</title>
<script>
// The same as in the workbench's index.html (packages/viewer/src/app/use-theme.test.ts).
(function () {
  var system = matchMedia("(prefers-color-scheme: dark)");
  var show = function () {
    var chosen = null;
    try {
      chosen = localStorage.getItem("mirror.theme");
    } catch (error) {}
    if (chosen !== "light" && chosen !== "dark") chosen = system.matches ? "dark" : "light";
    document.documentElement.dataset.theme = chosen;
  };
  /* Not in the background: iOS draws a page in both schemes there, and stops it in between. */
  var follow = function () {
    if (!document.hidden) show();
  };
  show();
  system.addEventListener("change", follow);
  document.addEventListener("visibilitychange", follow);
})();
</script>
<style>${STYLE}</style>
</head><body>
<main class="card login">
  <h1>远程 Claude</h1>
  <form method="post" action="/gate">
    <div class="field">
      <label for="access-username">用户名</label>
      <input id="access-username" name="username" type="text" required maxlength="64" autocomplete="username" autocapitalize="none" spellcheck="false">
    </div>
    <div class="field">
      <label for="access-password">密码</label>
      <div class="password">
        <input id="access-password" name="password" type="password" required autocomplete="current-password" ${error ? 'aria-invalid="true" aria-describedby="login-error"' : ""}>
        <button class="icon-btn reveal" type="button" aria-label="显示密码" aria-pressed="false">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/>
            <circle cx="12" cy="12" r="2.5"/>
            <path class="eye-slash" d="m4 4 16 16"/>
          </svg>
        </button>
      </div>
    </div>
    ${error ? `<p id="login-error" class="message" data-tone="bad" role="alert">${escapeHtml(error)}</p>` : ""}
    <button class="btn primary submit" type="submit">
      <span class="spinner" aria-hidden="true" hidden></span>
      <span class="submit-label">登录</span>
    </button>
  </form>
  ${
    oidcLabel
      ? `<p class="divider" aria-hidden="true">或</p>
  <a class="btn" href="/gate/oidc/start">${escapeHtml(oidcLabel)}</a>`
      : ""
  }
  <span class="sr-only" role="status"></span>
</main>
<script>
const password = document.getElementById('access-password');
const reveal = document.querySelector('.reveal');
reveal.addEventListener('click', () => {
  const visible = password.type === 'password';
  password.type = visible ? 'text' : 'password';
  reveal.setAttribute('aria-pressed', String(visible));
});

const form = document.querySelector('form');
const submit = form.querySelector('.submit');
const status = document.querySelector('[role="status"]');
const setSubmitting = (active) => {
  submit.disabled = active;
  submit.querySelector('.spinner').hidden = !active;
  submit.querySelector('.submit-label').textContent = active ? '登录中…' : '登录';
  status.textContent = active ? '正在登录工作台' : '';
};
form.addEventListener('submit', () => setSubmitting(true));
window.addEventListener('pageshow', () => setSubmitting(false));
</script>
</body></html>`;
}
