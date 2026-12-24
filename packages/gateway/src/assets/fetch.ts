/**
 * Asset fetch lanes.
 *
 * Lane A is the browser. It loads the asset for the frame whose document names it, as what a site
 * gives a page depends on who asks: another origin's request can be refused, or lack its cookies.
 * Such a load also has to be one the frame's own scripts could make (its policy's connect-src),
 * which a font or a picture of the page need not be: the tab's main frame is asked next, whose
 * policy is another. What neither gets is taken from the page itself, which has it already.
 * Lane B, the gateway's own HTTP client, is used for Range requests and, only with
 * MIRROR_ASSET_DIRECT_FALLBACK=all, when Lane A has nothing (see AssetDirectFallback).
 * Browser-plane access is injected through CdpSend; this module never imports the browser.
 *
 * Content-Type is copied only from response headers. No URL-based inference happens here.
 */
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ProxyAgent, request as undiciRequest, type Agent, type Dispatcher } from "undici";

import { withDeadline } from "../deadline";
import type { CdpSend, TargetRef } from "../types";
import { isInBrowser } from "./css-urls";
import { withoutFragment, type AssetFrames, type Frame } from "./frame-addresses";
import type { AssetRef } from "./token";
import { normalizeAssetHeaders } from "./headers";
import { createPublicOnlyAgent } from "../net/public-target";

const IO_CHUNK_BYTES = 64 * 1024;
/** The page may still be loading what the viewer asks for already. */
const PAGE_COPY_WAIT_MS = 10_000;
/** It may not even have begun, but then it does at once. */
const PAGE_COPY_START_MS = 1_000;
const PAGE_COPY_POLL_MS = 250;
/** A frame that does not say what it holds, as after a crash, is not waited for. */
const FRAME_LOOKUP_MS = 1_000;

type HeaderValue = string | readonly string[] | undefined;

export interface AssetFetchRequest {
  ref: AssetRef;
  /** Forwarded byte-for-byte to Lane B. Its presence selects Lane B immediately. */
  range?: string;
}

export interface AssetFetchResponse {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: Readable;
  lane: "cdp" | "direct";
}

export interface DirectResponse {
  statusCode: number;
  headers: Record<string, HeaderValue>;
  body: AsyncIterable<Uint8Array>;
}

export type DirectRequest = (
  url: string,
  options: { headers: Record<string, string>; dispatcher?: Dispatcher },
) => Promise<DirectResponse>;

/**
 * The CDP sessions an asset's document can be in: a tab's own, and the others, such as those of its
 * frames that show another site (an artifact in claude.ai).
 */
export interface AssetSessions {
  page: string;
  others: string[];
  /** The frames, when they are known without asking the page (frame-addresses.ts). */
  known?: AssetFrames | undefined;
}

/**
 * AssetFetcherDeps.sessionsFor over a workspace's targets, or over those of one tab. The page is the
 * tab that shows the document, itself or in a frame, else any.
 */
export function assetSessions(
  targets: readonly TargetRef[],
  { tabId, shows }: { tabId?: string; shows(sessionId: string): boolean },
): AssetSessions | undefined {
  const byId = new Map(targets.map((target) => [target.targetId, target]));
  const tabOf = (target: TargetRef | undefined): TargetRef | undefined =>
    target?.type === "iframe" ? tabOf(byId.get(target.parentTargetId ?? "")) : target;
  const candidates = targets.filter(
    (target) => tabId === undefined || tabOf(target)?.targetId === tabId,
  );
  const page =
    tabOf(candidates.find(({ sessionId }) => shows(sessionId))) ??
    candidates.find(({ type }) => type === "page");
  return (
    page && {
      page: page.sessionId,
      others: candidates.filter((target) => target !== page).map(({ sessionId }) => sessionId),
    }
  );
}

export interface AssetFetcherDeps {
  send: CdpSend;
  /** undefined: the asset's tab is gone. */
  sessionsFor(ref: AssetRef): AssetSessions | undefined;
  /** Optional integration override for a session-specific UA. */
  userAgentFor?: (ref: AssetRef, cdpSessionId: string) => string | Promise<string>;
  /** The profile's local Mihomo endpoint, shared by every direct/range request for this workspace. */
  proxyFor?: (ref: AssetRef) => string | undefined;
  /** Test seam around undici.request. */
  directRequest?: DirectRequest;
  /** Test seam for the proxy-less direct dispatcher (default: public addresses only). */
  directDispatcher?: () => Agent;
  /** Defaults to MIRROR_ASSET_DIRECT_FALLBACK (see assetDirectFallback). */
  directFallback?: AssetDirectFallback;
}

