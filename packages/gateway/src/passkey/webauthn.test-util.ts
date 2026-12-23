/**
 * A site's side of WebAuthn for the tests: its request as Chrome hands it to the extension, and the
 * checks a site makes on what comes back. Its CBOR and authenticator data parsers are its own, so
 * a mistake in authenticator.ts cannot hide in a shared helper. Used by passkey.accept.ts too, which
 * runs outside vitest.
 */
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";

type Cbor = number | string | Buffer | Map<number | string, Cbor>;

/** One CBOR value (integers, strings and maps of them) and where it ends. */
function readCbor(bytes: Buffer, start = 0): [Cbor, number] {
  const major = bytes[start]! >> 5;
  const info = bytes[start]! & 31;
  let at = start + 1;
  let argument = info;
  if (info === 24) argument = bytes[at++]!;
  else if (info === 25) {
    argument = bytes.readUInt16BE(at);
    at += 2;
  } else if (info > 25) throw new Error(`CBOR length form ${info}`);
  // Canonical CBOR takes the shortest form of a length.
  if ((info === 24 && argument < 24) || (info === 25 && argument < 256))
    throw new Error("CBOR length is not in its shortest form");
  if (major === 0) return [argument, at];
  if (major === 1) return [-1 - argument, at];
  if (major === 2 || major === 3) {
    const value = bytes.subarray(at, at + argument);
    if (value.length !== argument) throw new Error("CBOR string is cut off");
    return [major === 2 ? value : value.toString("utf8"), at + argument];
  }
  if (major !== 5) throw new Error(`CBOR major type ${major}`);
  const map = new Map<number | string, Cbor>();
  for (let n = 0; n < argument; n++) {
    const [key, afterKey] = readCbor(bytes, at);
    const [value, afterValue] = readCbor(bytes, afterKey);
    map.set(key as number | string, value);
    at = afterValue;
  }
  return [map, at];
}

interface AuthenticatorData {
  rpIdHash: string;
  flags: { up: boolean; uv: boolean; be: boolean; bs: boolean; at: boolean; ed: boolean };
  signCount: number;
  aaguid?: string;
  credentialId?: string;
  publicKey?: KeyObject;
}

