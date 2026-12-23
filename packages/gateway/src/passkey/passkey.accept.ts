/**
 * Live acceptance for passkeys: a whole gateway with a real Chromium and its extension, a site that
 * asks through navigator.credentials, and viewers on the WebSocket who answer.
 *
 * Run from the repository root (CHROME_PATH names the browser), as part of test:accept:
 *   pnpm -F @mirror/gateway exec tsx src/passkey/passkey.accept.ts
 *
 * What the site gets is checked as a site would, with the parser of webauthn.test-util.ts.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Down, PasskeyAnswer, SavedPasskeys, Up } from "@mirror/protocol";
import WebSocket from "ws";
import { createPasskey, readRequest, signIn, type CreateRequest } from "./authenticator";
import { checkAssertion, checkRegistration } from "./webauthn.test-util";

const TIMEOUT_MS = 30_000;
const NOT_ALLOWED =
  "NotAllowedError: The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.";

async function until<T>(description: string, read: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

// ------------------------------------------------------------------ the site
/** `ask` runs in the page: what it returns is the credential's JSON, or the error's text. */
const SITE = `<!doctype html><title>site</title><script>
  const bytes = (id) => Uint8Array.fromBase64(id, { alphabet: "base64url" });
  const named = (ids = []) => ids.map((id) => ({ type: "public-key", id: bytes(id) }));
  async function ask(kind, { ids, user = 1, abortAfter } = {}) {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const abort = new AbortController();
    if (abortAfter) setTimeout(() => abort.abort(), abortAfter);
    try {
      const credential = kind === "create"
        ? await navigator.credentials.create({ signal: abort.signal, publicKey: {
            challenge, rp: { name: "Site" }, user: { id: new Uint8Array([user]), name: "user-" + user, displayName: "" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }], excludeCredentials: named(ids),
            extensions: { credProps: true } } })
        : await navigator.credentials.get({ signal: abort.signal, publicKey: { challenge, allowCredentials: named(ids) } });
      const { clientExtensionResults: results } = credential.toJSON();
      if (JSON.stringify(credential.getClientExtensionResults()) !== JSON.stringify(results)) return "extension results differ";
      return JSON.stringify(credential);
    } catch (error) {
      return error.name + ": " + error.message;
    }
  }
  // A frame does as its page says, and answers it.
  addEventListener("message", async ({ data, source }) => {
    if (data.ask) source.postMessage({ asked: await ask(...data.ask) }, "*");
  });
</script>`;
const site = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://site.invalid");
  const frame = url.searchParams.get("frame");
  response.setHeader("content-type", "text/html");
  response.end(
    frame === null
      ? SITE
      : `${SITE}<iframe allow="publickey-credentials-get *" src="${frame}"></iframe>`,
  );
});
await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
const sitePort = (site.address() as AddressInfo).port;
/** Two sites of one server. WebAuthn takes localhost without HTTPS, and no address. */
const SITE_ORIGIN = `http://localhost:${sitePort}`;
const OTHER_ORIGIN = `http://127.0.0.1:${sitePort}`;

