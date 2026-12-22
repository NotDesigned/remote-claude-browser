/** Download UI outside the mirrored document. */
import type { Down } from "@mirror/protocol";
import { safeDownloadHref } from "../auto-download";
import { Icon } from "../ui";

export type DownloadEntry = Extract<Down, { t: "download" }>;

export interface DownloadTrayProps {
  downloads: readonly DownloadEntry[];
  onDismiss: (id: string) => void;
  onCancel?: (id: string) => void;
  error?: string | null;
}

/** Upsert a progress message without moving an existing download in the tray. */
export function updateDownloads(
  downloads: readonly DownloadEntry[],
  message: DownloadEntry,
): DownloadEntry[] {
  const index = downloads.findIndex((download) => download.id === message.id);
  if (index < 0) return [...downloads, message].slice(-50);
  const next = [...downloads];
  next[index] = message;
  return next;
}

export function dismissDownload(downloads: readonly DownloadEntry[], id: string): DownloadEntry[] {
  return downloads.filter((download) => download.id !== id);
}

function progressPercent(download: DownloadEntry): number | null {
  if (download.state === "done") return 100;
  if (download.total <= 0) return null;
  return Math.round(Math.min(1, Math.max(0, download.recv / download.total)) * 100);
}

function formatBytes(value: number): string {
  const safeValue = Math.max(0, value);
  if (safeValue < 1024) return `${safeValue} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = safeValue;
  let unit = "B";
  for (const candidate of units) {
    amount /= 1024;
    unit = candidate;
    if (amount < 1024) break;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${unit}`;
}

function DownloadItem({
  download,
  onDismiss,
  onCancel,
}: {
  download: DownloadEntry;
  onDismiss: (id: string) => void;
  onCancel?: (id: string) => void;
}) {
  const percent = progressPercent(download);
  const progressText =
    download.total > 0
      ? `${percent ?? 0}% · ${formatBytes(download.recv)} / ${formatBytes(download.total)}`
      : `已接收 ${formatBytes(download.recv)}`;

  const href = safeDownloadHref(download.href);
  return (
    <li class="download-entry" data-download-id={download.id} data-state={download.state}>
      <div class="row">
        <span class="download-name" title={download.name}>
          {download.name}
        </span>
        {download.state === "active" && (
          <progress
            aria-label={`Downloading ${download.name}`}
            max={download.total > 0 ? download.total : undefined}
            value={
              download.total > 0 ? Math.min(Math.max(0, download.recv), download.total) : undefined
            }
          />
        )}
        <span class="download-status" aria-live="polite">
          {download.state === "active"
            ? progressText
            : download.state === "canceled"
              ? "已取消"
              : href === null
                ? "已完成，准备中…"
                : "已完成"}
        </span>
      </div>
      <div class="actions">
        {download.state === "active" && onCancel && (
          <button type="button" class="btn quiet" onClick={() => onCancel(download.id)}>
            取消下载
          </button>
        )}
        {download.state === "done" && href !== null && (
          <a class="btn primary" href={href} download={download.name}>
            保存文件
          </a>
        )}
        <button
          class="icon-btn"
          type="button"
          aria-label={`Dismiss ${download.name}`}
          onClick={() => onDismiss(download.id)}
        >
          <Icon name="close" />
        </button>
      </div>
    </li>
  );
}

export function DownloadTray({ downloads, onDismiss, onCancel, error }: DownloadTrayProps) {
  return (
    <aside
      id="download-tray-layer"
      aria-label="下载文件"
      aria-hidden={downloads.length === 0 ? "true" : undefined}
    >
      {downloads.length > 0 && (
        <section class="floating download-tray">
          <h2>下载文件</h2>
          {error && (
            <p class="message" data-tone="bad" role="alert">
              {error}
            </p>
          )}
          <ul class="list">
            {downloads.map((download) => (
              <DownloadItem
                key={download.id}
                download={download}
                onDismiss={onDismiss}
                onCancel={onCancel}
              />
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}
