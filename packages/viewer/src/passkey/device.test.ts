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

describe("howToAllow", () => {
  it.each([
    [
      agent("Windows", "Google Chrome"),
      'reg add HKLM\\SOFTWARE\\Policies\\Google\\Chrome\\WebAuthenticationRemoteDesktopAllowedOrigins /v 1 /t REG_SZ /d "https://browser.example.com" /f',
    ],
    [
      agent("Windows", "Microsoft Edge"),
      'reg add HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebAuthenticationRemoteDesktopAllowedOrigins /v 1 /t REG_SZ /d "https://browser.example.com" /f',
    ],
    [
      agent("Linux", "Google Chrome"),
      `sudo mkdir -p /etc/opt/chrome/policies/managed && echo '{"WebAuthenticationRemoteDesktopAllowedOrigins":["https://browser.example.com"]}' | sudo tee /etc/opt/chrome/policies/managed/remote-claude-browser.json`,
    ],
  ])("names this browser's own policy and the workbench", (browser, command) => {
    expect(howToAllow(ORIGIN, browser)?.command).toBe(command);
  });

  it("offers no command where none would do", () => {
    for (const browser of [
      undefined, // Firefox and Safari
      agent("macOS", "Google Chrome"),
      agent("Android", "Google Chrome"),
      agent("Linux", "Brave"),
      agent("Linux", "Google Chrome", "160"),
    ])
      expect(howToAllow(ORIGIN, browser)).toBeNull();
  });
});

describe("deviceRequest", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ask = { kind: "get", options: '{"challenge":"AAAA"}' } as const;

  /** A Chrome whose policy names some origin (it then keeps the extension), and its answer. */
  function browser(get: () => Promise<unknown>, extensions: object = REMOTE) {
    vi.stubGlobal("PublicKeyCredential", {
      parseRequestOptionsFromJSON: (json: object) => ({ ...json, extensions }),
    });
    const asked = vi.fn(get);
    vi.stubGlobal("navigator", { credentials: { get: asked } });
    return asked;
  }
  const REMOTE = { remoteDesktopClientOverride: { origin: "https://claude.ai" } };
  const fail = (name: string, message = "") => browser(() => Promise.reject({ name, message }));
  const signal = new AbortController().signal;

  it("asks nothing of a browser that ignores the extension, or has no WebAuthn", () => {
    expect(deviceRequest(ask)).toBeNull();
    const asked = browser(async () => null, {});
    expect(deviceRequest(ask)).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it("passes the site's request on, and the credential back as JSON", async () => {
    const asked = browser(async () => ({ toJSON: () => ({ id: "made" }) }));
    await expect(deviceRequest(ask)!(signal)).resolves.toEqual({
      by: "device",
      response: '{"id":"made"}',
    });
    expect(asked).toHaveBeenCalledWith({
      publicKey: { challenge: "AAAA", extensions: REMOTE },
      signal,
    });
  });

  it("tells a policy that leaves this page out from a person who changed their mind", async () => {
    fail("NotAllowedError", "The operation either timed out or was not allowed.");
    await expect(deviceRequest(ask)!(signal)).resolves.toBe("canceled");
    fail(
      "NotAllowedError",
      "This origin is not permitted to use the 'remoteDesktopClientOverride' extension.",
    );
    await expect(deviceRequest(ask)!(signal)).resolves.toBe("refused");
  });

  it("answers the site when the device has the account already, and reports anything else", async () => {
    fail("InvalidStateError");
    await expect(deviceRequest(ask)!(signal)).resolves.toEqual({ error: "InvalidStateError" });
    fail("NotSupportedError");
    await expect(deviceRequest(ask)!(signal)).rejects.toMatchObject({ name: "NotSupportedError" });
  });
});
