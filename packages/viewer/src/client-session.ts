import {
  isClientSlot,
  type ClientSession,
  type ClientSessionLabel,
  type ClientSessionRequest,
  type ClientSlot,
  type PxQuality,
} from "@mirror/protocol";
import { apiFetch, readJsonBody } from "./api";

export const CLIENT_KEY_STORAGE_KEY = "mirror.client-session.key";

export class ClientSessionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly ownedSessions: readonly ClientSessionLabel[] = [],
  ) {
    super(message);
    this.name = "ClientSessionError";
  }
}

export function clientPageMode(url: URL): "fixture" | "closed" | "session" {
  if (url.searchParams.get("closed") === "1") return "closed";
  return url.searchParams.has("fixture") ? "fixture" : "session";
}

/**
 * Whether this tab is coming back to a session it already had: a reload, or a link to one. A fresh
 * tab, or a new-session link, chooses its browser configuration first.
 */
export function resumesClientSession(url: URL, storage: Pick<Storage, "getItem">): boolean {
  if (url.searchParams.get("new") === "1") return false;
  if (url.searchParams.get("sid")) return true;
  try {
    const stored = storage.getItem(CLIENT_KEY_STORAGE_KEY);
    return stored !== null && isUuid(stored);
  } catch {
    return false;
  }
}

/** A reload reuses this tab's key; an explicit new-session link rotates it exactly once. */
export function prepareClientSession(
  url: URL,
  storage: Pick<Storage, "getItem" | "setItem">,
  replaceUrl: (url: string) => void,
  randomUUID: () => string = () => crypto.randomUUID(),
): ClientSessionRequest {
  const newSession = url.searchParams.get("new") === "1";
  let clientKey: string;
  try {
    const stored = storage.getItem(CLIENT_KEY_STORAGE_KEY);
    clientKey = !newSession && stored !== null && isUuid(stored) ? stored : randomUUID();
    storage.setItem(CLIENT_KEY_STORAGE_KEY, clientKey);
  } catch {
    throw new ClientSessionError(
      0,
      "CLIENT_STORAGE",
      "浏览器无法保存此标签页的会话标识，请允许本网站使用会话存储后重试。",
    );
  }
  if (newSession) {
    url.searchParams.delete("new");
    url.searchParams.delete("sid");
    replaceUrl(`${url.pathname}${url.search}${url.hash}`);
  }
  const sid = url.searchParams.get("sid");
  return { clientKey, ...(sid === null || sid === "" ? {} : { sid }) };
}

interface ClientRequestOptions {
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

export async function requestClientSession(
  request: ClientSessionRequest,
  options: ClientRequestOptions = {},
): Promise<ClientSession> {
  let response: Response;
  try {
    response = await answered(
      apiFetch("POST /api/client/session", { body: request, ...options }),
      options.signal,
    );
  } catch (error) {
    // The link may be to another device's session. Ask only for our own key after that rejection.
    if (
      request.sid !== undefined &&
      error instanceof ClientSessionError &&
      error.status === 403 &&
      error.code === "CLIENT_FORBIDDEN"
    ) {
      return requestClientSession(
        { clientKey: request.clientKey, ...(request.account ? { account: request.account } : {}) },
        options,
      );
    }
    throw error;
  }
  const session = (await response.json().catch(() => null)) as Partial<ClientSession> | null;
  if (!isClientSlot(session?.sid) || !session.label || session.sharedAccount !== true)
    throw new ClientSessionError(502, "CLIENT_RESPONSE", "会话服务响应异常，请稍后重试。");
  return session as ClientSession;
}

export async function endClientSession(
  sid: ClientSlot,
  options: ClientRequestOptions = {},
): Promise<void> {
  await answered(
    apiFetch("DELETE /api/client/session/:sid", { params: { sid }, ...options }),
    options.signal,
  );
}

/** A successful answer; anything else throws what the person can do about it. */
async function answered(request: Promise<Response>, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await request;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ClientSessionError(0, "CLIENT_NETWORK", "暂时无法连接会话服务，请检查网络后重试。");
  }
  if (response.ok) return response;
  const body = await readJsonBody(response);
  const code = isRecord(body) && typeof body.code === "string" ? body.code : "CLIENT_REQUEST";
  const ownedSessions =
    isRecord(body) && Array.isArray(body.ownedSessions)
      ? body.ownedSessions.flatMap((item): ClientSessionLabel[] => {
          if (!isRecord(item) || !isClientSlot(item.sid) || typeof item.label !== "string")
            return [];
          return [{ sid: item.sid, label: item.label }];
        })
      : [];
  const message =
    response.status === 401
      ? "登录已失效，请重新登录后重试。"
      : response.status === 403
        ? "当前设备无权使用这个会话，请重新登录或返回自己的会话。"
        : response.status === 409 && code === "EXIT_REQUIRED"
          ? "此浏览器配置没有可用的网络出口，请返回选择配置并设置出口。"
          : isRecord(body) && code === "USER_SESSION_LIMIT"
            ? String(body.error) // It names the limit.
            : response.status === 503 &&
                (code === "CLIENT_RESOURCES" || code === "PROFILE_RESOURCES")
              ? "服务器内存不足，请等待离线会话自动回收后重试。"
              : isRecord(body) &&
                  typeof body.error === "string" &&
                  (code.startsWith("EXIT_") || code === "BROWSER_ENGINE_MISSING")
                ? body.error // The runtime's own words for what it found.
                : response.status === 503
                  ? "会话服务暂时不可用，请稍后重试。"
                  : "无法完成会话请求，请稍后重试。";
  throw new ClientSessionError(response.status, code, message, ownedSessions);
}

export function clientGatewayUrl(pageUrl: string, sid?: ClientSlot): string {
  const url = new URL("/ws", pageUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (sid !== undefined) url.searchParams.set("sid", sid);
  return url.href;
}

export function clientReturnUrl(sid: ClientSlot): string {
  return `/?${new URLSearchParams({ sid })}`;
}

function isUuid(value: string): boolean {
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export type ViewMode = "dom" | "px";
export const VIEW_MODE_STORAGE_KEY = "mirror.view-mode.v2";

/** The page view is the everyday view; the pixel view is remembered when chosen. */
export function preferredViewMode(storage: Pick<Storage, "getItem">): ViewMode {
  try {
    const value = storage.getItem(VIEW_MODE_STORAGE_KEY);
    return value === "px" ? "px" : "dom";
  } catch {
    return "dom";
  }
}

export function rememberViewMode(storage: Pick<Storage, "setItem">, mode: ViewMode): void {
  try {
    storage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    /* A blocked store only loses the preference. */
  }
}

export const PX_QUALITY_STORAGE_KEY = "mirror.px-quality";

/** What this device chose for the pixel view. */
export function preferredPxQuality(storage: Pick<Storage, "getItem">): PxQuality {
  try {
    return storage.getItem(PX_QUALITY_STORAGE_KEY) === "sharp" ? "sharp" : "balanced";
  } catch {
    return "balanced";
  }
}
