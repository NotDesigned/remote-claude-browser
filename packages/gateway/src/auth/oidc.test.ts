// @vitest-environment node
import Fastify, { type FastifyInstance } from "fastify";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitted, createOidc, oidcSettingsFromEnv, profileFrom, type OidcSettings } from "./oidc";
import { createUserGate, USER_COOKIE } from "./user-gate";
import { createUserStore } from "./users";
import { revokeRemoteCcWithAccess } from "../remote-cc/routes";
import { createRemoteCcStore } from "../remote-cc/store";

const PUBLIC_ORIGIN = "https://workspace.example";
const CLIENT_ID = "rcb-client";
const CLIENT_SECRET = "rcb-secret";
const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

interface Person {
  sub: string;
  email?: string;
  email_verified?: boolean;
  preferred_username?: string;
  groups?: string[];
}

/** A minimal OIDC provider: discovery, JWKS, code exchange with PKCE and client auth, userinfo. */
async function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<
    string,
    { person: Person; nonce: string; challenge: string; redirect: string }
  >();
  /** Who an access token was given to. */
  const known = new Map<string, Person>();
  const tamper = { nonce: false, signature: false, audience: false };
  /** Leaves groups and email out of the ID token, as some providers do; and fails to answer. */
  const userinfo = { only: false, down: false };
  let issuer = "";
  const signToken = (claims: Record<string, unknown>, key: KeyObject = privateKey) => {
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
    const payload = b64url(JSON.stringify(claims));
    return `${header}.${payload}.${b64url(sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key))}`;
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.endsWith("/.well-known/openid-configuration"))
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}authorize/`,
        token_endpoint: `${issuer}token/`,
        userinfo_endpoint: `${issuer}userinfo/`,
        jwks_uri: `${issuer}jwks/`,
        response_types_supported: ["code"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    if (url.pathname.endsWith("/jwks/")) return json(200, { keys: [jwk] });
    if (url.pathname.endsWith("/userinfo/")) {
      const person = known.get(String(req.headers.authorization));
      if (userinfo.down) return json(503, {});
      return person ? json(200, person) : json(401, {});
    }
    if (url.pathname.endsWith("/token/")) {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const header = String(req.headers.authorization ?? "");
        const [id, secret] = header.startsWith("Basic ")
          ? Buffer.from(header.slice(6), "base64").toString().split(":").map(decodeURIComponent)
          : [undefined, undefined];
        const grant = codes.get(form.get("code") ?? "");
        if (
          (id ?? form.get("client_id")) !== CLIENT_ID ||
          (secret ?? form.get("client_secret")) !== CLIENT_SECRET
        )
          return json(401, { error: "invalid_client" });
        if (!grant || form.get("redirect_uri") !== grant.redirect)
          return json(400, { error: "invalid_grant" });
        const verifier = form.get("code_verifier") ?? "";
        if (b64url(createHash("sha256").update(verifier).digest()) !== grant.challenge)
          return json(400, { error: "invalid_grant", error_description: "PKCE" });
        codes.delete(form.get("code")!);
        known.set(`Bearer at-${grant.person.sub}`, grant.person);
        const now = Math.floor(Date.now() / 1000);
        const { sub, ...rest } = grant.person;
        const idToken = signToken(
          {
            iss: issuer,
            aud: tamper.audience ? "someone-else" : CLIENT_ID,
            iat: now,
            exp: now + 300,
            nonce: tamper.nonce ? "wrong" : grant.nonce,
            sub,
            ...(userinfo.only ? {} : rest),
          },
          tamper.signature
            ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
            : privateKey,
        );
        json(200, {
          access_token: `at-${grant.person.sub}`,
          token_type: "Bearer",
          expires_in: 300,
          id_token: idToken,
        });
      });
      return;
    }
    json(404, {});
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/application/o/rcb/`;
  return {
    issuer,
    tamper,
    userinfo,
    close: () => new Promise<void>((done) => server.close(() => done())),
    /** What the provider does after the user authenticates: a callback URL with a code. */
    authorize(authorizationUrl: string, person: Person) {
      const url = new URL(authorizationUrl);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
      const code = randomBytes(12).toString("hex");
      codes.set(code, {
        person,
        nonce: url.searchParams.get("nonce")!,
        challenge: url.searchParams.get("code_challenge")!,
        redirect: url.searchParams.get("redirect_uri")!,
      });
      return `/gate/oidc/callback?code=${code}&state=${url.searchParams.get("state")}`;
    },
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(overrides: Partial<OidcSettings> = {}) {
  const idp = await provider();
  cleanups.push(idp.close);
  const store = await createUserStore({ file: ":memory:", bootstrapPassword: "owner-password-1" });
  cleanups.push(() => store.close());
  const settings: OidcSettings = {
    ...oidcSettingsFromEnv(
      {
        MIRROR_OIDC_ISSUER: idp.issuer,
        MIRROR_OIDC_CLIENT_ID: CLIENT_ID,
        MIRROR_OIDC_CLIENT_SECRET: CLIENT_SECRET,
        MIRROR_OIDC_LABEL: "使用 SphereN 登录",
      },
      PUBLIC_ORIGIN,
    )!,
    ...overrides,
  };
  let clock = Date.now();
  const key = randomBytes(32);
  /** The gateway's sign-in as it starts: nothing but the store and its key from before. */
  const started = async () => {
    const oidc = createOidc(settings, { store, key, insecure: true, now: () => clock });
    const app: FastifyInstance = Fastify();
    cleanups.push(() => app.close());
    const gate = createUserGate({ store, publicOrigin: PUBLIC_ORIGIN, oidc });
    app.addHook("preHandler", gate.preHandler);
    gate.registerRoutes(app);
    app.get("/api/me", async (request) => ({ user: gate.currentUser(request.raw) }));
    await app.ready();
    return { app, oidc };
  };
  const { app, oidc } = await started();
  const cookieOf = (setCookie: string | string[] | undefined, name: string) =>
    ([] as string[])
      .concat(setCookie ?? [])
      .map((value) => value.split(";")[0]!)
      .find((value) => value.startsWith(`${name}=`));
  /** Runs a whole sign-in for person; returns the callback response. */
  const signIn = async (person: Person, extraCookie = "", path = "/gate/oidc/start") => {
    const start = await app.inject({
      url: path,
      headers: extraCookie ? { cookie: extraCookie } : {},
    });
    expect(start.statusCode).toBe(302);
    const state = cookieOf(start.headers["set-cookie"], "mirror-oidc-state")!;
    const callback = idp.authorize(String(start.headers.location), person);
    return app.inject({
      url: callback,
      headers: { cookie: [state, extraCookie].filter(Boolean).join("; ") },
    });
  };
  /** The login cookie of the owner, signed in with the password. */
  const login = async () => {
    const response = await app.inject({
      method: "POST",
      url: "/gate",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_ORIGIN },
      payload: "username=admin&password=owner-password-1",
    });
    return cookieOf(response.headers["set-cookie"], USER_COOKIE)!;
  };
  return {
    app,
    restarted: started,
    login,
    store,
    oidc,
    idp,
    signIn,
    cookieOf,
    advance: (ms: number) => (clock += ms),
  };
}

