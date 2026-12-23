// A site that takes passkeys, for passkey-smoke.mts: its page and its server, which checks every
// credential as WebAuthn tells a site to (Level 3, 7.1 and 7.2), with node:crypto alone. None of it
// comes from the gateway or from its tests, so a mistake there cannot hide here. It takes ES256 and,
// though it asks for an attestation, none: that names no maker, and its bytes are few enough to
// compare without a CBOR parser.
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What came of one request, as the site's server learns it. */
export interface Outcome {
  /** How long the page waited for its browser. */
  ms: number;
  /** The id of the passkey made or signed in with, once every check passed. */
  passkey?: string;
  /** The page around the one that asked, if that is another site's. */
  topOrigin?: string;
  /** What the page got instead, as "<name>: <message>", or which check failed. */
  error?: string;
}

/** The site's one account, and its user handle. */
export const ACCOUNT = "ada@example.com";
const USER = Buffer.from("user-1").toString("base64url");
/** WebAuthn takes localhost without HTTPS, and no address: 127.0.0.1 is another site here. */
const RP_ID = "localhost";
/** Long enough that only the workbench or the page ends a request. */
const TIMEOUT_MS = 120_000;

/** The page says what a person would read of it; its server is told the same, and more. */
const SHOP = (news: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Shop</title>
<body style="font:16px/1.5 sans-serif;margin:24px"><h1>Shop</h1>
<p><button id="create">Create a passkey</button> <button id="get">Sign in</button>
<button id="stop">Stop waiting</button></p>
<p><a href="${news}/">News</a> <a href="${news}/" target="_blank">News in a new tab</a>
<a href="${news}/partner">Partner</a></p>
<p id="said">Welcome</p><p id="sees"></p>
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
  (async () => {
    const { userVerifyingPlatformAuthenticator, conditionalGet } =
      await PublicKeyCredential.getClientCapabilities();
    sees.textContent = JSON.stringify([
      await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
      userVerifyingPlatformAuthenticator,
      await PublicKeyCredential.isConditionalMediationAvailable(),
      conditionalGet,
      typeof chrome.runtime,
    ]);
  })();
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
/** The person was there and verified, and the key may be, and is, backed up. */
const FLAGS = 0x01 | 0x04 | 0x08 | 0x10;
const HAS_KEY = 0x40;

interface CredentialJson {
  id: string;
  rawId: string;
  type: string;
  response: Record<string, unknown>;
}

export async function relyingParty() {
  const passkeys = new Map<string, KeyObject>();
  /** Challenges given out and not yet used. */
  const challenges = new Map<string, "create" | "get">();
  const outcomes: Outcome[] = [];
  const listeners = new Set<ServerResponse>();

  const checkClientData = (kind: "create" | "get", data: Buffer): string | undefined => {
    const client = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
    assert.equal(client.type, `webauthn.${kind}`);
    const challenge = String(client.challenge);
    assert.equal(challenges.get(challenge), kind, "a challenge of this site, unused");
    challenges.delete(challenge);
    assert.equal(client.origin, origin);
    const topOrigin = client.topOrigin as string | undefined;
    assert.equal(client.crossOrigin, topOrigin !== undefined);
    return topOrigin;
  };
  /** Everybody's first 37 bytes: the RP ID, the flags and a signature counter that does not count. */
  const checkHead = (data: Buffer, flags: number): void => {
    const head = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), Buffer.alloc(4)]);
    assert.equal(data.subarray(0, 37).toString("hex"), head.toString("hex"));
  };

  function register(id: string, response: CredentialJson["response"]): string | undefined {
    const topOrigin = checkClientData("create", bytes(response.clientDataJSON));
    const attestation = bytes(response.attestationObject);
    const start = NO_ATTESTATION.length;
    assert.equal(attestation.subarray(0, start).toString("hex"), NO_ATTESTATION.toString("hex"));
    const data = attestation.subarray(start + 1);
    assert.equal(data.length, attestation[start], "the attestation ends with authData");
    checkHead(data, FLAGS | HAS_KEY);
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
    passkeys.set(id, createPublicKey({ key: jwk, format: "jwk" }));
    return topOrigin;
  }

  function signIn(id: string, response: CredentialJson["response"]): string | undefined {
    const publicKey = passkeys.get(id);
    assert.ok(publicKey, "a passkey this site knows");
    assert.equal(response.userHandle, USER);
    const client = bytes(response.clientDataJSON);
    const topOrigin = checkClientData("get", client);
    const data = bytes(response.authenticatorData);
    assert.equal(data.length, 37);
    checkHead(data, FLAGS);
    const signed = Buffer.concat([data, sha256(client)]);
    assert.ok(verify("sha256", signed, publicKey, bytes(response.signature)), "signature");
    return topOrigin;
  }

  function options(kind: "create" | "get"): object {
    const challenge = randomBytes(32).toString("base64url");
    challenges.set(challenge, kind);
    const common = { challenge, timeout: TIMEOUT_MS };
    if (kind === "get") return { ...common, rpId: RP_ID, userVerification: "required" };
    return {
      ...common,
      rp: { id: RP_ID, name: "Shop" },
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
      outcomes.push({ ms, error });
      return `No passkey: ${error!.slice(0, error!.indexOf(":"))}`;
    }
    try {
      const { id, rawId, type, response } = credential;
      assert.equal(type, "public-key");
      assert.equal(rawId, id);
      const topOrigin = kind === "create" ? register(id, response) : signIn(id, response);
      outcomes.push({ ms, passkey: id, topOrigin });
      return kind === "create" ? "Passkey created" : `Signed in as ${ACCOUNT}`;
    } catch (failure) {
      outcomes.push({ ms, error: `The site refuses it: ${(failure as Error).message}` });
      return "This passkey is not right";
    }
  }

  const server = createServer(async (request: IncomingMessage, response) => {
    const { host, pathname } = new URL(request.url!, `http://${request.headers.host}`);
    if (pathname === "/pushes") {
      response.writeHead(200, { "content-type": "text/event-stream" }).write("\n");
      listeners.add(response);
      response.on("close", () => listeners.delete(response));
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "text/html" });
      if (host === new URL(origin).host) return void response.end(SHOP(elsewhere));
      const frame = `<iframe src="${origin}/" allow="publickey-credentials-get" width="600" height="400"></iframe>`;
      return void response.end(
        `<!doctype html><title>News</title><p>Nothing new</p><a href="${origin}/">Shop</a>${pathname === "/partner" ? frame : ""}`,
      );
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const [, kind, what] = pathname.split("/") as [string, "create" | "get", string?];
    const answer = what === "options" ? options(kind) : { say: hear(kind, body) };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://localhost:${port}`;
  const elsewhere = `http://127.0.0.1:${port}`;
  return {
    origin,
    /** Another site: "News", and "Partner" with the site in a frame. They link to each other. */
    elsewhere,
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