// ------------------------------------------------------------------ the gateway
const temp = await mkdtemp(join(tmpdir(), "mirror-passkeys-"));
const probe = createServer();
await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = (probe.address() as AddressInfo).port;
await new Promise((resolve) => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
Object.assign(process.env, {
  NODE_ENV: "test",
  MIRROR_E2E: "1",
  MIRROR_AUTH_SECRET: "passkey-acceptance-fixture-only",
  MIRROR_PUBLIC_ORIGIN: origin,
  GATEWAY_HOST: "127.0.0.1",
  GATEWAY_PORT: String(port),
  CHROME_HEADFUL: "0",
  MIRROR_DISABLE_RTC: "1",
  MIRROR_START_URL: `${SITE_ORIGIN}/start`,
  CHROME_USER_DATA_DIR: join(temp, "profile"),
  MIRROR_ACCOUNTS_DIR: join(temp, "accounts"),
  MIRROR_USERS_DB: join(temp, "users.sqlite"),
});
for (const name of ["BROWSER_CDP_URL", "CPA_BROKER_SOCKET", "MIRROR_RUNTIME_SOCKET"])
  delete process.env[name];
// After its environment: parts of it read theirs when they load.
const { startClientGateway } = await import("../clients-main");
let gateway = await startClientGateway({ signals: false });

async function api<T>(owner: string, method: string, path: string, body?: object): Promise<T> {
  const response = await fetch(origin + path, {
    method,
    headers: {
      "x-mirror-e2e-owner": owner,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

type Ask = Extract<Down, { t: "passkey-ask" }>;

/** One device with one session: its viewer, and the page in its front tab. */
class Device {
  readonly cards = new Map<string, Ask>();
  /** Every card it was ever shown. */
  readonly shown: Ask[] = [];
  tabs: { id: string; active: boolean; url: string }[] = [];
  #socket!: WebSocket;
  private constructor(
    readonly owner: string,
    readonly sid: string,
  ) {}
  static async open(owner: string, account = "default"): Promise<Device> {
    const { sid } = await api<{ sid: string }>(owner, "POST", "/api/client/session", {
      clientKey: `${owner}-key`,
      account,
    });
    const device = new Device(owner, sid);
    await device.connect();
    await device.at("/start");
    return device;
  }
  async connect(): Promise<void> {
    this.cards.clear();
    const socket = (this.#socket = new WebSocket(
      `${origin.replace("http", "ws")}/ws?sid=${this.sid}&connectionKey=${Date.now()}`,
      { headers: { origin, "x-mirror-e2e-owner": this.owner } },
    ));
    let ready = false;
    socket.on("message", (data, binary) => {
      if (binary) return;
      const message = JSON.parse(String(data)) as Down;
      if (message.t === "hello") ready = true;
      if (message.t === "tabs") this.tabs = message.tabs;
      if (message.t === "passkey-ask") {
        this.cards.set(message.id, message);
        this.shown.push(message);
      }
      if (message.t === "passkey-ask-end") this.cards.delete(message.id);
    });
    await until(`the viewer of ${this.owner}`, () => ready);
  }
  async disconnect(): Promise<void> {
    const closed = new Promise((resolve) => this.#socket.once("close", resolve));
    this.#socket.close();
    await closed;
  }
  send(message: Up): void {
    this.#socket.send(JSON.stringify(message));
  }
  get tab(): string {
    return this.tabs.find(({ active }) => active)!.id;
  }
  /** Until the front tab is at this address. */
  at = (path: string) =>
    until(`${this.owner} at ${path}`, () =>
      this.tabs.some(({ active, url }) => active && url.endsWith(path)),
    );
  async go(url: string): Promise<void> {
    this.send({ t: "nav", tab: this.tab, action: "go", url });
    await this.at(new URL(url).pathname + new URL(url).search);
  }
  evaluate = async <T>(expression: string, tab = this.tab): Promise<T> =>
    (
      await api<{ value: T }>(this.owner, "POST", "/__e2e/evaluate", {
        sid: this.sid,
        tab,
        expression,
      })
    ).value;
  /** The page asks; `result` is what it gets, once it gets it. */
  ask(kind: "create" | "get", options: object = {}, tab?: string) {
    const asking = { result: undefined as string | undefined, done: Promise.resolve("") };
    asking.done = this.evaluate<string>(`ask("${kind}", ${JSON.stringify(options)})`, tab).then(
      (result) => (asking.result = result),
      // A page that is gone hears nothing.
      (error: Error) => (asking.result = `gone: ${error.message}`),
    );
    return asking;
  }
  card = (): Promise<Ask> => until(`a card for ${this.owner}`, () => [...this.cards.values()][0]);
  answer(id: string, answer: PasskeyAnswer): void {
    this.send({ t: "passkey-answer", id, answer });
  }
  noCard = () => until(`no card for ${this.owner}`, () => this.cards.size === 0);
}
const savedIn = async (profile: string) =>
  (await api<SavedPasskeys>("a", "GET", `/api/accounts/${profile}/passkeys`)).passkeys;
const PROFILE = { by: "profile" } as const;
const check = (what: string) => console.log(`ok  ${what}`);

try {
  let a = await Device.open("a");

  // ---------------------------------------------------------------- made, and signed in with
  // All that a page sees of the extension (docs/security.md).
  assert.deepEqual(
    await a.evaluate(`(async () => {
      const all = await PublicKeyCredential.getClientCapabilities();
      return [
        await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
        await PublicKeyCredential.isConditionalMediationAvailable(),
        all.userVerifyingPlatformAuthenticator,
        all.conditionalGet,
        typeof chrome.runtime,
      ];
    })()`),
    [true, false, true, false, "undefined"],
  );
  const creating = a.ask("create", { user: 1 });
  const createCard = await a.card();
  assert.equal(createCard.tab, a.tab);
  assert.equal(createCard.origin, SITE_ORIGIN);
  assert.equal(createCard.kind, "create");
  assert.equal(creating.result, undefined);
  a.answer(createCard.id, PROFILE);
  const passkey = checkRegistration(createCard.options, await creating.done);
  await a.noCard();
  const [kept, ...others] = await savedIn("default");
  assert.deepEqual(others, []);
  assert.deepEqual(
    { ...kept, createdAt: 0 },
    { id: passkey.id, site: "localhost", name: "user-1", createdAt: 0 },
  );
  check("a site gets a passkey kept for the profile");

  const useSaved = async (device: Device, options: object = {}) => {
    const signingIn = device.ask("get", options);
    const card = await device.card();
    assert.deepEqual(card.kind === "get" && card.saved, [{ id: passkey.id, name: "user-1" }]);
    device.answer(card.id, { by: "profile", credential: passkey.id });
    const { user } = checkAssertion(card.options, await signingIn.done, passkey.publicKey);
    assert.equal(user, Buffer.from([1]).toString("base64url"));
    await device.noCard();
  };
  await useSaved(a);
  await useSaved(a, { ids: ["AQI", passkey.id] });
  check("and signs in with it, named by the site or not");

  // The person's own device answers: here the same authenticator, whose passkey nobody keeps.
  const onDevice = a.ask("create", { user: 4 });
  const deviceCard = await a.card();
  const made = createPasskey(readRequest("create", deviceCard.options) as CreateRequest);
  a.answer(deviceCard.id, { by: "device", response: made.response });
  assert.equal(checkRegistration(deviceCard.options, await onDevice.done).id, made.passkey.id);
  const byDevice = a.ask("get", { ids: [made.passkey.id] });
  const byDeviceCard = await a.card();
  assert.deepEqual(byDeviceCard.kind === "get" && byDeviceCard.saved, []);
  const response = signIn(readRequest("get", byDeviceCard.options), made.passkey);
  a.answer(byDeviceCard.id, { by: "device", response });
  const { publicKey } = checkRegistration(deviceCard.options, made.response);
  checkAssertion(byDeviceCard.options, await byDevice.done, publicKey);
  await a.noCard();
  assert.equal((await savedIn("default")).length, 1);
  check("a device's own passkey passes through, and is not kept");

  // ---------------------------------------------------------------- no for an answer
  const excluded = a.ask("create", { user: 1, ids: [passkey.id] });
  a.answer((await a.card()).id, PROFILE);
  assert.match(await excluded.done, /^InvalidStateError: The user attempted to register/);
  await a.noCard();
  const foreign = a.ask("get", { ids: ["AQI"] });
  const foreignCard = await a.card();
  assert.deepEqual(foreignCard.kind === "get" && foreignCard.saved, []);
  a.answer(foreignCard.id, { by: "device", response: '{"id":"AQI","type":"public-key"}' });
  assert.equal(await foreign.done, NOT_ALLOWED);
  await a.noCard();
  const declined = a.ask("get");
  const declinedCard = await a.card();
  a.answer(declinedCard.id, { error: "NotAllowedError" });
  a.answer(declinedCard.id, { by: "profile", credential: passkey.id });
  assert.equal(await declined.done, NOT_ALLOWED);
  await a.noCard();
  check("an excluded account, a garbled device response and a declined card end the request");

  // ---------------------------------------------------------------- what ends a card
  const aborted = a.ask("get", { abortAfter: 300 });
  await a.card();
  assert.match(await aborted.done, /^AbortError/);
  await a.noCard();
  const left = a.ask("get");
  await a.card();
  await a.go(`${SITE_ORIGIN}/next`);
  await a.noCard();
  assert.match(await left.done, /^gone/);
  await useSaved(a);
  const first = a.tab;
  a.send({ t: "nav", tab: "", action: "newtab", url: `${OTHER_ORIGIN}/front` });
  await a.at("/front");
  const shown = a.shown.length;
  assert.equal(await a.ask("get", {}, first).done, NOT_ALLOWED);
  await a.go(`${SITE_ORIGIN}/second`);
  const second = a.tab;
  const closing = a.ask("get");
  await a.card();
  a.send({ t: "nav", tab: second, action: "close" });
  await a.noCard();
  assert.match(await closing.done, /^gone/);
  assert.equal(a.shown.length, shown + 1);
  await a.at("/next");
  await useSaved(a);
  check(
    "a withdrawal, a navigation and a closed tab end a card; a tab in the background gets none",
  );

  // ---------------------------------------------------------------- a frame of another site
  await a.go(`${OTHER_ORIGIN}/page?frame=${encodeURIComponent(`${SITE_ORIGIN}/inner`)}`);
  const inFrame = a.evaluate<string>(`new Promise((resolve) => {
    addEventListener("message", ({ data }) => data.asked && resolve(data.asked));
    const tell = () => frames[0].postMessage({ ask: ["get"] }, "*");
    document.readyState === "complete" ? tell() : addEventListener("load", tell);
  })`);
  const frameCard = await a.card();
  assert.equal(frameCard.origin, SITE_ORIGIN);
  assert.equal(frameCard.tab, a.tab);
  a.answer(frameCard.id, { by: "profile", credential: passkey.id });
  const { credential } = checkAssertion(frameCard.options, await inFrame, passkey.publicKey);
  const client = JSON.parse(
    Buffer.from(credential.response.clientDataJSON as string, "base64url").toString(),
  ) as { crossOrigin: boolean };
  assert.equal(client.crossOrigin, true);
  await a.noCard();
  check("a frame of another site signs in through the page it is in");

  // ---------------------------------------------------------------- two sessions, one browser
  const b = await Device.open("b");
  await a.go(`${OTHER_ORIGIN}/elsewhere`);
  const before = a.shown.length;
  await useSaved(b);
  assert.equal(a.shown.length, before);
  await a.go(`${SITE_ORIGIN}/both`);
  const both = b.ask("get");
  const [ofA, ofB] = [await a.card(), await b.card()];
  assert.equal(ofA.id, ofB.id);
  a.answer(ofA.id, { by: "profile", credential: passkey.id });
  await b.noCard();
  b.answer(ofB.id, { error: "NotAllowedError" });
  checkAssertion(ofB.options, await both.done, passkey.publicKey);
  await a.noCard();
  check("of two sessions on one browser, those that show the site are asked; one answer counts");

  // ---------------------------------------------------------------- a viewer that leaves
  await b.go(`${OTHER_ORIGIN}/elsewhere`);
  const waiting = a.ask("get");
  const { id } = await a.card();
  await a.disconnect();
  await a.connect();
  assert.equal((await a.card()).id, id);
  a.answer(id, { by: "profile", credential: passkey.id });
  assert.match(await waiting.done, /^\{/);
  await a.disconnect();
  assert.equal(await a.ask("get").done, NOT_ALLOWED);
  check("a viewer that comes back gets its card again; without one a site is refused at once");

  // ---------------------------------------------------------------- a profile that goes
  const { id: profile } = await api<{ id: string }>("c", "POST", "/api/accounts", {
    name: "temporary",
  });
  const c = await Device.open("c", profile);
  const doomed = c.ask("create", { user: 2 });
  c.answer((await c.card()).id, PROFILE);
  assert.match(await doomed.done, /^\{/);
  assert.equal((await savedIn(profile)).length, 1);
  void c.ask("create", { user: 3 });
  await c.card();
  const { default: fallback } = await api<{ default: string }>("c", "GET", "/api/accounts");
  assert.notEqual(fallback, profile);
  await api("c", "DELETE", `/api/accounts/${profile}`);
  assert.deepEqual(
    (await savedIn("default")).map((saved) => saved.id),
    [passkey.id],
  );
  check("a deleted profile takes its passkeys and its open card with it");

  // ---------------------------------------------------------------- a restart
  await gateway.stop();
  gateway = await startClientGateway({ signals: false });
  a = await Device.open("a");
  await a.go(`${SITE_ORIGIN}/again`);
  await useSaved(a);
  await api("a", "DELETE", `/api/accounts/default/passkeys/${passkey.id}`);
  const nothing = a.ask("get");
  const last = await a.card();
  assert.deepEqual(last.kind === "get" && last.saved, []);
  a.answer(last.id, { error: "NotAllowedError" });
  assert.equal(await nothing.done, NOT_ALLOWED);
  check("the passkey is there after a restart of gateway and browser, until it is deleted");
} finally {
  await gateway.stop();
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
process.exit(0);
