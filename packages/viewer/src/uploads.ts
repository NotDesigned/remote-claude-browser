/**
 * File-upload relay, viewer half. When the remote page asks for a file the local picker opens at
 * once, on the strength of the tap that made the page ask; a browser that refuses gets a panel with
 * a button to tap instead. A local rrweb-clone input keeps its own native picker. Either way File
 * objects are staged until the gateway's authoritative fileChooserOpened key arrives (or vice
 * versa), and each bounded file is streamed as one raw, same-origin request in selection order.
 */
import {
  MAX_UPLOAD_NAME_LENGTH,
  MAX_UPLOAD_TYPE_LENGTH,
  type Down,
  type TabId,
  type UploadHeaders,
} from "@mirror/protocol";

/** A file request or files staged wait this long for the other half. */
const STAGE_TIMEOUT_MS = 2 * 60 * 1_000;
const UPLOAD_FAILED = "上传失败，请重试。";

type FilePick = Extract<Down, { t: "filepick" }>;

interface PendingPick {
  message: FilePick;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface Selection {
  files: File[];
  timer: ReturnType<typeof setTimeout>;
}

export interface UploadState {
  tab: TabId;
  /** `choosing`: the native picker is open, so nothing needs showing. `picking`: it needs a tap. */
  phase: "choosing" | "picking" | "uploading" | "done" | "error";
  multiple: boolean;
  loaded: number;
  /** 0 until the page is ready to take the files. */
  total: number;
  /** The file on its way, or the one that failed. */
  name: string;
  /** Why it failed. */
  error?: string;
}

export interface FileUploadRelayOptions {
  onState?: (state: UploadState | null) => void;
  /** Opens the native picker straight away; false when the browser will not allow it. */
  openPicker?: (multiple: boolean) => boolean;
  fetch?: typeof fetch;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  onError?: (error: unknown) => void;
}

export interface FileUploadRelay {
  handlePick(message: FilePick, sessionId: string): void;
  /** Whether the page's request for files in this tab is still open. */
  waiting(tab: TabId): boolean;
  select(tab: TabId, input: HTMLInputElement): void;
  /** Stage files that did not come from a file input (for example a pasted screenshot). */
  selectFiles(tab: TabId, files: readonly File[]): void;
  /** The native picker was dismissed: gives this tab's pending request back to the remote page. */
  cancelPick(tab: TabId): void;
  cancel(): void;
  clear(): void;
  dispose(): void;
}

export function createFileUploadRelay(options: FileUploadRelayOptions = {}): FileUploadRelay {
  const request = options.fetch ?? fetch;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const report = options.onError ?? (() => undefined);
  const picks = new Map<TabId, PendingPick>();
  const selections = new Map<TabId, Selection>();
  const active = new Map<AbortController, PendingPick>();
  /** The requests seen: each comes over the socket, and as the answer to who asked for it. */
  const taken = new Set<string>();
  let disposed = false;

  /** Tells the remote page that no file comes for this request. */
  const giveUp = (pick: PendingPick) =>
    void request(uploadUrl(pick), { method: "DELETE" }).catch(() => undefined);

  const clearPick = (tab: TabId): PendingPick | undefined => {
    const pick = picks.get(tab);
    if (pick !== undefined) cancel(pick.timer);
    picks.delete(tab);
    return pick;
  };

  const clearSelection = (tab: TabId): Selection | undefined => {
    const selection = selections.get(tab);
    if (selection !== undefined) cancel(selection.timer);
    selections.delete(tab);
    return selection;
  };

  const pair = (tab: TabId): void => {
    const pick = picks.get(tab);
    const selection = selections.get(tab);
    if (pick === undefined || selection === undefined) return;
    clearPick(tab);
    clearSelection(tab);
    const controller = new AbortController();
    active.set(controller, pick);
    const { multiple } = pick.message;
    let sending = "";
    const notify = (loaded: number, total: number, name: string) => {
      sending = name;
      options.onState?.({ tab, phase: "uploading", multiple, loaded, total, name });
    };
    notify(
      0,
      selection.files.reduce((sum, file) => sum + file.size, 0),
      selection.files[0]?.name ?? "",
    );
    const transport = options.fetch ?? ((url, init) => xhrUpload(url, init, notify));
    void uploadBatch(transport, pick, selection.files, controller.signal, notify)
      .then(() => {
        if (!controller.signal.aborted)
          options.onState?.({
            tab,
            phase: "done",
            multiple: false,
            loaded: 1,
            total: 1,
            name: "",
          });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        options.onState?.({
          tab,
          phase: "error",
          multiple,
          loaded: 0,
          total: 0,
          name: sending,
          error: error instanceof Error ? error.message : UPLOAD_FAILED,
        });
        giveUp(pick);
        report(error);
      })
      .finally(() => active.delete(controller));
  };

  return {
    handlePick(message, sessionId) {
      if (disposed) return;
      validatePick(message);
      if (sessionId.trim() === "") throw new TypeError("sessionId must not be empty");
      if (taken.has(message.key)) return;
      taken.add(message.key);
      for (const [controller, previous] of active) {
        if (previous.message.tab === message.tab) {
          controller.abort();
          active.delete(controller);
        }
      }
      clearPick(message.tab);
      const timer = schedule(() => {
        picks.delete(message.tab);
        clearSelection(message.tab);
        options.onState?.({
          tab: message.tab,
          phase: "error",
          multiple: message.multiple,
          loaded: 0,
          total: 0,
          name: "",
          error: "等待选择文件已超时。",
        });
      }, STAGE_TIMEOUT_MS);
      picks.set(message.tab, { message, sessionId, timer });
      pair(message.tab);
      // Files already staged (a paste) have just paired, and there is nothing left to choose.
      if (!picks.has(message.tab)) return;
      options.onState?.({
        tab: message.tab,
        phase: options.openPicker?.(message.multiple) === true ? "choosing" : "picking",
        multiple: message.multiple,
        loaded: 0,
        total: 0,
        name: "",
      });
    },
    waiting: (tab) => picks.has(tab),
    select(tab, input) {
      if (disposed) return;
      const files = input.files === null ? [] : Array.from(input.files);
      // File objects remain readable after reset and resetting allows the same file to be picked.
      input.value = "";
      this.selectFiles(tab, files);
    },
    selectFiles(tab, files) {
      if (disposed || files.length === 0) return;
      clearSelection(tab);
      const timer = schedule(() => selections.delete(tab), STAGE_TIMEOUT_MS);
      selections.set(tab, { files: [...files], timer });
      pair(tab);
    },
    cancelPick(tab) {
      const pick = clearPick(tab);
      clearSelection(tab);
      if (pick === undefined) return;
      giveUp(pick);
      options.onState?.(null);
    },
    cancel() {
      this.clear();
    },
    clear() {
      for (const pick of [...picks.values(), ...active.values()]) giveUp(pick);
      for (const controller of active.keys()) controller.abort();
      active.clear();
      for (const tab of [...picks.keys()]) clearPick(tab);
      for (const tab of [...selections.keys()]) clearSelection(tab);
      options.onState?.(null);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      this.clear();
    },
  };
}

/** The gateway's one address for a file request (validatePick checked its key). */
const uploadUrl = ({ sessionId, message }: PendingPick) =>
  `/s/${encodeURIComponent(sessionId)}/u/${message.key}`;

async function uploadBatch(
  request: typeof fetch,
  pick: PendingPick,
  files: readonly File[],
  signal: AbortSignal,
  progress: (loaded: number, total: number, name: string) => void,
): Promise<void> {
  const { message } = pick;
  if (files.length > message.maxFiles) throw new Error("所选文件数量超过上限。");
  if (!message.multiple && files.length !== 1) {
    throw new Error("这里只接受一个文件。");
  }
  let totalSize = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > message.maxFileBytes) {
      progress(0, 0, file.name);
      throw new Error("文件超过单个文件的大小上限。");
    }
    totalSize += file.size;
    if (!Number.isSafeInteger(totalSize) || totalSize > message.maxTotalBytes) {
      throw new Error("所选文件超过一次上传的大小上限。");
    }
    if (encodeURIComponent(file.name).length > MAX_UPLOAD_NAME_LENGTH) {
      progress(0, 0, file.name);
      throw new Error("文件名太长。");
    }
    if (file.type.length > MAX_UPLOAD_TYPE_LENGTH || /[^\x20-\x7e]/.test(file.type)) {
      progress(0, 0, file.name);
      throw new Error("文件的类型无效。");
    }
  }

  const url = uploadUrl(pick);
  let completedBytes = 0;
  for (const [index, file] of files.entries()) {
    progress(completedBytes, totalSize, file.name);
    const response = await request(url, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/octet-stream",
        "x-mirror-file-index": String(index),
        "x-mirror-file-offset": String(completedBytes),
        "x-mirror-file-count": String(files.length),
        "x-mirror-file-size": String(file.size),
        "x-mirror-total-size": String(totalSize),
        "x-mirror-file-name": encodeURIComponent(file.name),
        "x-mirror-file-type": encodeURIComponent(file.type),
      } satisfies UploadHeaders & Record<string, string>,
      body: file,
      signal,
    });
    if (!response.ok) throw new Error(UPLOAD_FAILED);
    completedBytes += file.size;
    progress(completedBytes, totalSize, file.name);
  }
}

