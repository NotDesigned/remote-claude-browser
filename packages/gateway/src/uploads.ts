/**
 * Gateway side of the file-upload flow.
 * (Viewer half = viewer/src/uploads.ts, viewer domain.)
 *
 * Page.setInterceptFileChooserDialog runs on every attached page and frame session: Chromium asks
 * the session of the process the input is in, and opens a dialog of its own, which nobody sees,
 * where that one has it off. The resulting backendNodeId is the only upload authority: a
 * cookie-guarded, one-time 192-bit key streams bounded file bodies beneath the session upload
 * directory, then DOM.setFileInputFiles applies those absolute paths on the same session. Client
 * filenames are metadata, never directories; every generated path component is validated or
 * sanitized. Pending chooser and partial-batch timers dispatch the same bubbling `cancel` event
 * used by Puppeteer because DOM.setFileInputFiles([]) is a Chromium no-op.
 */
import {
  MAX_UPLOAD_NAME_LENGTH,
  MAX_UPLOAD_TYPE_LENGTH,
  type Down,
  type UploadHeaders,
} from "@mirror/protocol";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { Route } from "./api-route";
import type { BrowserHandle, FlatSessionEventMap } from "./browser/launch";
import { pageOf } from "./browser/target-page";
import { HttpError } from "./http-errors";
import { uniqueKey } from "./transfer-key";
import type { TargetRef } from "./types";

const UPLOAD_CONTENT_TYPE = "application/octet-stream";
const MAX_FILE_COMPONENT_BYTES = 180;

const FILE_INPUT_EXPRESSION =
  "[...document.querySelectorAll('input[type=file]')].find(e => !e.disabled && !e.webkitdirectory)";

function attachmentPointExpression(menuItem: boolean): string {
  const selector = menuItem ? '[role="menuitem"], button' : 'button, [role="button"]';
  const pattern = menuItem
    ? "/upload.*file|attach.*file|from.*computer|上传|添加文件|本机|本地文件/i"
    : "/add.*file|attach|upload|附件|上传|添加文件|添加内容|composer.*(plus|attach)/i";
  return `(() => {
    const label = e => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('data-testid'), e.innerText].filter(Boolean).join(' ');
    const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => !e.disabled && e.getClientRects().length > 0 && ${pattern}.test(label(e)));
    if (!e) return null;
    const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`;
}

export const DEFAULT_MAX_UPLOAD_FILES = 20;
export const DEFAULT_MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_UPLOAD_TOTAL_BYTES = 500 * 1024 * 1024;
export const DEFAULT_FILE_CHOOSER_TIMEOUT_MS = 2 * 60 * 1_000;

type FilePickMsg = Extract<Down, { t: "filepick" }>;

interface UploadMetadata {
  index: number;
  count: number;
  size: number;
  totalSize: number;
  name: string;
  mime: string;
}

/** A file chooser the page opened, until its files are in the page or it is given up. */
interface Pick {
  key: string;
  tabId: string;
  /** The CDP session of the frame the input is in. */
  fileSessionId: string;
  backendNodeId: number;
  multiple: boolean;
  /** Gives the pick up when nothing comes; none while a file is being received. */
  timer?: NodeJS.Timeout | undefined;
  /** From its first file on. */
  batch?: Batch;
}

interface Batch {
  dir: string;
  count: number;
  totalSize: number;
  /** Of the files that are whole. */
  receivedSize: number;
  /** Of all there is so far. */
  received: number;
  nextIndex: number;
  files: string[];
  /** The file being received; aborting ends it. */
  receiving?: AbortController | undefined;
}

export interface UploadManagerOptions {
  sessionId: string;
  browser: BrowserHandle;
  /** Session-owned absolute directory removed after Chromium exits. */
  uploadDir: string;
  publish(message: FilePickMsg): void;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  chooserTimeoutMs?: number;
  /** Test seam; production keys are 192 random bits encoded for URLs. */
  createKey?: () => string;
  onError?: (error: unknown) => void;
}

