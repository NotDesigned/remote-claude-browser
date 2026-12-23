import type { Api, ApiParams, ApiRoute } from "@mirror/protocol";
import { takeBootRequest } from "./boot-requests";

/** Same-origin workbench APIs share authentication and error handling. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The page to sign in again on. */
export const GATE_PATH = "/gate";

/** The gate, asked to come back to this page (a path on this site) after signing in again. */
export function gateUrl(location: { pathname: string; search: string }): string {
  return `${GATE_PATH}?return=${encodeURIComponent(location.pathname + location.search)}`;
}

let redirecting = false;
const goToGate = () => {
  if (redirecting || typeof window === "undefined") return;
  redirecting = true;
  window.location.assign(gateUrl(window.location));
};
let authExpired: () => void = goToGate;

/**
 * What a 401 from any workbench API does: the sign-in is gone, so go back to the gate. Tests swap
 * it out; passing nothing restores the default.
 */
export function setAuthExpiredHandler(handler?: () => void): void {
  authExpired = handler ?? goToGate;
  redirecting = false;
}

export interface ApiOptions {
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  /** A 401 here is an answer, not an expired sign-in (signing out of an expired session). */
  allowUnauthorized?: boolean;
}

function isJson(response: Response): boolean {
  const type = response.headers.get("content-type") ?? "";
  return /^application\/(?:[\w.+-]+\+)?json\b/i.test(type.trim());
}

/** The response's JSON value, or null when it is empty or not JSON (a proxy's HTML error page). */
export async function readJsonBody(response: Response): Promise<unknown> {
  if (response.status === 204 || !isJson(response)) return null;
  const text = await response.text().catch(() => "");
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function errorMessage(status: number, body: unknown): string {
  if (body !== null && typeof body === "object") {
    const { message, error } = body as { message?: unknown; error?: unknown };
    if (typeof message === "string" && message) return message;
    if (typeof error === "string" && error) return error;
  }
  return `请求失败（${status}）`;
}

/** What a call of a route gives: a value for each `:name` of its path, its query and its body. */
type Input<R extends ApiRoute> = ApiOptions &
  Omit<Api[R], "reply"> &
  ({} extends ApiParams<R> ? unknown : { params: ApiParams<R> });
/** It may be left out where the route needs nothing. */
type Args<R extends ApiRoute> = {} extends Input<R> ? [input?: Input<R>] : [input: Input<R>];
interface AnyInput extends ApiOptions {
  params?: Record<string, string>;
  query?: Record<string, string | undefined>;
  body?: unknown;
}

/**
 * One fetch of a workbench API: same-origin credentials, no cache, and a 401 handed to the
 * expired-sign-in handler. Returns the response whatever its status.
 */
export async function apiFetch<R extends ApiRoute>(
  route: R,
  ...[input]: Args<R>
): Promise<Response> {
  const { params = {}, query = {}, body, ...options }: AnyInput = input ?? {};
  const [method, pattern] = route.split(" ") as [string, string];
  let path = pattern.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(params[name]!));
  const search = new URLSearchParams();
  // As in a JSON body, a field that is undefined is not sent.
  for (const [name, value] of Object.entries(query))
    if (value !== undefined) search.set(name, value);
  if (String(search)) path += `?${search}`;
  const json = body === undefined ? undefined : JSON.stringify(body);
  const send = () =>
    (options.fetcher ?? fetch)(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      ...(json === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: json }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  // The page may have started this very request already; one that failed is sent again.
  const early = options.fetcher ? undefined : takeBootRequest(method, path, json);
  const response = early ? await untilAborted(early.catch(send), options.signal) : await send();
  if (response.status === 401 && !options.allowUnauthorized) authExpired();
  return response;
}

/** An early request cannot be aborted itself; an aborted caller stops waiting for it. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function apiRequest<R extends ApiRoute>(
  route: R,
  ...args: Args<R>
): Promise<Api[R]["reply"]> {
  const response = await apiFetch(route, ...args);
  const value = await readJsonBody(response);
  if (!response.ok)
    throw new ApiError(response.status, errorMessage(response.status, value), value);
  return (value ?? undefined) as Api[R]["reply"];
}