/** XHR streams browser File bodies and reports actual upstream progress without ArrayBuffers. */
function xhrUpload(
  url: RequestInfo | URL,
  init: RequestInit | undefined,
  progress: (loaded: number, total: number, name: string) => void,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", String(url));
    const headers = init?.headers as Record<string, string>;
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    const total = Number(headers["x-mirror-total-size"]);
    const name = decodeURIComponent(headers["x-mirror-file-name"] ?? "");
    const abort = () => xhr.abort();
    const signal = init?.signal;
    const finish = () => signal?.removeEventListener("abort", abort);
    xhr.timeout = 10 * 60 * 1000;
    xhr.upload.onprogress = (event) =>
      progress(Number(headers["x-mirror-file-offset"] ?? 0) + event.loaded, total, name);
    xhr.onload = () => {
      finish();
      resolve(new Response(null, { status: xhr.status }));
    };
    xhr.onerror = () => {
      finish();
      reject(new Error("连接中断，上传失败。"));
    };
    xhr.ontimeout = () => {
      finish();
      reject(new Error("上传超时。"));
    };
    xhr.onabort = () => {
      finish();
      reject(new DOMException("Upload canceled", "AbortError"));
    };
    if (signal?.aborted) {
      finish();
      reject(new DOMException("Upload canceled", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(init?.body as File);
  });
}

function validatePick(message: FilePick): void {
  if (message.key === "" || !/^[A-Za-z0-9_-]+$/.test(message.key)) {
    throw new TypeError("filepick key must be URL-safe");
  }
  for (const [name, value] of [
    ["maxFiles", message.maxFiles],
    ["maxFileBytes", message.maxFileBytes],
    ["maxTotalBytes", message.maxTotalBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
}
