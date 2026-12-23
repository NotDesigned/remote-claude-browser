import { PASSKEY_ID } from "@mirror/protocol";
import { describe, expect, it } from "vitest";
import { createPasskey, readRequest, signIn, type CreateRequest } from "./authenticator";
import { checkAssertion, checkRegistration, testSite } from "./webauthn.test-util";

const site = testSite();
const create = (options: string) => createPasskey(readRequest("create", options) as CreateRequest);

describe("a passkey of the gateway's own", () => {
  it("is what a site accepts: attestation none, no product named, a key of its own", () => {
    const options = site.create({ user: "b3duZXI", name: "me@example.com" });
    const { passkey, response } = create(options);
    const { credential, data, id, publicKey } = checkRegistration(options, response);
    expect(id).toMatch(PASSKEY_ID);
    expect(passkey).toMatchObject({
      id,
      site: "claude.ai",
      user: "b3duZXI",
      name: "me@example.com",
    });
    expect(data).toMatchObject({ aaguid: "0".repeat(32), signCount: 0 });
    // The person pressed, signed in to the workbench. The key lives on a server that is backed up.
    expect(data.flags).toEqual({ up: true, uv: true, be: true, bs: true, at: true, ed: false });
    expect(credential.authenticatorAttachment).toBe("platform");
    expect(credential.response.transports).toEqual(["internal"]);
    expect(credential.clientExtensionResults).toEqual({ credProps: { rk: true } });

    const other = create(options);
    expect(other.passkey.id).not.toBe(id);
    expect(checkRegistration(options, other.response).publicKey.equals(publicKey)).toBe(false);
  });

  it("signs in with that key, for a page and for a frame of another site", () => {
    const registered = site.create();
    const { passkey, response } = create(registered);
    const { publicKey } = checkRegistration(registered, response);
    for (const sameOriginWithAncestors of [true, false]) {
      const options = site.get({
        extensions: {
          remoteDesktopClientOverride: { origin: site.origin, sameOriginWithAncestors },
        },
      });
      const request = readRequest("get", options);
      const signed = checkAssertion(options, signIn(request, passkey), publicKey);
      expect(signed).toMatchObject({ id: passkey.id, user: "dXNlci0x" });
      expect(signed.data).toMatchObject({
        signCount: 0,
        flags: { up: true, uv: true, be: true, bs: true, at: false, ed: false },
      });
      expect(signed.credential.clientExtensionResults).toEqual({});
    }
  });

  it("reports credProps only to a site that asked", () => {
    const options = site.create({
      extensions: {
        remoteDesktopClientOverride: { origin: site.origin, sameOriginWithAncestors: true },
        prf: {},
      },
    });
    const { credential } = checkRegistration(options, create(options).response);
    expect(credential.clientExtensionResults).toEqual({});
  });

  it("keeps a name of any length short", () => {
    const { passkey } = create(site.create({ name: "名".repeat(5000) }));
    expect([...passkey.name]).toHaveLength(100);
  });
});

describe("a site's request", () => {
  it("names who asks, for which site and account, and until when", () => {
    expect(
      readRequest("create", site.create({ exclude: ["AQI"], timeout: 180_000 })),
    ).toMatchObject({
      kind: "create",
      origin: "https://claude.ai",
      crossOrigin: false,
      site: "claude.ai",
      credentials: ["AQI"],
      timeoutMs: 180_000,
      es256: true,
    });
    const other = testSite("https://login.example.com", "example.com");
    expect(readRequest("get", other.get({ allow: ["AQI", "Awn"] }))).toMatchObject({
      kind: "get",
      origin: "https://login.example.com",
      site: "example.com",
      credentials: ["AQI", "Awn"],
      // The site stated none.
      timeoutMs: 300_000,
    });
  });

  it("may not take the one algorithm there is", () => {
    const rsa = site.create({ pubKeyCredParams: [{ alg: -257, type: "public-key" }] });
    expect(readRequest("create", rsa)).toMatchObject({ es256: false });
  });

  it("is refused when it is too long or no request", () => {
    expect(() => readRequest("get", site.get({ padding: "x".repeat(64 * 1024) }))).toThrow();
    expect(() => readRequest("get", "{")).toThrow();
    expect(() => readRequest("get", '{"rpId":"claude.ai"}')).toThrow();
  });
});
