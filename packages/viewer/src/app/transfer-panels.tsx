/** Files and clipboard: the local file picker, upload progress and the download tray. */
import type { TabId } from "@mirror/protocol";
import { useEffect, useState, type MutableRef } from "preact/hooks";
import { apiRequest } from "../api";
import { DownloadTray, type DownloadEntry } from "../chrome/downloads";
import type { UploadState } from "../uploads";

export interface TransferPanelsProps {
  fileInputRef: MutableRef<HTMLInputElement | null>;
  uploadState: UploadState | null;
  /** The downloads the tray offers. */
  downloads: readonly DownloadEntry[];
  /** The session downloads are canceled in. */
  sid: string | undefined;
  onSelectFiles(tab: TabId, input: HTMLInputElement): void;
  onCancelFilePick(tab: TabId): void;
  onCancelUpload(): void;
  onDismissDownload(id: string): void;
}

/** How long an upload runs before it offers 取消上传: a quick one shows nothing but the bar. */
export const UPLOAD_CANCEL_DELAY_MS = 1500;

export function TransferPanels({
  fileInputRef,
  uploadState,
  downloads,
  sid,
  onSelectFiles,
  onCancelFilePick,
  onCancelUpload,
  onDismissDownload,
}: TransferPanelsProps) {
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const uploading = uploadState?.phase === "uploading";
  const [cancellable, setCancellable] = useState(false);
  useEffect(() => {
    setCancellable(false);
    if (!uploading) return;
    const timer = setTimeout(() => setCancellable(true), UPLOAD_CANCEL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [uploading]);
  return (
    <aside id="transfer-panels" aria-label="文件与剪贴板">
      <input
        ref={fileInputRef}
        id="local-file-picker"
        type="file"
        multiple={uploadState?.multiple ?? false}
        hidden
        onChange={(event) => {
          if (uploadState === null) event.currentTarget.value = "";
          else onSelectFiles(uploadState.tab, event.currentTarget);
        }}
        onCancel={() => {
          if (uploadState !== null) onCancelFilePick(uploadState.tab);
        }}
      />
      {/* Uploading: a thin bar along the bottom edge, over everything, taking no room. */}
      {uploadState?.phase === "uploading" && (
        <div
          id="upload-progress"
          role="progressbar"
          aria-label={uploadState.name || "正在上传附件"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={
            uploadState.total > 0
              ? Math.round((uploadState.loaded / uploadState.total) * 100)
              : undefined
          }
          data-indeterminate={uploadState.total > 0 ? undefined : "true"}
        >
          <span
            style={
              uploadState.total > 0
                ? { width: `${(uploadState.loaded / uploadState.total) * 100}%` }
                : undefined
            }
          />
        </div>
      )}
      {/* A long upload can be stopped: a small pill just above the bar, not a panel. */}
      {uploading && cancellable && (
        <button id="upload-cancel" class="btn" type="button" onClick={onCancelUpload}>
          取消上传
        </button>
      )}
      {/* Only what needs the person: a tap to open the picker, or a failure. */}
      {uploadState !== null &&
        (uploadState.phase === "picking" || uploadState.phase === "error") && (
          <section id="upload-panel" class="floating" role="status">
            <span>{uploadState.name}</span>
            {uploadState.phase === "picking" && (
              <small class="hint">单文件 ≤100 MB，单批 ≤500 MB</small>
            )}
            <div class="actions">
              {uploadState.phase === "picking" && (
                <button
                  type="button"
                  class="btn primary"
                  onClick={() => fileInputRef.current?.click()}
                >
                  选择本机文件
                </button>
              )}
              <button type="button" class="btn quiet" onClick={onCancelUpload}>
                {uploadState.phase === "picking" ? "取消上传" : "关闭"}
              </button>
            </div>
          </section>
        )}
      <DownloadTray
        downloads={downloads}
        error={downloadError}
        onCancel={async (id) => {
          if (!sid) return;
          setDownloadError(null);
          try {
            await apiRequest(
              `/s/${encodeURIComponent(sid)}/downloads/${encodeURIComponent(id)}`,
              "DELETE",
            );
          } catch {
            setDownloadError("取消下载失败，请重试");
          }
        }}
        onDismiss={onDismissDownload}
      />
    </aside>
  );
}