/**
 * When Lane B, the gateway's own HTTP client, may fetch what the page asked for. A site can tell
 * that client from the browser (its TLS handshake and headers differ), so by default it is used
 * only for Range requests (seeking in audio and video), which the browser lane cannot serve:
 *  - `range`: Range requests only; an asset the browser could not load fails (502);
 *  - `off`: never; Range requests fail too;
 *  - `all`: Range requests and every asset the browser could not load (the earlier behaviour).
 */
export type AssetDirectFallback = "all" | "range" | "off";

/** MIRROR_ASSET_DIRECT_FALLBACK; unset is `range`. Throws on anything else, so start-up fails. */
export function assetDirectFallback(value: string | undefined): AssetDirectFallback {
  const mode = value === undefined || value.trim() === "" ? "range" : value.trim();
  if (mode === "all" || mode === "range" || mode === "off") return mode;
  throw new Error(`MIRROR_ASSET_DIRECT_FALLBACK must be all, range or off, not ${value}`);
}

/** How assets were fetched, and why the direct lane was used or refused. Counts only. */
export interface AssetLaneCounts {
  cdp: number;
  blob: number;
  direct: { range: number; "cdp-failed": number };
  refused: { range: number; "cdp-failed": number };
}

export interface AssetFetcher {
  fetch(request: AssetFetchRequest): Promise<AssetFetchResponse>;
}

export interface ManagedAssetFetcher extends AssetFetcher {
  /** Drops a workspace's connections and TLS state, including those of requests in flight. */
  closeSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
  /** Counts since start, for the admin overview. */
  lanes(): AssetLaneCounts;
}

interface LoadResourceResult {
  resource?: {
    success?: unknown;
    netErrorName?: unknown;
    httpStatusCode?: unknown;
    stream?: unknown;
    headers?: unknown;
  };
}

interface IoReadResult {
  data?: unknown;
  base64Encoded?: unknown;
  eof?: unknown;
}