export interface UploadManager {
  readonly sessionId: string;
  prepare(tabId: string): Promise<FilePickMsg>;
  cancel(key: string): void;
  /** How many bytes have come so far, while files are on their way into the tab. */
  receiving(tabId: string): number | undefined;
  upload(key: string, metadata: UploadMetadata, body: Readable): Promise<void>;
  close(): void;
}

export interface UploadRouteOptions {
  /** The workspace-owner guard; intentionally required with no permissive fallback. */
  preHandler: preHandlerAsyncHookHandler;
  managerFor(sessionId: string): UploadManager | undefined;
}

interface UploadRouteParams {
  sid: string;
  key: string;
}

class UploadRequestError extends HttpError {
  constructor(statusCode: 400 | 404 | 409 | 413, message: string) {
    super(statusCode, { error: message });
  }
}

export async function createUploadManager(options: UploadManagerOptions): Promise<UploadManager> {
  const sessionId = nonEmpty(options.sessionId, "sessionId");
  const uploadDir = resolve(nonEmpty(options.uploadDir, "uploadDir"));
  const maxFiles = positiveInteger(options.maxFiles ?? DEFAULT_MAX_UPLOAD_FILES, "maxFiles");
  const maxFileBytes = positiveInteger(
    options.maxFileBytes ?? DEFAULT_MAX_UPLOAD_FILE_BYTES,
    "maxFileBytes",
  );
  const maxTotalBytes = positiveInteger(
    options.maxTotalBytes ?? DEFAULT_MAX_UPLOAD_TOTAL_BYTES,
    "maxTotalBytes",
  );
  const chooserTimeoutMs = positiveInteger(
    options.chooserTimeoutMs ?? DEFAULT_FILE_CHOOSER_TIMEOUT_MS,
    "chooserTimeoutMs",
  );
  const createKey = options.createKey ?? (() => randomBytes(24).toString("base64url"));
  const report = options.onError ?? (() => undefined);
  const targetsById = new Map<string, TargetRef>();
  const targetsBySession = new Map<string, TargetRef>();
  /** By key; one that is not in here any more has ended. */
  const picks = new Map<string, Pick>();
  const initialEnables: Promise<void>[] = [];
  let collectingInitialTargets = true;
  let closed = false;

  await mkdir(uploadDir, { recursive: true });

  const enableInterception = async (target: TargetRef): Promise<void> => {
    if (closed) return;
    await options.browser.send(target.sessionId, "Page.enable");
    if (closed || targetsBySession.get(target.sessionId) !== target) return;
    await options.browser.send(target.sessionId, "Page.setInterceptFileChooserDialog", {
      enabled: true,
    });
  };

  const runEnable = (target: TargetRef): void => {
    const enabled = enableInterception(target).catch((error: unknown) => {
      // Many a frame is gone before it answers.
      if (!closed && targetsBySession.get(target.sessionId) === target) throw error;
    });
    if (collectingInitialTargets) initialEnables.push(enabled);
    else void enabled.catch(report);
  };

  const cancelRemoteChooser = async (pick: Pick): Promise<void> => {
    const resolved = (await options.browser.send(pick.fileSessionId, "DOM.resolveNode", {
      backendNodeId: pick.backendNodeId,
    })) as { object?: { objectId?: unknown } } | undefined;
    const objectId = resolved?.object?.objectId;
    if (typeof objectId !== "string" || objectId === "") {
      throw new Error("DOM.resolveNode returned no file-input object");
    }
    try {
      await options.browser.send(pick.fileSessionId, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function(){this.dispatchEvent(new Event('cancel',{bubbles:true}));}",
        returnByValue: true,
      });
    } finally {
      await options.browser
        .send(pick.fileSessionId, "Runtime.releaseObject", { objectId })
        .catch(() => undefined);
    }
  };

  /**
   * Ends a pick whose files will not reach the page. The page is told as Chromium's own dialog
   * would, unless its input is gone too.
   */
  const abandon = (pick: Pick, { inputGone = false } = {}): void => {
    if (picks.get(pick.key) !== pick) return;
    picks.delete(pick.key);
    clearTimeout(pick.timer);
    if (!inputGone) void cancelRemoteChooser(pick).catch(report);
    if (pick.batch === undefined) return;
    pick.batch.receiving?.abort();
    void rm(pick.batch.dir, { force: true, recursive: true }).catch(report);
  };

  const armTimeout = (pick: Pick): void => {
    clearTimeout(pick.timer);
    pick.timer = setTimeout(() => abandon(pick), chooserTimeoutMs);
    pick.timer.unref();
  };

  const waitingIn = (tabId: string): Pick | undefined =>
    [...picks.values()].find((pick) => pick.tabId === tabId && pick.batch === undefined);

  const pickMessage = (pick: Pick): FilePickMsg => ({
    t: "filepick",
    tab: pick.tabId,
    key: pick.key,
    multiple: pick.multiple,
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
  });

  const openChooser = (
    sessionId: string,
    event: Omit<FlatSessionEventMap["Page.fileChooserOpened"], "frameId">,
  ): FilePickMsg => {
    if (closed) throw new UploadRequestError(404, "Upload not found");
    const tab = pageOf(targetsBySession.get(sessionId), targetsById);
    if (tab === undefined) {
      throw new Error(`file chooser opened on unknown CDP session ${sessionId}`);
    }
    if (!Number.isSafeInteger(event.backendNodeId) || (event.backendNodeId ?? 0) <= 0) {
      throw new Error("file chooser did not identify an input backendNodeId");
    }

    for (const pick of [...picks.values()]) if (pick.tabId === tab.targetId) abandon(pick);

    const pick: Pick = {
      key: uniqueKey(createKey, picks),
      tabId: tab.targetId,
      fileSessionId: sessionId,
      backendNodeId: event.backendNodeId!,
      multiple: event.mode === "selectMultiple",
    };
    picks.set(pick.key, pick);
    armTimeout(pick);
    try {
      const message = pickMessage(pick);
      options.publish(message);
      return message;
    } catch (error) {
      abandon(pick);
      throw error;
    }
  };

  const offChooser = options.browser.onSessionEvent(
    "Page.fileChooserOpened",
    (sessionId, event) => {
      if (closed) return;
      try {
        openChooser(sessionId, event);
      } catch (error) {
        report(error);
      }
    },
  );
  const offNavigation = options.browser.onSessionEvent(
    "Page.frameNavigated",
    (sessionId, event) => {
      if (closed || event.frame.parentId !== undefined) return;
      const target = targetsBySession.get(sessionId);
      if (target?.type !== "page") return;
      for (const pick of [...picks.values()])
        if (pick.tabId === target.targetId) abandon(pick, { inputGone: true });
      runEnable(target);
    },
  );

  options.browser.onDetached((target) => {
    if (targetsBySession.get(target.sessionId) !== target) return;
    targetsBySession.delete(target.sessionId);
    if (targetsById.get(target.targetId)?.sessionId === target.sessionId) {
      targetsById.delete(target.targetId);
    }
    for (const pick of [...picks.values()])
      if (pick.tabId === target.targetId || pick.fileSessionId === target.sessionId)
        abandon(pick, { inputGone: true });
  });
  options.browser.onAttached((target) => {
    if (closed) return;
    const replaced = targetsById.get(target.targetId);
    if (replaced !== undefined && replaced.sessionId !== target.sessionId) {
      targetsBySession.delete(replaced.sessionId);
    }
    targetsById.set(target.targetId, target);
    targetsBySession.set(target.sessionId, target);
    runEnable(target);
  });
  collectingInitialTargets = false;
  try {
    await Promise.all(initialEnables);
  } catch (error) {
    closed = true;
    offChooser();
    offNavigation();
    targetsById.clear();
    targetsBySession.clear();
    throw error;
  }

  const openAttachmentControl = async (target: TargetRef, menuItem: boolean): Promise<boolean> => {
    const result = (await options.browser.send(target.sessionId, "Runtime.evaluate", {
      expression: attachmentPointExpression(menuItem),
      returnByValue: true,
    })) as { result?: { value?: { x: number; y: number } | null } };
    const point = result.result?.value;
    if (!point) return false;
    await options.browser.send(target.sessionId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      buttons: 1,
      ...point,
      button: "left",
      clickCount: 1,
    });
    await options.browser.send(target.sessionId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      buttons: 0,
      ...point,
      button: "left",
      clickCount: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return true;
  };
  const fileInput = async (target: TargetRef): Promise<string | undefined> => {
    const result = (await options.browser.send(target.sessionId, "Runtime.evaluate", {
      expression: FILE_INPUT_EXPRESSION,
      returnByValue: false,
    })) as { result?: { objectId?: string } };
    return result.result?.objectId;
  };

  const manager: UploadManager = {
    sessionId,
    async prepare(tabId) {
      const target = targetsById.get(tabId);
      if (closed || target?.type !== "page") throw new UploadRequestError(404, "页面已关闭");
      const waiting = waitingIn(tabId);
      if (waiting) return pickMessage(waiting);
      let objectId = await fileInput(target);
      try {
        if (!objectId) {
          if (!(await openAttachmentControl(target, true)))
            await openAttachmentControl(target, false);
          let selectedMenuItem = false;
          for (let attempt = 0; attempt < 16; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            objectId = await fileInput(target);
            if (objectId || waitingIn(tabId)) break;
            if (!selectedMenuItem) selectedMenuItem = await openAttachmentControl(target, true);
          }
        }
        const opened = waitingIn(tabId);
        if (opened) return pickMessage(opened);
        if (!objectId)
          throw new UploadRequestError(409, "附件菜单尚未就绪，请在远端页面打开附件入口后重试");
        const { node } = (await options.browser.send(target.sessionId, "DOM.describeNode", {
          objectId,
        })) as {
          node?: { backendNodeId?: number; attributes?: string[] };
        };
        if (!node?.backendNodeId) throw new UploadRequestError(409, "附件输入框尚未就绪");
        // Names and values in turn.
        const multiple = (node.attributes ?? []).some(
          (name, index) => index % 2 === 0 && name === "multiple",
        );
        return openChooser(target.sessionId, {
          backendNodeId: node.backendNodeId,
          mode: multiple ? "selectMultiple" : "selectSingle",
        });
      } finally {
        if (objectId)
          await options.browser
            .send(target.sessionId, "Runtime.releaseObject", { objectId })
            .catch(() => undefined);
      }
    },
    cancel(key) {
      const pick = picks.get(key);
      if (pick) abandon(pick);
    },
    receiving: (tabId) =>
      [...picks.values()].find((pick) => pick.tabId === tabId && pick.batch)?.batch?.received,
    async upload(key, metadata, body) {
      validateMetadata(metadata, { maxFiles, maxFileBytes, maxTotalBytes });
      if (!(body instanceof Readable)) throw new UploadRequestError(400, "Upload body is required");
      const pick = picks.get(key);
      if (pick === undefined) throw new UploadRequestError(404, "Upload not found");
      // No await occurs between the lookup and this, so concurrent first requests cannot win.
      if (metadata.index === 0) {
        if (pick.batch !== undefined)
          throw new UploadRequestError(409, "Upload file already received");
        if (!pick.multiple && metadata.count !== 1)
          throw new UploadRequestError(400, "File input accepts only one file");
        pick.batch = {
          dir: join(uploadDir, key),
          count: metadata.count,
          totalSize: metadata.totalSize,
          receivedSize: 0,
          received: 0,
          nextIndex: 0,
          files: [],
        };
      }
      const { batch } = pick;
      if (batch === undefined) throw new UploadRequestError(404, "Upload not found");
      if (batch.receiving !== undefined || metadata.index !== batch.nextIndex)
        throw new UploadRequestError(409, "Upload files must be sent once and in order");
      if (metadata.count !== batch.count || metadata.totalSize !== batch.totalSize)
        throw new UploadRequestError(400, "Upload batch metadata changed");
      if (batch.receivedSize + metadata.size > batch.totalSize)
        throw new UploadRequestError(413, "Upload exceeds its declared total size");

      const receiving = (batch.receiving = new AbortController());
      clearTimeout(pick.timer);
      batch.nextIndex += 1;
      const fileDir = join(batch.dir, String(metadata.index));
      const filePath = join(fileDir, sanitizeUploadName(metadata.name));
      try {
        await mkdir(fileDir, { recursive: true });
        const limiter = byteLimiter(metadata.size, (bytes) => (batch.received += bytes));
        await pipeline(body, limiter.stream, createWriteStream(filePath, { flags: "wx" }), {
          signal: receiving.signal,
        });
        if (limiter.received() !== metadata.size)
          throw new UploadRequestError(400, "Upload body size did not match its declaration");
        receiving.signal.throwIfAborted();
        batch.files.push(filePath);
        batch.receivedSize += metadata.size;
        batch.receiving = undefined;

        if (batch.nextIndex < batch.count) {
          armTimeout(pick);
          return;
        }
        if (batch.receivedSize !== batch.totalSize)
          throw new UploadRequestError(400, "Upload total size did not match its declaration");
        await options.browser.send(pick.fileSessionId, "DOM.setFileInputFiles", {
          files: batch.files,
          backendNodeId: pick.backendNodeId,
        });
        // Canceled meanwhile, its files are gone.
        if (picks.get(key) !== pick) throw new UploadRequestError(404, "Upload canceled");
        // Chromium may read these paths lazily. The session owner removes uploadDir after exit.
        picks.delete(key);
      } catch (error) {
        const canceled = picks.get(key) !== pick;
        abandon(pick);
        // Again after an abandon that ran while the file was being written.
        await rm(batch.dir, { recursive: true, force: true }).catch(report);
        if (error instanceof UploadRequestError) throw error;
        if (canceled) throw new UploadRequestError(404, "Upload canceled");
        report(error);
        throw error;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      offChooser();
      offNavigation();
      for (const pick of [...picks.values()]) abandon(pick);
      targetsById.clear();
      targetsBySession.clear();
    },
  };
  return manager;
}

