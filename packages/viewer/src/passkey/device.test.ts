// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceRequest, howToAllow, type BrowserBrand } from "./device";

const ORIGIN = "https://browser.example.com";
const agent = (platform: string, brand: string, version = "161"): BrowserBrand => ({
  platform,
  brands: [
    { brand: "Not;A=Brand", version: "24" },
    { brand: "Chromium", version },
    { brand, version },
  ],
});

const get = {
  kind: "get",
  origin: "https://claude.ai",
  options: '{"challenge":"AAAA","rpId":"claude.ai"}',
} as const;
/** Chrome looks at the other site's server whether this one may use its passkeys. */
const related = [
  { ...get, options: '{"challenge":"AAAA","rpId":"accounts.example"}' },
  { ...get, options: '{"challenge":"AAAA","rpId":"ude.ai"}' },
  { ...get, options: '{"challenge":"AAAA","rpId":"id.claude.ai"}' },
  { ...get, kind: "create", options: '{"rp":{"id":"accounts.example"}}' },
] as const;

describe("howToAllow", () => {
  it.each([
    [
      agent("Linux", "Google Chrome"),
      `sudo mkdir -p /etc/opt/chrome/policies/managed && echo '{"WebAuthenticationRemoteDesktopAllowedOrigins":["https://browser.example.com"]}' | sudo tee /etc/opt/chrome/policies/managed/remote-claude-browser.json`,
    ],
    [
      agent("Linux", "Microsoft Edge"),
      `sudo mkdir -p /etc/opt/edge/policies/managed && echo '{"WebAuthenticationRemoteDesktopAllowedOrigins":["https://browser.example.com"]}' | sudo tee /etc/opt/edge/policies/managed/remote-claude-browser.json`,
    ],
  ])("names this browser's own policy and the workbench", (browser, command) => {
    expect(howToAllow(get, ORIGIN, browser)).toBe(command);
  });

  it("offers no command where none would do", () => {
    for (const browser of [
      undefined, // Firefox and Safari
      agent("Windows", "Google Chrome"),
      agent("Windows", "Microsoft Edge"),
      agent("macOS", "Google Chrome"),
      agent("Android", "Google Chrome"),
      agent("Linux", "Brave"),
      agent("Linux", "Google Chrome", "160"),
    ])
      expect(howToAllow(get, ORIGIN, browser)).toBeNull();
    for (const ask of related)
      expect(howToAllow(ask, ORIGIN, agent("Linux", "Google Chrome"))).toBeNull();
  });
});

describe("deviceRequest", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A Chrome whose policy names some origin (it then keeps the extension), and its answer. */
  function browser(answer: () => Promise<unknown>, extensions: object = REMOTE) {
    const parse = (json: object) => ({ ...json, extensions });
    vi.stubGlobal("PublicKeyCredential", {
      parseCreationOptionsFromJSON: parse,
      parseRequestOptionsFromJSON: parse,
    });
    const asked = vi.fn(answer);
    vi.stubGlobal("navigator", { credentials: { get: asked, create: asked } });
    return asked;
  }
  const REMOTE = { remoteDesktopClientOverride: { origin: "https://claude.ai" } };
  const fail = (name: string, message = "") => browser(() => Promise.reject({ name, message }));
  const signal = new AbortController().signal;

  it("asks nothing of a browser that ignores the extension, or has no WebAuthn", () => {
    expect(deviceRequest(get)).toBeNull();
    const asked = browser(async () => null, {});
    expect(deviceRequest(get)).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it("signs for the site and the domains it is in, and for no other site", () => {
    browser(async () => null);
    for (const ask of related) expect(deviceRequest(ask)).toBeNull();
    expect(deviceRequest({ ...get, origin: "https://claude.ai:8443" })).not.toBeNull();
    expect(deviceRequest({ ...get, origin: "https://id.claude.ai" })).not.toBeNull();
  });

  it("passes the site's request on, and the credential back as JSON", async () => {
    const asked = browser(async () => ({ toJSON: () => ({ id: "made" }) }));
    await expect(deviceRequest(get)!(signal)).resolves.toEqual({
      by: "device",
      response: '{"id":"made"}',
    });
    expect(asked).toHaveBeenCalledWith({
      publicKey: { challenge: "AAAA", rpId: "claude.ai", extensions: REMOTE },
      signal,
    });
  });

  it("lets no site ask the maker of the person's authenticator for a certificate", async () => {
    const asked = browser(async () => ({}));
    const options = '{"rp":{"id":"claude.ai"},"attestation":"direct"}';
    await deviceRequest({ ...get, kind: "create", options })!(signal);
    expect(asked).toHaveBeenCalledWith({
      publicKey: { rp: { id: "claude.ai" }, attestation: "none", extensions: REMOTE },
      signal,
    });
  });

  it("tells a policy that leaves this page out from a person who changed their mind", async () => {
    fail("NotAllowedError", "The operation either timed out or was not allowed.");
    await expect(deviceRequest(get)!(signal)).resolves.toBe("canceled");
    fail(
      "NotAllowedError",
      "This origin is not permitted to use the 'remoteDesktopClientOverride' extension.",
    );
    await expect(deviceRequest(get)!(signal)).resolves.toBe("refused");
  });

  it("answers the site when the device has the account already, and reports anything else", async () => {
    fail("InvalidStateError");
    await expect(deviceRequest(get)!(signal)).resolves.toEqual({ error: "InvalidStateError" });
    fail("NotSupportedError");
    await expect(deviceRequest(get)!(signal)).rejects.toMatchObject({ name: "NotSupportedError" });
  });
});