export function createAssetFetcher(deps: AssetFetcherDeps): ManagedAssetFetcher {
  const fallback =
    deps.directFallback ?? assetDirectFallback(process.env.MIRROR_ASSET_DIRECT_FALLBACK);
  const counts: AssetLaneCounts = {
    cdp: 0,
    blob: 0,
    direct: { range: 0, "cdp-failed": 0 },
    refused: { range: 0, "cdp-failed": 0 },
  };
  let lastRefusalReport = Number.NEGATIVE_INFINITY;
  // One connection pool per workspace, rotated immediately if the workspace's proxy URL changes.
  const pools = new Map<
    string,
    { proxy: string | undefined; dispatcher: Agent | ProxyAgent; closed: boolean }
  >();
  const closeSession = async (sessionId: string): Promise<void> => {
    const pool = pools.get(sessionId);
    pools.delete(sessionId);
    if (pool) {
      pool.closed = true;
      await pool.dispatcher.destroy();
    }
  };

  return {
    async fetch(request) {
      const currentProxy = deps.proxyFor?.(request.ref);
      let pool = pools.get(request.ref.sessionId);
      if (pool && pool.proxy !== currentProxy) {
        pools.delete(request.ref.sessionId);
        pool.closed = true;
        void pool.dispatcher.destroy().catch(() => undefined);
        pool = undefined;
      }
      if (!pool) {
        // Without a profile proxy (whose rules reject private ranges) the gateway connects itself;
        // the public-only agent pins each connection to the addresses it checked.
        pool = {
          proxy: currentProxy,
          dispatcher: currentProxy
            ? new ProxyAgent(currentProxy)
            : (deps.directDispatcher ?? createPublicOnlyAgent)(),
          closed: false,
        };
        pools.set(request.ref.sessionId, pool);
      }
      const activePool = pool;
      const sessions = deps.sessionsFor(request.ref);
      if (activePool.closed || sessions === undefined) {
        throw new Error(`Asset tab is not attached: ${request.ref.tabId}`);
      }
      // A request whose workspace was released while it looked up credentials must not go out.
      const directRequest: DirectRequest = (url, options) => {
        if (activePool.closed) throw new Error("Asset session was closed");
        return (deps.directRequest ?? defaultDirectRequest)(url, {
          ...options,
          dispatcher: activePool.dispatcher,
        });
      };

      if (isInBrowser(request.ref.url)) {
        counts.blob += 1;
        const { owner } = await framesFor(deps.send, sessions, request.ref.documentUrl);
        return fetchBrowserObject(deps, request.ref, owner).catch((error: unknown) =>
          fetchPageCopy(deps.send, request.ref.url, owner).catch(() => {
            throw error;
          }),
        );
      }

      if (request.range !== undefined) {
        if (fallback === "off") {
          counts.refused.range += 1;
          throw new Error(
            "Range requests are not fetched by the gateway (MIRROR_ASSET_DIRECT_FALLBACK=off)",
          );
        }
        counts.direct.range += 1;
        return fetchDirect(deps, directRequest, request, sessions.page);
      }

      let failure: unknown;
      try {
        const { ref } = request;
        const { owner, main } = await framesFor(deps.send, sessions, ref.documentUrl);
        const response = await fetchThroughCdp(deps, ref, owner)
          .catch((error: unknown) => {
            if (owner.frameId === main.frameId) throw error;
            return fetchThroughCdp(deps, ref, main);
          })
          .catch((error: unknown) =>
            fetchPageCopy(deps.send, ref.url, owner).catch(() => {
              throw error;
            }),
          );
        counts.cdp += 1;
        return response;
      } catch (error) {
        failure = error;
      }
      if (fallback !== "all") {
        // The gateway's own client would show the site a TLS handshake that is not the browser's.
        counts.refused["cdp-failed"] += 1;
        // Once a minute at most, and never the address: how often it happens is what matters.
        if (Date.now() - lastRefusalReport >= 60_000) {
          lastRefusalReport = Date.now();
          console.warn(
            `assets: the browser could not load an asset (${String(failure).slice(0, 120)}), which is not fetched by the gateway instead (MIRROR_ASSET_DIRECT_FALLBACK=${fallback}; ${counts.refused["cdp-failed"]} so far)`,
          );
        }
        throw new Error("The browser could not load the asset", { cause: failure });
      }
      counts.direct["cdp-failed"] += 1;
      return fetchDirect(deps, directRequest, request, sessions.page);
    },
    closeSession,
    lanes: () => ({
      cdp: counts.cdp,
      blob: counts.blob,
      direct: { ...counts.direct },
      refused: { ...counts.refused },
    }),
    async close() {
      await Promise.all([...pools.keys()].map(closeSession));
    },
  };
}

/** Object URLs are capabilities in the originating browser, not network addresses.
 * Hold the Blob there and pull bounded slices; never copy an entire image into a
 * protocol message or attempt an HTTP fallback from another process.
 */