export function registerUploadRoutes(app: FastifyInstance, options: UploadRouteOptions): void {
  if (typeof options.preHandler !== "function") {
    throw new TypeError("upload route requires the SEC-2 session preHandler");
  }
  if (!app.hasContentTypeParser(UPLOAD_CONTENT_TYPE)) {
    app.addContentTypeParser(UPLOAD_CONTENT_TYPE, (_request, payload, done) => {
      done(null, payload);
    });
  }

  app.post<Route<"POST /s/:sid/uploads/prepare">>(
    "/s/:sid/uploads/prepare",
    { preHandler: options.preHandler, bodyLimit: 4096 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const manager = options.managerFor(request.params.sid);
      if (!manager) throw new UploadRequestError(404, "会话已关闭");
      if (typeof request.body?.tab !== "string") throw new UploadRequestError(400, "缺少标签页");
      return await manager.prepare(request.body.tab);
    },
  );
  app.delete<{ Params: UploadRouteParams }>(
    "/s/:sid/u/:key",
    { preHandler: options.preHandler },
    async (request, reply) => {
      options.managerFor(request.params.sid)?.cancel(request.params.key);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: UploadRouteParams; Body: Readable }>(
    "/s/:sid/u/:key",
    { preHandler: options.preHandler },
    async (request, reply) => {
      const manager = options.managerFor(request.params.sid);
      if (manager === undefined) throw new UploadRequestError(404, "Upload not found");
      const metadata = metadataFromHeaders(request.headers);
      await manager.upload(request.params.key, metadata, request.body);
      return reply.code(204).send();
    },
  );
}

function metadataFromHeaders(headers: IncomingHttpHeaders): UploadMetadata {
  const header = (name: keyof UploadHeaders) => headers[name];
  const encodedName = singleHeader(header("x-mirror-file-name"), "file name");
  if (encodedName.length === 0 || encodedName.length > MAX_UPLOAD_NAME_LENGTH) {
    throw new UploadRequestError(400, "Invalid upload file name");
  }
  let name: string;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    throw new UploadRequestError(400, "Invalid upload file name encoding");
  }
  if (name === "" || name.includes("\0")) {
    throw new UploadRequestError(400, "Invalid upload file name");
  }
  const encodedMime = optionalSingleHeader(header("x-mirror-file-type"));
  if (encodedMime.length > MAX_UPLOAD_TYPE_LENGTH * 3) {
    throw new UploadRequestError(400, "Invalid upload MIME type");
  }
  let mime: string;
  try {
    mime = decodeURIComponent(encodedMime);
  } catch {
    throw new UploadRequestError(400, "Invalid upload MIME type encoding");
  }
  if (mime.length > MAX_UPLOAD_TYPE_LENGTH || /[^\x20-\x7e]/.test(mime)) {
    throw new UploadRequestError(400, "Invalid upload MIME type");
  }
  return {
    index: integerHeader(header("x-mirror-file-index"), "file index"),
    count: integerHeader(header("x-mirror-file-count"), "file count"),
    size: integerHeader(header("x-mirror-file-size"), "file size"),
    totalSize: integerHeader(header("x-mirror-total-size"), "total size"),
    name,
    mime,
  };
}

