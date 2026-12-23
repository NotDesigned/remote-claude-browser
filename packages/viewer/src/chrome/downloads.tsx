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

/** A file on its way, here or there: its name, and how much of it has arrived. */
export function TransferRow(props: {
  id?: string;
  name: string;
  /** The accessible name of the progress. */
  label: string;
  /** Bytes. */
  done: number;
  total: number;
  /** Said while the total is not known (0). */
  unknown: string;
  /** What became of it, once it is no longer on its way. */
  over?: string;
}) {
  const { total } = props;
  const done = Math.min(Math.max(0, props.done), total);
  const known = total > 0;
  return (
    <div class="row">
      <span class="transfer-name" title={props.name}>
        {props.name}
      </span>
      {props.over === undefined && (
        <progress
          id={props.id}
          aria-label={props.label}
          max={known ? total : undefined}
          value={known ? done : undefined}
        />
      )}
      <span class="transfer-status" aria-live="polite">
        {props.over ??
          (known
            ? `${Math.round((done / total) * 100)}% · ${formatBytes(done)} / ${formatBytes(total)}`
            : props.unknown)}
      </span>
    </div>
  );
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
  const href = safeDownloadHref(download.href);
  return (
    <li class="download-entry" data-download-id={download.id} data-state={download.state}>
      <TransferRow
        name={download.name}
        label={`Downloading ${download.name}`}
        done={download.recv}
        total={download.total}
        unknown={`已接收 ${formatBytes(download.recv)}`}
        over={
          download.state === "active"
            ? undefined
            : download.state === "canceled"
              ? "已取消"
              : href === null
                ? "已完成，准备中…"
                : "已完成"
        }
      />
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
