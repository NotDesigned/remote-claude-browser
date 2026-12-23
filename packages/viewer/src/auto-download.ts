/**
 * Remote downloads are handed to this browser right away instead of waiting for a "save" click;
 * the gateway then keeps the file only for a short retry window. The tray offers what the browser
 * may not have saved, for DOWNLOAD_NOTICE_MS once it is finished.
 */
import type { DownloadEntry } from "./chrome/downloads";
import type { RuntimeAction } from "./app/runtime-state";

export const DOWNLOAD_NOTICE_MS = 15_000;

/**
 * A download link from the gateway, if it is one: same origin and under a session (`/s/…`). Anything
 * else is never followed, whatever the message says.
 */
export function safeDownloadHref(
  href: string | undefined,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || !url.pathname.startsWith("/s/")) return null;
  return `${url.pathname}${url.search}`;
}

export function startClientDownload(href: string, name: string): void {
  const safe = safeDownloadHref(href);
  if (safe === null) return;
  const link = document.createElement("a");
  link.href = safe;
  link.download = name;
  link.rel = "noopener";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

export interface DownloadNotices {
  /** What the gateway lists after a (re)connection: offered, never downloaded again. */
  listed(entries: readonly DownloadEntry[]): void;
  /** Progress of one download. */
  updated(entry: DownloadEntry): void;
  dispose(): void;
}

/** `dismissed` holds the downloads closed on this page, which stay closed after a reconnect. */
export function createDownloadNotices(options: {
  dismissed: Set<string>;
  dispatch(action: RuntimeAction): void;
  start?: typeof startClientDownload;
  /** A phone's browser may refuse a save nobody tapped for, so it keeps the button. */
  phone?: boolean;
}): DownloadNotices {
  const { dismissed, dispatch } = options;
  const start = options.start ?? startClientDownload;
  const phone = options.phone ?? /\bMobi/.test(navigator.userAgent);
  const started = new Set<string>();
  const shown = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const show = (id: string) => {
    if (shown.has(id)) return;
    shown.add(id);
    dispatch({ type: "shown-downloads", ids: new Set(shown) });
  };
  const dismissSoon = (id: string) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      dismissed.add(id);
      dispatch({ type: "dismiss-download", id });
    }, DOWNLOAD_NOTICE_MS);
    timers.add(timer);
  };
  return {
    listed(entries) {
      const open = entries.filter((entry) => !dismissed.has(entry.id));
      dispatch({ type: "downloads", downloads: open });
      for (const entry of open) {
        started.add(entry.id);
        show(entry.id);
        if (entry.state !== "active") dismissSoon(entry.id);
      }
    },
    updated(entry) {
      if (dismissed.has(entry.id)) return;
      dispatch({ type: "download", message: entry });
      // The link works from the start: the browser saves the file as it arrives, and shows that.
      if (entry.href && !started.has(entry.id)) {
        started.add(entry.id);
        start(entry.href, entry.name);
      }
      if (entry.state === "canceled") show(entry.id);
      if (entry.state !== "done") return;
      if (phone) show(entry.id);
      if (shown.has(entry.id)) dismissSoon(entry.id);
      else dispatch({ type: "dismiss-download", id: entry.id });
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
