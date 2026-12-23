/**
 * The authenticator behind the passkeys the gateway keeps, for a person whose own device cannot
 * answer: ES256, discoverable, no attestation, and an all-zero AAGUID, as it is no product and
 * does not pass for one. The press in the workbench is the person's presence, and the sign-in to
 * it their verification (docs/security.md).
 *
 * The request is Chrome's own JSON (requestDetailsJson): Chrome has already checked that the origin
 * may use the RP ID, and filled in what a site may leave out.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

const ES256 = -7;
/** What WebAuthn recommends where the site states no timeout. */
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_NAME = 100;

/** User present and verified; may be, and is, backed up: the key is on a server, not in a chip. */
const FLAGS = 0x01 | 0x04 | 0x08 | 0x10;
const HAS_KEY = 0x40;

interface SiteRequest {
  origin: string;
  /** Asked by a frame that is not of its page's origin. */
  crossOrigin: boolean;
  /** That page's origin. Chrome does not say it. */
  topOrigin?: string;
  challenge: string;
  /** The RP ID. */
  site: string;
  /** The credentials it names: to create, those the person must not have yet; to get, the only ones it takes. */
  credentials: string[];
  timeoutMs: number;
}

export interface CreateRequest extends SiteRequest {
  kind: "create";
  user: { id: string; name: string };
  /** Whether a passkey of this authenticator is one the site takes. */
  savable: boolean;
  credProps: boolean;
}

export type PasskeyRequest = CreateRequest | (SiteRequest & { kind: "get" });

export interface Passkey {
  /** 32 random bytes, as are all ids here in base64url. */
  id: string;
  site: string;
  /** The account as the site calls it, for the person. */
  name: string;
  /** The account as the site knows it (user.id). */
  user: string;
  privateKey: KeyObject;
}

interface OptionsJson {
  challenge: string;
  timeout?: number;
  extensions: {
    credProps?: boolean;
    remoteDesktopClientOverride: { origin: string; sameOriginWithAncestors: boolean };
  };
  rp: { id: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { alg: number }[];
  authenticatorSelection?: { authenticatorAttachment?: "platform" | "cross-platform" };
  excludeCredentials?: { id: string }[];
  rpId: string;
  allowCredentials?: { id: string }[];
}

/** A site's text in the workbench's own: short, and nothing in it turns the words around it. */
const plain = (text: string) =>
  [...text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()].slice(0, MAX_NAME).join("");

/** Throws for what Chrome never sends. */
export function readRequest(kind: "create" | "get", options: string): PasskeyRequest {
  const json = JSON.parse(options) as OptionsJson;
  const { origin, sameOriginWithAncestors } = json.extensions.remoteDesktopClientOverride;
  const request = {
    origin,
    crossOrigin: !sameOriginWithAncestors,
    challenge: json.challenge,
    timeoutMs: json.timeout ?? DEFAULT_TIMEOUT_MS,
  };
  const ids = (list: { id: string }[] = []) => list.map(({ id }) => id);
  if (kind === "get")
    return { ...request, kind, site: json.rpId, credentials: ids(json.allowCredentials) };
  return {
    ...request,
    kind,
    site: json.rp.id,
    credentials: ids(json.excludeCredentials),
    user: {
      id: json.user.id,
      name: plain(json.user.name) || plain(json.user.displayName) || json.rp.id,
    },
    // It takes the algorithm, and not only what a person carries about, such as a security key.
    savable:
      json.pubKeyCredParams.some(({ alg }) => alg === ES256) &&
      json.authenticatorSelection?.authenticatorAttachment !== "cross-platform",
    credProps: json.extensions.credProps === true,
  };
}

/** A new passkey, and the credential's toJSON() for the site. */
export function createPasskey(request: CreateRequest): { passkey: Passkey; response: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const id = randomBytes(32);
  const cose = cbor(
    new Map<number, CborValue>([
      [1, 2],
      [3, ES256],
      [-1, 1],
      [-2, Buffer.from(x, "base64url")],
      [-3, Buffer.from(y, "base64url")],
    ]),
  );
  const aaguid = Buffer.alloc(16);
  const authenticatorData = Buffer.concat([
    authenticatorHead(request.site, FLAGS | HAS_KEY),
    aaguid,
    Buffer.from([0, id.length]),
    id,
    cose,
  ]);
  const attestationObject = cbor(
    new Map<string, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authenticatorData],
    ]),
  );
  const passkey: Passkey = {
    id: id.toString("base64url"),
    site: request.site,
    name: request.user.name,
    user: request.user.id,
    privateKey,
  };
  const response = credential(passkey.id, request.credProps ? { credProps: { rk: true } } : {}, {
    clientDataJSON: clientData("webauthn.create", request),
    attestationObject,
    authenticatorData,
    publicKey: publicKey.export({ type: "spki", format: "der" }),
    publicKeyAlgorithm: ES256,
    transports: ["internal"],
  });
  return { passkey, response };
}

/** The credential's toJSON() that signs the person in with this passkey. */
export function signIn(
  request: PasskeyRequest,
  passkey: Pick<Passkey, "id" | "user" | "privateKey">,
): string {
  const authenticatorData = authenticatorHead(request.site, FLAGS);
  const clientDataJSON = clientData("webauthn.get", request);
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  return credential(
    passkey.id,
    {},
    {
      clientDataJSON,
      authenticatorData,
      signature: sign("sha256", signed, passkey.privateKey),
      userHandle: passkey.user,
    },
  );
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

/** The signature counter stays 0: it tells a site of a copied key only where keys cannot be copied. */
const authenticatorHead = (site: string, flags: number) =>
  Buffer.concat([sha256(site), Buffer.from([flags]), Buffer.alloc(4)]);

const clientData = (
  type: string,
  { challenge, origin, crossOrigin, topOrigin }: SiteRequest,
): Buffer => {
  const client = { type, challenge, origin, crossOrigin, ...(crossOrigin && { topOrigin }) };
  return Buffer.from(JSON.stringify(client));
};

function credential(
  id: string,
  clientExtensionResults: object,
  response: Record<string, Buffer | string | number | string[]>,
): string {
  return JSON.stringify({
    id,
    rawId: id,
    type: "public-key",
    authenticatorAttachment: "platform",
    clientExtensionResults,
    response: Object.fromEntries(
      Object.entries(response).map(([key, value]) => [
        key,
        Buffer.isBuffer(value) ? value.toString("base64url") : value,
      ]),
    ),
  });
}

type CborValue = number | string | Buffer | Map<number, CborValue> | Map<string, CborValue>;

/** The CBOR an attestation needs: small integers, strings under 64 KiB and maps in the given order. */
function cbor(value: CborValue): Buffer {
  const head = (major: number, n: number) =>
    Buffer.from(
      n < 24
        ? [(major << 5) | n]
        : n < 256
          ? [(major << 5) | 24, n]
          : [(major << 5) | 25, n >> 8, n & 255],
    );
  if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === "string") {
    const text = Buffer.from(value);
    return Buffer.concat([head(3, text.length), text]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]),
  ]);
}
