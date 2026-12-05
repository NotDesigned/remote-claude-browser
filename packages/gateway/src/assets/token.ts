/**
 * Signed asset-proxy tokens.
 *
 * token = AES-256-GCM of {url, sessionId, tabId} under a server key — opaque, unforgeable,
 * session-bound, carries the browser context to fetch in, and needs no lookup table. URL-safe
 * base64 on the wire. The same asset always gets the same token, as the viewer's browser can only
 * reuse what it has cached under the same address: the nonce comes from the content, so that only
 * identical plaintexts ever share one.
 */
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";

export interface AssetRef {
  url: string;
  sessionId: string;
  tabId: string;
  /** Original document URL, including an embedded document's own origin. */
  documentUrl?: string;
}

const VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;
const AAD = Buffer.from("mirror-asset-token:v1", "utf8");

/** Fetches in whichever tab the session has: most assets do not depend on the page. */
export const ANY_SESSION_TAB = "*";

export function sealAssetToken(ref: AssetRef, key: Buffer): string {
  assertKey(key);
  assertAssetRef(ref);

  const plaintext = Buffer.from(JSON.stringify(ref), "utf8");
  const nonce = createHmac("sha256", key).update(plaintext).digest().subarray(0, NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([Buffer.from([VERSION]), nonce, tag, ciphertext]).toString("base64url");
}

/**
 * The gateway path that serves an asset: `/s/<sid>/a/<token>`. The session in the path comes from
 * the sealed reference itself, so the two can never disagree. The token's bytes, and so the
 * viewer's cache key, depend on the reference's key order: callers keep theirs fixed.
 */
export function assetPath(ref: AssetRef, key: Buffer): string {
  return `/s/${encodeURIComponent(ref.sessionId)}/a/${sealAssetToken(ref, key)}`;
}

export function openAssetToken(token: string, key: Buffer): AssetRef {
  assertKey(key);

  try {
    if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("bad encoding");
    const packed = Buffer.from(token, "base64url");
    if (packed.length <= HEADER_BYTES || packed.toString("base64url") !== token) {
      throw new Error("bad length");
    }
    if (packed[0] !== VERSION) throw new Error("bad version");

    const nonce = packed.subarray(1, 1 + NONCE_BYTES);
    const tag = packed.subarray(1 + NONCE_BYTES, HEADER_BYTES);
    const ciphertext = packed.subarray(HEADER_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const ref: unknown = JSON.parse(plaintext.toString("utf8"));
    assertAssetRef(ref);
    return ref;
  } catch {
    throw new Error("Invalid asset token");
  }
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new TypeError("Asset token key must be a 32-byte Buffer");
  }
}

function assertAssetRef(value: unknown): asserts value is AssetRef {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as Partial<AssetRef>).url !== "string" ||
    typeof (value as Partial<AssetRef>).sessionId !== "string" ||
    typeof (value as Partial<AssetRef>).tabId !== "string"
  ) {
    throw new TypeError("Invalid asset reference");
  }

  try {
    new URL((value as AssetRef).url);
  } catch {
    throw new TypeError("Asset URL must be absolute");
  }
}
