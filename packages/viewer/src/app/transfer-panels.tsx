/** Files and clipboard: the local file picker, upload progress and the download tray. */
import type { TabId } from "@mirror/protocol";
import { useEffect, useState, type MutableRef } from "preact/hooks";
import { apiRequest } from "../api";
import { DownloadTray, TransferRow, type DownloadEntry } from "../chrome/downloads";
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

/** An upload done sooner than this, such as a pasted picture, shows nothing of itself. */
const UPLOAD_CARD_DELAY_MS = 500;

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
  const phase = uploadState?.phase;
  // One card from the choice of a file to its arrival; once in sight, it stays.
  const [cardShown, setCardShown] = useState(false);
  useEffect(() => {
    if (phase !== "uploading") return setCardShown(phase === "picking" || phase === "error");
    const timer = setTimeout(() => setCardShown(true), UPLOAD_CARD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  const choose = () => fileInputRef.current?.click();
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
      {uploadState !== null && cardShown && (
        <section id="upload-panel" class="floating" aria-label="上传文件">
          {phase === "picking" && (
            <>
              <p role="status">
                请选择本机文件 <span class="hint">单文件 ≤100 MB，单批 ≤500 MB</span>
              </p>
              <div class="actions">
                <button type="button" class="btn primary" onClick={choose}>
                  选择本机文件
                </button>
                <button type="button" class="btn quiet" onClick={onCancelUpload}>
                  取消上传
                </button>
              </div>
            </>
          )}
          {phase === "uploading" && (
            <div class="section-head">
              <TransferRow
                id="upload-progress"
                name={uploadState.name}
                label={`正在上传 ${uploadState.name}`}
                done={uploadState.loaded}
                total={uploadState.total}
                unknown="正在准备…"
              />
              <button id="upload-cancel" class="btn quiet" type="button" onClick={onCancelUpload}>
                取消上传
              </button>
            </div>
          )}
          {phase === "error" && (
            <>
              {uploadState.name && <span class="transfer-name">{uploadState.name}</span>}
              <p class="message" data-tone="bad" role="alert">
                {uploadState.error}
              </p>
              <div class="actions">
                <button type="button" class="btn primary" onClick={choose}>
                  重新选择文件
                </button>
                <button type="button" class="btn quiet" onClick={onCancelUpload}>
                  关闭
                </button>
              </div>
            </>
          )}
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