async function fetchBrowserObject(
  deps: AssetFetcherDeps,
  ref: AssetRef,
  { sessionId, frameId }: Frame,
): Promise<AssetFetchResponse> {
  const world = (await deps.send(sessionId, "Page.createIsolatedWorld", {
    frameId,
    worldName: "mirror-assets",
  })) as { executionContextId: number };
  const result = (await deps.send(sessionId, "Runtime.evaluate", {
    contextId: world.executionContextId,
    expression: `fetch(${JSON.stringify(ref.url)}).then(r => { if (!r.ok) throw new Error('Object unavailable'); return r.blob(); })`,
    awaitPromise: true,
    returnByValue: false,
  })) as { result?: { objectId?: string }; exceptionDetails?: unknown };
  const objectId = result.result?.objectId;
  if (!objectId) throw new Error("Browser object is unavailable or revoked");
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await deps.send(sessionId, "Runtime.releaseObject", { objectId }).catch(() => undefined);
  };
  try {
    if (result.exceptionDetails) throw new Error("Browser object is unavailable or revoked");
    const metadata = (await deps.send(sessionId, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function(){return {size:this.size,type:this.type}}",
      returnByValue: true,
    })) as { result?: { value?: { size: number; type: string } } };
    const info = metadata.result?.value;
    if (!info || !Number.isSafeInteger(info.size) || info.size < 0)
      throw new Error("Invalid browser object metadata");
    const body = Readable.from(
      (async function* () {
        try {
          for (let offset = 0; offset < info.size; offset += IO_CHUNK_BYTES) {
            const part = (await deps.send(sessionId, "Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: `async function(offset, size) {
              const bytes = new Uint8Array(await this.slice(offset, offset + size).arrayBuffer());
              let binary = ''; for (let i=0;i<bytes.length;i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
              return btoa(binary);
            }`,
              arguments: [{ value: offset }, { value: IO_CHUNK_BYTES }],
              awaitPromise: true,
              returnByValue: true,
            })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
            if (part.exceptionDetails || typeof part.result?.value !== "string")
              throw new Error("Browser object read failed");
            yield Buffer.from(part.result.value, "base64");
          }
        } finally {
          await release();
        }
      })(),
    );
    body.once("close", () => void release());
    return {
      statusCode: 200,
      headers: {
        "content-type": info.type || "application/octet-stream",
        "content-length": String(info.size),
      },
      body,
      lane: "cdp",
    };
  } catch (error) {
    await release();
    throw error;
  }
}

async function fetchThroughCdp(
  deps: AssetFetcherDeps,
  ref: AssetRef,
  { sessionId: cdpSessionId, frameId }: Frame,
): Promise<AssetFetchResponse> {
  const loaded = (await deps.send(cdpSessionId, "Network.loadNetworkResource", {
    frameId,
    url: ref.url,
    options: { includeCredentials: true, disableCache: false },
  })) as LoadResourceResult;
  const resource = loaded.resource;
  if (resource?.success !== true) {
    const detail = typeof resource?.netErrorName === "string" ? `: ${resource.netErrorName}` : "";
    throw new Error(`CDP asset load failed${detail}`);
  }

  const statusCode = positiveStatus(resource.httpStatusCode, 200);
  const headers = normalizeAssetHeaders(resource.headers);
  // Network.loadNetworkResource exposes the decoded representation on its IO stream but keeps
  // the upstream transfer headers. Forwarding (for example) `content-encoding: br` with decoded
  // favicon bytes makes the viewer decode them a second time; the original compressed length is
  // wrong for the same reason. Let the gateway frame the decoded body it actually sends.
  delete headers["content-encoding"];
  delete headers["content-length"];
  if (typeof resource.stream !== "string") {
    return { statusCode, headers, body: Readable.from([]), lane: "cdp" };
  }

  const handle = resource.stream;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await deps.send(cdpSessionId, "IO.close", { handle }).catch(() => undefined);
  };
  let first: { chunk: Buffer; eof: boolean };
  try {
    // Establish the IO stream before returning so experimental-CDP failures still fall back.
    first = await readCdpChunk(deps.send, cdpSessionId, handle);
  } catch (error) {
    await close();
    throw error;
  }

  const body = Readable.from(
    (async function* () {
      try {
        if (first.chunk.length > 0) yield first.chunk;
        let eof = first.eof;
        while (!eof) {
          const next = await readCdpChunk(deps.send, cdpSessionId, handle);
          if (next.chunk.length > 0) yield next.chunk;
          eof = next.eof;
        }
      } finally {
        await close();
      }
    })(),
  );
  // A body destroyed before it is read never starts the generator, whose `finally` closes it.
  body.once("close", () => void close());
  return { statusCode, headers, body, lane: "cdp" };
}

async function fetchDirect(
  deps: AssetFetcherDeps,
  directRequest: DirectRequest,
  request: AssetFetchRequest,
  cdpSessionId: string,
): Promise<AssetFetchResponse> {
  const [cookiesResult, userAgent] = await Promise.all([
    deps.send(cdpSessionId, "Network.getCookies", { urls: [request.ref.url] }),
    deps.userAgentFor
      ? deps.userAgentFor(request.ref, cdpSessionId)
      : browserUserAgent(deps.send, cdpSessionId),
  ]);
  const target = new URL(request.ref.url);
  const hardened = process.env.MIRROR_AGENT_HARDENING !== "0";
  const headers: Record<string, string> = {};
  if (hardened) {
    Object.assign(headers, clientHintHeaders(userAgent, target.protocol === "https:"));
    headers.accept = "*/*";
    headers["accept-language"] = "en-US,en;q=0.9";
    headers["accept-encoding"] =
      request.range !== undefined ? "identity;q=1, *;q=0" : "gzip, deflate, br";
  }
  headers["user-agent"] = userAgent;
  const cookie = cookieHeader(cookiesResult);
  if (cookie !== "") headers.cookie = cookie;
  if (request.range !== undefined) headers.range = request.range;
  let fetchSite = "none";
  if (request.ref.documentUrl) {
    const source = new URL(request.ref.documentUrl);
    // Match the browser's default strict-origin-when-cross-origin policy.
    if (
      /^https?:$/.test(source.protocol) &&
      !(source.protocol === "https:" && target.protocol === "http:")
    ) {
      source.username = "";
      source.password = "";
      source.hash = "";
      headers.referer = source.origin === target.origin ? source.href : `${source.origin}/`;
    }
    if (/^https?:$/.test(source.protocol)) {
      fetchSite =
        source.origin === target.origin
          ? "same-origin"
          : sameSiteHost(source, target)
            ? "same-site"
            : "cross-site";
    }
  }
  if (hardened && target.protocol === "https:") {
    headers["sec-fetch-site"] = fetchSite;
    headers["sec-fetch-mode"] = "no-cors";
    headers["sec-fetch-dest"] = rangeFetchDest(target.pathname, request.range !== undefined);
  }

  const response = await directRequest(request.ref.url, { headers });
  return {
    statusCode: positiveStatus(response.statusCode, 502),
    headers: normalizeAssetHeaders(response.headers),
    // undici's body is already a Readable; destroying it (the viewer left, a limit) aborts the
    // request at once, where a wrapper would wait for the next chunk first.
    body: response.body instanceof Readable ? response.body : Readable.from(response.body),
    lane: "direct",
  };
}

function clientHintHeaders(userAgent: string, secure: boolean): Record<string, string> {
  if (!secure) return {};
  const majorStr = /\bChrome\/(\d+)/.exec(userAgent)?.[1];
  if (!majorStr) return {};
  const major = Number.parseInt(majorStr, 10);
  const platform = /\bWindows\b/i.test(userAgent)
    ? "Windows"
    : /\bAndroid\b/i.test(userAgent)
      ? "Android"
      : /\b(?:Macintosh|Mac OS X)\b/i.test(userAgent)
        ? "macOS"
        : /\bCrOS\b/i.test(userAgent)
          ? "Chrome OS"
          : "Linux";
  // Chromium's deterministic GREASE brand and permutation (user_agent_utils.cc).
  const greaseChars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"] as const;
  const greaseVersions = ["8", "99", "24"] as const;
  const greaseBrand = `Not${greaseChars[major % 11]}A${greaseChars[(major + 1) % 11]}Brand`;
  const greaseVer = greaseVersions[major % 3]!;
  const brands = [
    `"${greaseBrand}";v="${greaseVer}"`,
    `"Chromium";v="${majorStr}"`,
    `"Google Chrome";v="${majorStr}"`,
  ] as const;
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ] as const;
  const order = orders[major % 6]!;
  return {
    "sec-ch-ua": order.map((index) => brands[index]!).join(", "),
    "sec-ch-ua-mobile": /\bMobile\b/.test(userAgent) ? "?1" : "?0",
    "sec-ch-ua-platform": JSON.stringify(platform),
  };
}

function rangeFetchDest(pathname: string, isRange: boolean): string {
  if (!isRange) return "empty";
  if (/\.(?:mp3|wav|ogg|m4a|aac|opus|flac)$/i.test(pathname)) return "audio";
  return "video";
}

function sameSiteHost(source: URL, target: URL): boolean {
  if (source.protocol !== target.protocol) return false;
  const a = source.hostname.toLowerCase();
  const b = target.hostname.toLowerCase();
  if (a === b) return true;
  const base = (host: string) => host.split(".").slice(-2).join(".");
  return a.includes(".") && b.includes(".") && base(a) === base(b);
}

const defaultDirectRequest: DirectRequest = async (url, options) => {
  const response = await undiciRequest(url, { method: "GET", ...options });
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body,
  };
};

interface FrameTree {
  frame: { id: string; url?: string };
  childFrames?: FrameTree[];
}

function* framesOf<T extends FrameTree>(tree: T): Generator<T> {
  yield tree;
  for (const child of (tree.childFrames ?? []) as T[]) yield* framesOf(child);
}

/**
 * The frame that shows the asset's document, and the tab's main frame. A page that has changed its
 * address since still has the same origin, which is what sites go by; the main frame stands for a
 * frame that is gone.
 */
async function framesFor(
  send: CdpSend,
  sessions: AssetSessions,
  documentUrl: string | undefined,
): Promise<AssetFrames> {
  if (sessions.known) return sessions.known;
  const framesIn = async (sessionId: string) => {
    const { frameTree } = (await send(sessionId, "Page.getFrameTree")) as { frameTree?: FrameTree };
    if (!frameTree?.frame.id) throw new Error("CDP did not return a valid main frame id");
    return [...framesOf(frameTree)].map(({ frame: { id, url } }) => ({
      sessionId,
      frameId: id,
      url: url === undefined ? undefined : withoutFragment(url),
    }));
  };
  const address = documentUrl === undefined ? undefined : withoutFragment(documentUrl);
  const origin = address === undefined ? "null" : (URL.parse(address)?.origin ?? "null");
  const frames = await framesIn(sessions.page);
  const main = frames[0]!;
  const shown = (among: typeof frames) =>
    among.find(({ url }) => url !== undefined && url === address);
  const here = address === undefined ? main : shown(frames);
  if (here) return { owner: here, main };
  const elsewhere = sessions.others.map(async (session) => {
    const theirs = await framesIn(session);
    frames.push(...theirs);
    return shown(theirs) ?? Promise.reject(new Error("Not here"));
  });
  const owner = await withDeadline(
    Promise.any(elsewhere),
    FRAME_LOOKUP_MS,
    "The frames did not answer",
  ).catch(
    () =>
      frames.find(({ url }) => origin !== "null" && URL.parse(url ?? "")?.origin === origin) ??
      main,
  );
  return { owner, main };
}

interface ResourceTree extends FrameTree {
  resources: { url: string; mimeType: string; contentSize?: number; failed?: boolean }[];
}

/**
 * What the page itself loaded and shows. An answer meant for the page alone, or given only once, is
 * not given to a second request; this one asks the site for nothing.
 */
async function fetchPageCopy(
  send: CdpSend,
  url: string,
  { sessionId, frameId }: Frame,
): Promise<AssetFetchResponse> {
  for (let waited = 0; ; waited += PAGE_COPY_POLL_MS) {
    const { frameTree } = (await send(sessionId, "Page.getResourceTree")) as {
      frameTree: ResourceTree;
    };
    const resource = [...framesOf(frameTree)]
      .find(({ frame }) => frame.id === frameId)
      ?.resources.find((item) => item.url === url);
    if (resource?.failed) throw new Error("The page could not load it either");
    // Its size is told once it is complete.
    if (resource?.contentSize) {
      const { content, base64Encoded } = (await send(sessionId, "Page.getResourceContent", {
        frameId,
        url,
      })) as { content: string; base64Encoded: boolean };
      return {
        statusCode: 200,
        headers: {
          "content-type": base64Encoded ? resource.mimeType : `${resource.mimeType}; charset=utf-8`,
        },
        body: Readable.from([Buffer.from(content, base64Encoded ? "base64" : "utf8")]),
        lane: "cdp",
      };
    }
    if (waited >= (resource ? PAGE_COPY_WAIT_MS : PAGE_COPY_START_MS))
      throw new Error("The page does not have it");
    await sleep(PAGE_COPY_POLL_MS);
  }
}

async function browserUserAgent(send: CdpSend, cdpSessionId: string): Promise<string> {
  const result = (await send(cdpSessionId, "Browser.getVersion")) as { userAgent?: unknown };
  if (typeof result.userAgent !== "string" || result.userAgent === "") {
    throw new Error("CDP did not return the browser User-Agent");
  }
  return result.userAgent;
}

function cookieHeader(value: unknown): string {
  const cookies = record(value).cookies;
  if (!Array.isArray(cookies)) return "";
  return cookies
    .flatMap((cookie) => {
      const item = record(cookie);
      return typeof item.name === "string" && typeof item.value === "string"
        ? [`${item.name}=${item.value}`]
        : [];
    })
    .join("; ");
}

async function readCdpChunk(
  send: CdpSend,
  cdpSessionId: string,
  handle: string,
): Promise<{ chunk: Buffer; eof: boolean }> {
  const result = (await send(cdpSessionId, "IO.read", {
    handle,
    size: IO_CHUNK_BYTES,
  })) as IoReadResult;
  if (typeof result.data !== "string") throw new Error("CDP IO.read returned invalid data");
  return {
    chunk: Buffer.from(result.data, result.base64Encoded === true ? "base64" : "utf8"),
    eof: result.eof === true,
  };
}

function positiveStatus(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : fallback;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
