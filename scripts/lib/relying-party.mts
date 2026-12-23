// A site that takes passkeys, for passkey-smoke.mts: its page and its server, which checks every
// credential as WebAuthn tells a site to (Level 3, 7.1 and 7.2), with node:crypto alone. None of it
// comes from the gateway or from its tests, so a mistake there cannot hide here. It takes ES256 and,
// though it asks for an attestation, none: that names no maker, and its bytes are few enough to
// compare without a CBOR parser.
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What the site keeps of a passkey. */
export interface SitePasskey {
  id: string;
  account: string;
  publicKey: KeyObject;
  signCount: number;
  /** Whether it may be copied to a backup, which it says of itself for good. */
  synced: boolean;
}

/** What came of one request, as the site's server learns it. */
export interface Outcome {
  kind: "create" | "get";
  /** How long the page waited for its browser. */
  ms: number;
  /** The passkey made or signed in with, once every check passed. */
  passkey?: SitePasskey;
  /** What the page got instead, as "<name>: <message>", or which check failed. */
  error?: string;
}

/** The site's one account, and its user handle. */
export const ACCOUNT = "ada@example.com";
const USER = Buffer.from("user-1").toString("base64url");
/** Long enough that only the workbench or the page ends a request. */
const TIMEOUT_MS = 120_000;