describe("OIDC settings and policy", () => {
  it("reads MIRROR_OIDC_* and derives the redirect URI from the public origin", () => {
    const settings = oidcSettingsFromEnv(
      {
        MIRROR_OIDC_ISSUER: "https://auth.spheren.ai/application/o/rcb/",
        MIRROR_OIDC_CLIENT_ID: "id",
        MIRROR_OIDC_CLIENT_SECRET: "secret",
        MIRROR_OIDC_ALLOWED_DOMAINS: "@Example.com, other.org",
        MIRROR_OIDC_ADMIN_GROUP: "rcb-admins",
      },
      "https://remote.adscn.dev",
    )!;
    expect(settings.redirectUri).toBe("https://remote.adscn.dev/gate/oidc/callback");
    expect(settings.allowedDomains).toEqual(["example.com", "other.org"]);
    expect(settings.scopes).toBe("openid profile email");
    expect(settings.sessionTtlMs).toBe(7 * 86_400_000);
    expect(oidcSettingsFromEnv({}, "https://x")).toBeUndefined();
    // compose passes every unset variable as an empty string
    const blank = Object.fromEntries(
      [
        "LABEL",
        "SCOPES",
        "REDIRECT_URI",
        "ADMIN_GROUP",
        "ALLOWED_DOMAINS",
        "SESSION_DAYS",
        "REVALIDATE_DAYS",
      ].map((key) => [`MIRROR_OIDC_${key}`, ""]),
    );
    expect(oidcSettingsFromEnv({ ...blank, MIRROR_OIDC_ISSUER: "" }, "https://x")).toBeUndefined();
    expect(
      oidcSettingsFromEnv(
        {
          ...blank,
          MIRROR_OIDC_ISSUER: "https://i/",
          MIRROR_OIDC_CLIENT_ID: "a",
          MIRROR_OIDC_CLIENT_SECRET: "b",
        },
        "https://x",
      ),
    ).toMatchObject({ sessionTtlMs: 7 * 86_400_000, label: "使用单点登录", adminGroup: undefined });
    expect(() => oidcSettingsFromEnv({ MIRROR_OIDC_ISSUER: "https://i/" }, "https://x")).toThrow(
      /CLIENT_ID/,
    );
  });

  it("admits everyone the provider lets in, unless an allow-list is set", () => {
    const base = oidcSettingsFromEnv(
      {
        MIRROR_OIDC_ISSUER: "https://i/",
        MIRROR_OIDC_CLIENT_ID: "a",
        MIRROR_OIDC_CLIENT_SECRET: "b",
      },
      "https://x",
    )!;
    const person = profileFrom({
      iss: "https://i/",
      sub: "1",
      email: "a@corp.com",
      email_verified: false,
    });
    expect(admitted(base, person)).toBe(true);
    const domain = { ...base, allowedDomains: ["corp.com"] };
    expect(admitted(domain, person)).toBe(false); // unverified email never matches
    expect(admitted(domain, { ...person, emailVerified: true })).toBe(true);
    expect(admitted({ ...base, allowedGroups: ["rcb"] }, { ...person, groups: ["RCB"] })).toBe(
      true,
    );
  });
});

