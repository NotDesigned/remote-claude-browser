/**
 * Idle period before a browser account with no running sessions is closed. Its clock starts only
 * when the last session using the account went to sleep or ended, so it never closes Chrome under
 * a session that is still in its grace period; it keeps the browser warm for a quick resume.
 */
export const ACCOUNT_IDLE_CLOSE_MS = 15 * 60_000;
/**
 * Grace period before an offline session's pages are released. A claude.ai conversation page holds
 * 150-500 MB, and a slept session comes back with the same pages reloaded.
 */
export const SESSION_IDLE_GRACE_MS = 30 * 60_000;
/**
 * Offline sessions one user may keep running at once. Two covers a computer and a phone, while one
 * user's offline pages stay a small share of the memory budget.
 */
export const IDLE_KEEP_PER_USER = 2;

/**
 * The grace period in use: MIRROR_IDLE_GRACE_MS (milliseconds) when set, else
 * SESSION_IDLE_GRACE_MS (one minute in end-to-end tests). Compose passes an unset variable as "".
 */
export function sessionIdleGraceMs(value: string | undefined, e2e: boolean): number {
  if (value === undefined || value.trim() === "") return e2e ? 60_000 : SESSION_IDLE_GRACE_MS;
  const ms = Number(value.trim());
  if (!Number.isSafeInteger(ms) || ms < 0)
    throw new Error("MIRROR_IDLE_GRACE_MS must be a whole number of milliseconds");
  return ms;
}

/**
 * A background tab nobody has looked at for this long is put to sleep: its page closes and opens
 * again when the tab is activated (session/tabs.ts). Pages writing a reply, authorizing CPA, using
 * the microphone or showing the picture stay open.
 */
export const TAB_REST_MS = 20 * 60_000;

/** MIRROR_TAB_REST_MS when set (0 keeps every tab open), else TAB_REST_MS; off in e2e. */
export function tabRestMs(value: string | undefined, e2e: boolean): number {
  if (value === undefined || value.trim() === "") return e2e ? 0 : TAB_REST_MS;
  const ms = Number(value.trim());
  if (!Number.isSafeInteger(ms) || ms < 0)
    throw new Error("MIRROR_TAB_REST_MS must be a whole number of milliseconds");
  return ms;
}

/** The default number of offline sessions kept per user: MIRROR_IDLE_KEEP_PER_USER when set. */
export function idleKeepPerUser(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return IDLE_KEEP_PER_USER;
  const count = Number(value.trim());
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error("MIRROR_IDLE_KEEP_PER_USER must be a whole number of sessions");
  return count;
}
