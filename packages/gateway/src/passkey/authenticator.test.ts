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
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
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
    for (const topOrigin of [undefined, "https://shop.example"]) {
      const options = site.get({
        extensions: {
          remoteDesktopClientOverride: {
            origin: site.origin,
            sameOriginWithAncestors: topOrigin === undefined,
          },
        },
      });
      const request = { ...readRequest("get", options), topOrigin: "https://shop.example" };
      const signed = checkAssertion(options, signIn(request, passkey), publicKey, topOrigin);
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
      savable: true,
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

  it.each<[string, object, boolean]>([
    ["another algorithm alone", { pubKeyCredParams: [{ alg: -257, type: "public-key" }] }, false],
    [
      "security keys alone",
      { authenticatorSelection: { authenticatorAttachment: "cross-platform" } },
      false,
    ],
    [
      "a device's own",
      { authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required" } },
      true,
    ],
  ])("may take %s, which the gateway's may not be", (_, fields, savable) => {
    expect(readRequest("create", site.create({ ...fields }))).toMatchObject({ savable });
  });

  it.each([
    ["long", { name: "名".repeat(5000), displayName: "" }, "名".repeat(100)],
    // Reversed, it would turn the words around it.
    [
      "disguised",
      { name: "\u202emoc.elpmaxe@ada\u202c\u2067\u200f\n\u0000", displayName: "" },
      "moc.elpmaxe@ada",
    ],
    ["empty", { name: "", displayName: " Ada " }, "Ada"],
    ["missing altogether", { name: " ", displayName: "\u202e" }, "claude.ai"],
  ])("gives an account a name fit to show when the site's is %s", (_, names, shown) => {
    expect(readRequest("create", site.create(names))).toMatchObject({ user: { name: shown } });
  });

  it("is refused when it is none", () => {
    expect(() => readRequest("get", "{")).toThrow();
    expect(() => readRequest("get", '{"rpId":"claude.ai"}')).toThrow();
  });
});