function validateMetadata(
  metadata: UploadMetadata,
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number },
): void {
  if (metadata.count < 1 || metadata.count > limits.maxFiles) {
    throw new UploadRequestError(413, "Too many upload files");
  }
  if (metadata.index < 0 || metadata.index >= metadata.count) {
    throw new UploadRequestError(400, "Invalid upload file index");
  }
  if (metadata.size < 0 || metadata.size > limits.maxFileBytes) {
    throw new UploadRequestError(413, "Upload file is too large");
  }
  if (metadata.totalSize < metadata.size || metadata.totalSize > limits.maxTotalBytes) {
    throw new UploadRequestError(413, "Upload batch is too large");
  }
}

function byteLimiter(
  maxBytes: number,
  onBytes: (count: number) => void,
): { stream: Transform; received(): number } {
  let received = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      onBytes(chunk.length);
      if (received > maxBytes) {
        callback(new UploadRequestError(413, "Upload body exceeds its declared size"));
        return;
      }
      callback(null, chunk);
    },
  });
  return { stream, received: () => received };
}

function sanitizeUploadName(name: string): string {
  const cleaned = name.replace(/[\0-\x1f\x7f/\\]/g, "_");
  let truncated = "";
  let bytes = 0;
  for (const char of cleaned) {
    const charBytes = Buffer.byteLength(char);
    if (bytes + charBytes > MAX_FILE_COMPONENT_BYTES) break;
    truncated += char;
    bytes += charBytes;
  }
  if (truncated === "" || truncated === "." || truncated === "..") return "upload";
  return truncated;
}

function singleHeader(value: unknown, name: string): string {
  if (typeof value !== "string") throw new UploadRequestError(400, `Missing upload ${name}`);
  return value;
}

function optionalSingleHeader(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function integerHeader(value: unknown, name: string): number {
  const raw = singleHeader(value, name);
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new UploadRequestError(400, `Invalid upload ${name}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new UploadRequestError(400, `Invalid upload ${name}`);
  return parsed;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function nonEmpty(value: string, name: string): string {
  if (value.trim() === "") throw new TypeError(`${name} must not be empty`);
  return value;
}