describe("OIDC sign-in", () => {
  it("creates an account on first sign-in, then signs the same person into it", async () => {
    const { app, store, signIn, cookieOf } = await fixture();
    const first = await signIn({
      sub: "u-1",
      email: "alice@corp.com",
      email_verified: true,
      preferred_username: "alice",
    });
    expect(first.statusCode).toBe(303);
    expect(first.headers.location).toBe("/?new=1");
    const session = cookieOf(first.headers["set-cookie"], USER_COOKIE)!;
    expect(String(first.headers["set-cookie"])).toMatch(/Max-Age=604800/); // 7-day sessions
    const me = await app.inject({ url: "/api/me", headers: { cookie: session } });
    expect(me.json().user).toMatchObject({ username: "alice", role: "user", enabled: true });
    const id = me.json().user.id;
    expect(store.hasPassword(id)).toBe(false);
    expect(await store.authenticate("alice", "anything-at-all")).toBeNull();
    const second = await signIn({
      sub: "u-1",
      email: "alice@new.com",
      preferred_username: "alice",
    });
    const again = await app.inject({
      url: "/api/me",
      headers: { cookie: cookieOf(second.headers["set-cookie"], USER_COOKIE)! },
    });
    expect(again.json().user.id).toBe(id);
    expect(store.identities(id)).toMatchObject([{ email: "alice@new.com", roleManaged: true }]);
    expect(store.listUsers()).toHaveLength(2); // bootstrap admin + alice
  });

  it("gives a second person with the same name a free username", async () => {
    const { store, signIn } = await fixture();
    await signIn({ sub: "u-1", preferred_username: "bob" });
    await signIn({ sub: "u-2", preferred_username: "bob" });
    await signIn({ sub: "u-3", email: "x y@corp.com" });
    expect(store.listUsers().map((user) => user.username)).toEqual([
      "admin",
      "bob",
      "bob-2",
      "x-y",
    ]);
  });

  it("refuses a callback without this browser's state, a wrong nonce, signature or audience", async () => {
    const { app, idp, signIn } = await fixture();
    const start = await app.inject({ url: "/gate/oidc/start" });
    const callback = idp.authorize(String(start.headers.location), { sub: "u-1" });
    const stolen = await app.inject({ url: callback }); // no state cookie: another browser
    expect(stolen.statusCode).toBe(400);
    expect(stolen.body).toContain("不是从这个浏览器发起的");
    for (const key of ["nonce", "signature", "audience"] as const) {
      idp.tamper[key] = true;
      const response = await signIn({ sub: `u-${key}` });
      expect(response.statusCode, key).toBe(400);
      expect(response.body).toContain("校验失败");
      idp.tamper[key] = false;
    }
  });

  it("starts and finishes sign-ins however many others were started", async () => {
    const { app, signIn } = await fixture();
    for (let index = 0; index < 600; index++)
      expect((await app.inject({ url: "/gate/oidc/start" })).statusCode).toBe(302);
    expect((await signIn({ sub: "u-1" })).statusCode).toBe(303);
  });

  it("finishes a sign-in that a restart of the gateway came between", async () => {
    const first = await fixture();
    const start = await first.app.inject({ url: "/gate/oidc/start" });
    const state = first.cookieOf(start.headers["set-cookie"], "mirror-oidc-state")!;
    const callback = first.idp.authorize(String(start.headers.location), { sub: "u-1" });
    const { app } = await first.restarted();
    const done = await app.inject({ url: callback, headers: { cookie: state } });
    expect(done.statusCode).toBe(303);
    expect(first.cookieOf(done.headers["set-cookie"], USER_COOKIE)).toBeDefined();
  });

  it("begins again for a browser whose sign-in the gateway cannot read, begun before an update", async () => {
    const { app, idp, cookieOf, store, login } = await fixture();
    // The release before kept what belongs to a state in memory, and its states were not signed.
    const state = randomBytes(24).toString("base64url");
    const callback = `/gate/oidc/callback?code=old&state=${state}`;
    const cookie = `mirror-oidc-state=${state}`;
    const again = await app.inject({ url: callback, headers: { cookie } });
    expect(again.statusCode).toBe(302);
    expect(String(again.headers.location)).toContain(`${idp.issuer}authorize/`);
    const done = await app.inject({
      url: idp.authorize(String(again.headers.location), { sub: "u-1" }),
      headers: { cookie: cookieOf(again.headers["set-cookie"], "mirror-oidc-state")! },
    });
    expect(done.statusCode).toBe(303);
    // Never for another browser, nor for somebody signed in, who may have been linking an account.
    expect((await app.inject({ url: callback })).statusCode).toBe(400);
    const session = await login();
    const linking = await app.inject({
      url: callback,
      headers: { cookie: `${cookie}; ${session}` },
    });
    expect(linking.statusCode).toBe(400);
    expect(store.identities(store.bootstrapAdmin.id)).toEqual([]);
  });

  it("refuses a state that is too old, changed, or made for another purpose", async () => {
    const { app, idp, cookieOf, advance, store, login } = await fixture();
    const session = await login();
    const started = async (url: string, cookie = "") => {
      const start = await app.inject({ url, headers: { cookie } });
      return {
        state: cookieOf(start.headers["set-cookie"], "mirror-oidc-state")!.split("=")[1]!,
        callback: idp.authorize(String(start.headers.location), { sub: "u-1" }),
      };
    };
    const finish = ({ state, callback }: { state: string; callback: string }) =>
      app.inject({
        url: callback,
        headers: { cookie: `mirror-oidc-state=${state}; ${session}` },
      });
    const old = await started("/gate/oidc/start");
    advance(10 * 60_000);
    expect((await finish(old)).statusCode).toBe(400);
    // A sign-in's state made into one that links the external account to somebody.
    const forged = await started("/gate/oidc/start");
    const changed = forged.state.replace(".login.", `.link.${store.bootstrapAdmin.id}`);
    expect(changed).not.toBe(forged.state);
    const response = await finish({
      state: changed,
      callback: forged.callback.replace(forged.state, changed),
    });
    expect(response.statusCode).toBe(400);
    expect(store.identities(store.bootstrapAdmin.id)).toEqual([]);
    // Signed out, a too old one begins again instead.
    expect(
      (
        await app.inject({
          url: old.callback,
          headers: { cookie: `mirror-oidc-state=${old.state}` },
        })
      ).statusCode,
    ).toBe(302);
  });

  it("applies the allow-list to first sign-ins", async () => {
    const { signIn } = await fixture({ allowedDomains: ["corp.com"] });
    expect(
      (await signIn({ sub: "u-1", email: "a@corp.com", email_verified: false })).statusCode,
    ).toBe(403);
    expect(
      (await signIn({ sub: "u-1", email: "a@corp.com", email_verified: true })).statusCode,
    ).toBe(303);
    expect(
      (await signIn({ sub: "u-2", email: "b@else.com", email_verified: true })).statusCode,
    ).toBe(403);
  });

  it("re-checks the allow-list on every sign-in of an existing identity", async () => {
    const { store, oidc, signIn, advance } = await fixture({
      allowedGroups: ["rcb"],
      allowedDomains: ["corp.com"],
    });
    expect(
      (await signIn({ sub: "u-1", preferred_username: "gina", groups: ["rcb"] })).statusCode,
    ).toBe(303);
    const gina = store.listUsers().find((user) => user.username === "gina")!;
    const before = store.identities(gina.id)[0]!.lastLoginAt;
    advance(60_000);
    // Removed from the group, and the e-mail is not on an allowed domain.
    const refused = await signIn({
      sub: "u-1",
      groups: [],
      email: "gina@else.com",
      email_verified: true,
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain("已不在这个工作台的允许范围内");
    expect(refused.headers["set-cookie"]).not.toEqual(
      expect.arrayContaining([expect.stringContaining(USER_COOKIE)]),
    );
    // The refused attempt is not a recent sign-in.
    expect(store.identities(gina.id)[0]!.lastLoginAt).toBe(before);
    expect(oidc.recentlySignedIn(gina.id)).toBe(true);
    // Still admitted through another route (a verified allowed domain): signs in again.
    expect(
      (
        await signIn({
          sub: "u-1",
          groups: [],
          email: "gina@corp.com",
          email_verified: true,
        })
      ).statusCode,
    ).toBe(303);
  });

  it("refuses an identity linked to a local user once it leaves the allow-list", async () => {
    const { store, signIn, login } = await fixture({ allowedGroups: ["rcb"] });
    const session = await login();
    await signIn({ sub: "u-9", groups: ["rcb"] }, session, "/gate/oidc/link");
    expect(store.identities(store.bootstrapAdmin.id)).toHaveLength(1);
    expect((await signIn({ sub: "u-9", groups: ["rcb"] })).statusCode).toBe(303);
    expect((await signIn({ sub: "u-9", groups: [] })).statusCode).toBe(403);
  });

  it("follows the admin group for accounts it created, from the ID token or userinfo", async () => {
    const { store, signIn } = await fixture({ adminGroup: "rcb-admins" });
    const remoteCc = await createRemoteCcStore({ file: ":memory:" });
    cleanups.push(() => remoteCc.close());
    revokeRemoteCcWithAccess(store, remoteCc);
    const boss = { sub: "u-1", preferred_username: "carol", groups: ["rcb-admins"] };
    await signIn(boss);
    const carol = store.listUsers().find((user) => user.username === "carol")!;
    expect(carol.role).toBe("admin");
    remoteCc.issue(carol.id, "host", "exit");
    await signIn(boss);
    expect(remoteCc.list(carol.id)).toHaveLength(1);
    await signIn({ ...boss, groups: [] });
    expect(store.getUser(carol.id)!.role).toBe("user");
    // Her exit host is not back with the role: it has to be approved again.
    await signIn(boss);
    expect(store.getUser(carol.id)!.role).toBe("admin");
    expect(remoteCc.list(carol.id)).toEqual([]);
  });

  it("decides nothing about a person on groups it could not read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => errors.mockRestore());
    const { store, idp, signIn } = await fixture({ adminGroup: "rcb-admins" });
    idp.userinfo.only = true;
    const boss = { sub: "u-1", preferred_username: "boss", groups: ["rcb-admins"] };
    await signIn(boss);
    await signIn({ sub: "u-2", preferred_username: "erin" });
    const [, admin, plain] = store.listUsers();
    expect([admin!.role, plain!.role]).toEqual(["admin", "user"]);
    const elsewhere = store.issueSession(admin!.id).token;

    idp.userinfo.down = true;
    const failed = await signIn(boss);
    expect(failed.statusCode).toBe(502);
    expect(failed.body).toContain("暂时无法从单点登录读取");
    expect(store.getUser(admin!.id)!.role).toBe("admin");
    expect(store.session(elsewhere)).not.toBeNull();
    expect(errors).toHaveBeenCalledWith("OIDC userinfo failed:", expect.any(String));
    // Nothing depends on them for who is no administrator, known or new.
    expect((await signIn({ sub: "u-2" })).statusCode).toBe(303);
    expect((await signIn({ sub: "u-3" })).statusCode).toBe(303);

    idp.userinfo.down = false;
    expect((await signIn(boss)).statusCode).toBe(303);
    // Read, they count: no longer in the group.
    expect((await signIn({ ...boss, groups: [] })).statusCode).toBe(303);
    expect(store.getUser(admin!.id)!.role).toBe("user");
  });

  it("tells a person to try again, not that they are out, when it could not read who they are", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => errors.mockRestore());
    const byGroup = await fixture({ allowedGroups: ["rcb"] });
    byGroup.idp.userinfo.only = byGroup.idp.userinfo.down = true;
    expect((await byGroup.signIn({ sub: "u-1", groups: ["rcb"] })).statusCode).toBe(502);
    // What the ID token says is enough, also to refuse.
    byGroup.idp.userinfo.only = false;
    expect((await byGroup.signIn({ sub: "u-1", groups: ["rcb"] })).statusCode).toBe(303);
    expect((await byGroup.signIn({ sub: "u-2", groups: [] })).statusCode).toBe(403);

    const byEmail = await fixture({ allowedDomains: ["corp.com"] });
    const person = { sub: "u-1", email: "a@corp.com", email_verified: true };
    byEmail.idp.userinfo.only = byEmail.idp.userinfo.down = true;
    expect((await byEmail.signIn(person)).statusCode).toBe(502);
    byEmail.idp.userinfo.down = false;
    expect((await byEmail.signIn(person)).statusCode).toBe(303);
    expect((await byEmail.signIn({ ...person, sub: "u-2", email: "b@else.com" })).statusCode).toBe(
      403,
    );
  });

  it("refuses a disabled account and keeps the remote-cc code across the sign-in", async () => {
    const { store, signIn } = await fixture();
    await signIn({ sub: "u-1", preferred_username: "dave" });
    const dave = store.listUsers().find((user) => user.username === "dave")!;
    const code = await signIn({ sub: "u-1" }, "mirror-remote-cc=ABCD-EFGH");
    expect(code.headers.location).toBe("/?new=1&remote-cc=ABCD-EFGH");
    await store.updateUser(dave.id, { enabled: false });
    const refused = await signIn({ sub: "u-1" });
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain("已停用");
  });

  it("links an external account to a signed-in local user, once", async () => {
    const { app, store, signIn, cookieOf, login } = await fixture();
    const session = await login();
    const linked = await signIn(
      { sub: "u-9", email: "owner@corp.com" },
      session,
      "/gate/oidc/link",
    );
    expect(linked.headers.location).toBe("/?account=linked");
    const admin = store.bootstrapAdmin;
    expect(store.identities(admin.id)).toMatchObject([{ subject: "u-9", roleManaged: false }]);
    // The external account now signs into the admin; both ways work.
    const viaSso = await signIn({ sub: "u-9" });
    const me = await app.inject({
      url: "/api/me",
      headers: { cookie: cookieOf(viaSso.headers["set-cookie"], USER_COOKIE)! },
    });
    expect(me.json().user.id).toBe(admin.id);
    expect(store.hasPassword(admin.id)).toBe(true);
    // Someone else's account cannot take it over.
    await signIn({ sub: "u-10", preferred_username: "eve" });
    const eve = store.listUsers().find((user) => user.username === "eve")!;
    const issuer = store.identities(admin.id)[0]!.issuer;
    expect(() => store.linkIdentity(eve.id, issuer, "u-9", null)).toThrow(/另一个用户/);
  });

  it("links nobody's account to a user somebody else acts as", async () => {
    const { app, idp, store, signIn, login, cookieOf } = await fixture();
    const session = await login();
    const token = session.split("=")[1]!;
    const alice = await store.createUser({ username: "alice", password: "alice-password" });
    const link = () => app.inject({ url: "/gate/oidc/link", headers: { cookie: session } });
    const begun = await link();
    store.actAs(token, alice.id);
    const refused = await link();
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain("本人");
    // Nor when the acting began while the person was with the provider.
    const back = await app.inject({
      url: idp.authorize(String(begun.headers.location), { sub: "boss" }),
      headers: {
        cookie: `${cookieOf(begun.headers["set-cookie"], "mirror-oidc-state")}; ${session}`,
      },
    });
    expect(back.statusCode).toBe(400);
    expect(store.identities(alice.id)).toEqual([]);
    store.actAs(token, null);
    const linked = await signIn({ sub: "boss" }, session, "/gate/oidc/link");
    expect(linked.headers.location).toBe("/?account=linked");
    expect(store.identities(store.bootstrapAdmin.id)).toMatchObject([{ subject: "boss" }]);
  });

  it("lets external-only users keep remote-cc only while they keep signing in", async () => {
    const { store, oidc, signIn, advance } = await fixture();
    await signIn({ sub: "u-1", preferred_username: "frank" });
    const frank = store.listUsers().find((user) => user.username === "frank")!;
    expect(oidc.recentlySignedIn(frank.id)).toBe(true);
    advance(31 * 86_400_000);
    expect(oidc.recentlySignedIn(frank.id)).toBe(false);
    // Users with a local password are not tied to sign-in recency.
    expect(oidc.recentlySignedIn(store.bootstrapAdmin.id)).toBe(true);
  });

  it("shows the sign-in button only when OIDC is configured", async () => {
    const { app } = await fixture();
    const page = await app.inject({ url: "/gate" });
    expect(page.body).toContain('href="/gate/oidc/start"');
    expect(page.body).toContain("使用 SphereN 登录");
  });
});