function readAuthenticatorData(data: Buffer): AuthenticatorData {
  const bits = data[32]!;
  const flag = (bit: number) => (bits & (1 << bit)) !== 0;
  const flags = { up: flag(0), uv: flag(2), be: flag(3), bs: flag(4), at: flag(6), ed: flag(7) };
  const head = {
    rpIdHash: data.subarray(0, 32).toString("hex"),
    flags,
    signCount: data.readUInt32BE(33),
  };
  if (!flags.at) {
    assert.equal(data.length, 37);
    return head;
  }
  const idEnd = 55 + data.readUInt16BE(53);
  const [cose, end] = readCbor(data, idEnd);
  assert.equal(end, data.length);
  const key = cose as Map<number, Cbor>;
  // EC2, ES256, P-256, in canonical order.
  assert.deepEqual([...key.keys()], [1, 3, -1, -2, -3]);
  assert.deepEqual([key.get(1), key.get(3), key.get(-1)], [2, -7, 1]);
  const coordinate = (label: number) => (key.get(label) as Buffer).toString("base64url");
  return {
    ...head,
    aaguid: data.subarray(37, 53).toString("hex"),
    credentialId: data.subarray(55, idEnd).toString("base64url"),
    publicKey: createPublicKey({
      key: { kty: "EC", crv: "P-256", x: coordinate(-2), y: coordinate(-3) },
      format: "jwk",
    }),
  };
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const bytesOf = (value: string) => {
  assert.match(value, /^[A-Za-z0-9_-]+$/);
  return Buffer.from(value, "base64url");
};

/** One site's account, and its requests as the extension's requestDetailsJson. */
export function testSite(origin = "https://claude.ai", site = new URL(origin).hostname) {
  const override = { origin, sameOriginWithAncestors: true };
  const challenge = () => randomBytes(32).toString("base64url");
  const descriptor = (id: string) => ({ id, type: "public-key", transports: ["internal"] });
  return {
    origin,
    site,
    create(
      options: {
        user?: string;
        name?: string;
        displayName?: string;
        exclude?: string[];
        [field: string]: unknown;
      } = {},
    ): string {
      const {
        user = "dXNlci0x",
        name = "me@example.com",
        displayName = "Me",
        exclude = [],
        ...rest
      } = options;
      return JSON.stringify({
        attestation: "none",
        challenge: challenge(),
        excludeCredentials: exclude.map(descriptor),
        extensions: { credProps: true, remoteDesktopClientOverride: override },
        pubKeyCredParams: [
          { alg: -7, type: "public-key" },
          { alg: -257, type: "public-key" },
        ],
        rp: { id: site, name: "Test site" },
        user: { displayName, id: user, name },
        ...rest,
      });
    },
    get(options: { allow?: string[]; [field: string]: unknown } = {}): string {
      const { allow = [], ...rest } = options;
      return JSON.stringify({
        allowCredentials: allow.map(descriptor),
        challenge: challenge(),
        extensions: { remoteDesktopClientOverride: override },
        rpId: site,
        userVerification: "required",
        ...rest,
      });
    },
  };
}

interface Asked {
  challenge: string;
  rp?: { id: string };
  rpId?: string;
  user?: { id: string };
  extensions: { remoteDesktopClientOverride: { origin: string; sameOriginWithAncestors: boolean } };
}

/** `topOrigin` is the page's, for a frame of another site. Chrome writes the fields in this order. */
function checkClientData(client: Buffer, type: string, asked: Asked, topOrigin?: string): void {
  const { origin, sameOriginWithAncestors } = asked.extensions.remoteDesktopClientOverride;
  const { challenge } = asked;
  const expected = { type, challenge, origin, crossOrigin: !sameOriginWithAncestors, topOrigin };
  assert.equal(client.toString("utf8"), JSON.stringify(expected));
}

/** Checks a registration as a site does (WebAuthn 7.1) and gives what the site then keeps. */
export function checkRegistration(options: string, response: string) {
  const asked = JSON.parse(options) as Asked;
  const credential = JSON.parse(response) as Record<string, any>;
  assert.equal(credential.type, "public-key");
  assert.equal(credential.rawId, credential.id);
  const sent = credential.response as Record<string, any>;
  checkClientData(bytesOf(sent.clientDataJSON), "webauthn.create", asked);

  const attestation = bytesOf(sent.attestationObject);
  const [object, end] = readCbor(attestation);
  assert.equal(end, attestation.length);
  const fields = object as Map<string, Cbor>;
  assert.deepEqual([...fields.keys()], ["fmt", "attStmt", "authData"]);
  assert.equal(fields.get("fmt"), "none");
  assert.deepEqual(fields.get("attStmt"), new Map());
  const raw = fields.get("authData") as Buffer;
  assert.equal(sent.authenticatorData, raw.toString("base64url"));

  const data = readAuthenticatorData(raw);
  assert.equal(data.rpIdHash, sha256(asked.rp!.id).toString("hex"));
  assert.equal(data.credentialId, credential.id);
  assert.equal(sent.publicKeyAlgorithm, -7);
  assert.equal(
    sent.publicKey,
    data.publicKey!.export({ type: "spki", format: "der" }).toString("base64url"),
  );
  return { credential, data, id: credential.id as string, publicKey: data.publicKey! };
}

/** Checks a sign-in as a site does (WebAuthn 7.2), with the key it kept. */
export function checkAssertion(
  options: string,
  response: string,
  publicKey: KeyObject,
  topOrigin?: string,
) {
  const asked = JSON.parse(options) as Asked;
  const credential = JSON.parse(response) as Record<string, any>;
  assert.equal(credential.type, "public-key");
  assert.equal(credential.rawId, credential.id);
  const sent = credential.response as Record<string, any>;
  const client = bytesOf(sent.clientDataJSON);
  checkClientData(client, "webauthn.get", asked, topOrigin);
  const raw = bytesOf(sent.authenticatorData);
  const data = readAuthenticatorData(raw);
  assert.equal(data.rpIdHash, sha256(asked.rpId!).toString("hex"));
  const signed = Buffer.concat([raw, sha256(client)]);
  assert.equal(verify("sha256", signed, publicKey, bytesOf(sent.signature)), true);
  return { credential, data, id: credential.id as string, user: sent.userHandle as string };
}