/** The page says what a person would read of it; its server is told the same, and more. */
const page = (elsewhere: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Shop</title>
<body style="font:16px/1.5 sans-serif;margin:24px"><h1>Shop</h1>
<p><button id="create">Create a passkey</button> <button id="get">Sign in</button>
<button id="stop">Stop waiting</button></p>
<p><a href="${elsewhere}/">News</a> <a href="${elsewhere}/" target="_blank">News in a new tab</a></p>
<p id="said">Welcome</p>
<script>
  let waiting;
  async function ask(kind) {
    const post = async (path, body) => (await fetch(path, { method: "POST", body: JSON.stringify(body) })).json();
    waiting = new AbortController();
    const json = await post("/" + kind + "/options");
    const publicKey = kind === "create"
      ? PublicKeyCredential.parseCreationOptionsFromJSON(json)
      : PublicKeyCredential.parseRequestOptionsFromJSON(json);
    said.textContent = "Waiting";
    const from = performance.now();
    const got = await navigator.credentials[kind]({ publicKey, signal: waiting.signal }).then(
      (credential) => ({ credential }),
      ({ name, message }) => ({ error: name + ": " + message }),
    );
    said.textContent = (await post("/" + kind, { ...got, ms: performance.now() - from })).say;
  }
  document.getElementById("create").onclick = () => ask("create");
  document.getElementById("get").onclick = () => ask("get");
  document.getElementById("stop").onclick = () => waiting.abort();
  // The site's own idea to ask, with nobody pressing anything.
  new EventSource("/pushes").onmessage = () => ask("get");
</script>`;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const bytes = (value: unknown): Buffer => {
  assert.match(String(value), /^[A-Za-z0-9_-]+$/, "base64url");
  return Buffer.from(String(value), "base64url");
};
/** {fmt: "none", attStmt: {}, authData: …}, up to the length of authData. */
const NO_ATTESTATION = Buffer.from(
  "a363666d74646e6f6e656761747453746d74a068617574684461746158",
  "hex",
);
/** An ES256 key: {1: 2, 3: -7, -1: 1, -2: x, -3: y}. */
const COSE_X = Buffer.from("a5010203262001215820", "hex");
const COSE_Y = Buffer.from("225820", "hex");
const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;

interface CredentialJson {
  id: string;
  rawId: string;
  type: string;
  response: Record<string, unknown>;
}

/**
 * `origin` is where its page is, `rpId` the name its passkeys are for; when that is another site's,
 * this server is that one too and names `origin` in its list. `elsewhere` is an origin of another
 * site that leads to the same server; the two pages link to each other.
 */
export async function relyingParty(origin: string, rpId: string, elsewhere: string) {
  const passkeys = new Map<string, SitePasskey>();
  /** Challenges given out and not yet used. */
  const challenges = new Map<string, "create" | "get">();
  const outcomes: Outcome[] = [];
  const listeners = new Set<ServerResponse>();

  const challenge = (kind: "create" | "get"): string => {
    const value = randomBytes(32).toString("base64url");
    challenges.set(value, kind);
    return value;
  };
  const checkClientData = (kind: "create" | "get", data: Buffer): void => {
    const client = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
    assert.equal(client.type, `webauthn.${kind}`);
    assert.equal(
      challenges.get(String(client.challenge)),
      kind,
      "a challenge of this site, unused",
    );
    challenges.delete(String(client.challenge));
    assert.equal(client.origin, origin);
    assert.equal(client.crossOrigin, false);
  };
  /** Everybody's first 37 bytes. */
  const checkHead = (data: Buffer) => {
    assert.equal(data.subarray(0, 32).toString("hex"), sha256(rpId).toString("hex"), "the RP ID");
    const flags = data[32]!;
    assert.equal(flags & UP, UP, "the person was there");
    assert.equal(flags & UV, UV, "and verified");
    if (flags & BS) assert.equal(flags & BE, BE, "only what may be backed up is");
    return {
      flags: flags & ~(UP | UV | BE | BS),
      signCount: data.readUInt32BE(33),
      synced: (flags & BE) !== 0,
    };
  };

  function register({ id, rawId, type, response }: CredentialJson): SitePasskey {
    assert.equal(type, "public-key");
    assert.equal(rawId, id);
    checkClientData("create", bytes(response.clientDataJSON));
    const attestation = bytes(response.attestationObject);
    const start = NO_ATTESTATION.length;
    assert.equal(attestation.subarray(0, start).toString("hex"), NO_ATTESTATION.toString("hex"));
    const data = attestation.subarray(start + 1);
    assert.equal(data.length, attestation[start], "the attestation ends with authData");
    const { flags, ...head } = checkHead(data);
    assert.equal(flags, AT, "a key and no extensions");
    const idEnd = 55 + data.readUInt16BE(53);
    assert.equal(data.subarray(55, idEnd).toString("base64url"), id);
    const key = data.subarray(idEnd);
    const x = COSE_X.length;
    const y = x + 32 + COSE_Y.length;
    assert.equal(key.length, y + 32);
    assert.equal(key.subarray(0, x).toString("hex"), COSE_X.toString("hex"));
    assert.equal(key.subarray(x + 32, y).toString("hex"), COSE_Y.toString("hex"));
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: key.subarray(x, x + 32).toString("base64url"),
      y: key.subarray(y).toString("base64url"),
    };
    assert.equal(passkeys.has(id), false, "a passkey nobody has yet");
    const publicKey = createPublicKey({ key: jwk, format: "jwk" });
    const passkey = { id, account: ACCOUNT, publicKey, ...head };
    passkeys.set(id, passkey);
    return passkey;
  }

  function signIn({ id, rawId, type, response }: CredentialJson): SitePasskey {
    assert.equal(type, "public-key");
    assert.equal(rawId, id);
    const passkey = passkeys.get(id);
    assert.ok(passkey, "a passkey this site knows");
    assert.equal(response.userHandle, USER);
    const client = bytes(response.clientDataJSON);
    checkClientData("get", client);
    const data = bytes(response.authenticatorData);
    const { flags, signCount, synced } = checkHead(data);
    assert.equal(flags, 0);
    assert.equal(synced, passkey.synced);
    assert.equal(data.length, 37);
    // One that counts has to count up; 0 is one that does not.
    if (signCount || passkey.signCount) assert.ok(signCount > passkey.signCount, "a cloned key");
    passkey.signCount = signCount;
    const signed = Buffer.concat([data, sha256(client)]);
    assert.ok(verify("sha256", signed, passkey.publicKey, bytes(response.signature)), "signature");
    return passkey;
  }

  function options(kind: "create" | "get"): object {
    const common = { challenge: challenge(kind), timeout: TIMEOUT_MS };
    if (kind === "get") return { ...common, rpId, userVerification: "required" };
    return {
      ...common,
      rp: { id: rpId, name: "Shop" },
      user: { id: USER, name: ACCOUNT, displayName: "Ada" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "direct",
      excludeCredentials: [...passkeys.keys()].map((id) => ({ type: "public-key", id })),
    };
  }

  /** What the page then says to the person. */
  function hear(kind: "create" | "get", body: string): string {
    const { credential, error, ms } = JSON.parse(body) as {
      credential?: CredentialJson;
      error?: string;
      ms: number;
    };
    if (credential === undefined) {
      outcomes.push({ kind, ms, error });
      return `No passkey: ${error!.slice(0, error!.indexOf(":"))}`;
    }
    try {
      const passkey = kind === "create" ? register(credential) : signIn(credential);
      outcomes.push({ kind, ms, passkey: { ...passkey } });
      return kind === "create" ? "Passkey created" : `Signed in as ${passkey.account}`;
    } catch (failure) {
      outcomes.push({ kind, ms, error: `The site refuses it: ${(failure as Error).message}` });
      return "This passkey is not right";
    }
  }

  const server = createServer(async (request: IncomingMessage, response) => {
    const { pathname } = new URL(request.url!, origin);
    if (pathname === "/pushes") {
      response.writeHead(200, { "content-type": "text/event-stream" }).write("\n");
      listeners.add(response);
      response.on("close", () => listeners.delete(response));
      return;
    }
    if (pathname === "/.well-known/webauthn") {
      response.writeHead(200, { "content-type": "application/json" });
      return void response.end(JSON.stringify({ origins: [origin] }));
    }
    if (request.method === "GET") {
      response.writeHead(pathname === "/" ? 200 : 404, { "content-type": "text/html" });
      const news = `<!doctype html><title>News</title><p>Nothing new</p><a href="${origin}/">Shop</a>`;
      return void response.end(
        new URL(origin).host === request.headers.host ? page(elsewhere) : news,
      );
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const [, kind, what] = pathname.split("/") as [string, "create" | "get", string?];
    const answer = what === "options" ? options(kind) : { say: hear(kind, body) };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    outcomes,
    /** Its open pages ask to sign in, by themselves; how many there are. */
    push(): number {
      for (const page of listeners) page.write("data: get\n\n");
      return listeners.size;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
