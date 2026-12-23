import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startClientGateway } from "./clients-main";
import { gatewaySettings } from "./gateway-settings";

afterEach(() => vi.unstubAllEnvs());

describe("gateway settings", () => {
  it("has defaults for an empty environment", () => {
    expect(gatewaySettings({})).toMatchObject({
      e2e: false,
      host: "127.0.0.1",
      port: 3000,
      bootstrapAdmin: { username: "admin", password: undefined },
      browserEngine: "chromium",
      allowPrivateSubscriptions: false,
      displayGrabbable: false,
      idleKeepPerUser: 2,
      idleGraceMs: 30 * 60_000,
      tabRestMs: 20 * 60_000,
    });
  });

  it.each([
    ["GATEWAY_PORT", "http"],
    ["GATEWAY_PORT", "70000"],
    ["MIRROR_TAB_REST_MS", "20m"],
    ["MIRROR_IDLE_GRACE_MS", "-1"],
    ["MIRROR_IDLE_KEEP_PER_USER", "two"],
    ["MIRROR_BROWSER_ENGINE", "firefox"],
    ["MIRROR_START_URL", "claude.ai"],
    ["BROWSER_CDP_URL", "9222"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => gatewaySettings({ [name]: value })).toThrow(name);
  });

  it("says what an address it refuses should look like", () => {
    expect(() => gatewaySettings({ MIRROR_START_URL: "claude.ai" })).toThrow(
      "MIRROR_START_URL must be a complete URL with its scheme, such as https://claude.ai/",
    );
    expect(() => gatewaySettings({ BROWSER_CDP_URL: "9222" })).toThrow(
      "BROWSER_CDP_URL must be a complete URL with its scheme, such as http://127.0.0.1:9222",
    );
  });

  it("starts with a variable of an earlier release, and says once that it has no effect", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      gatewaySettings({
        MIRROR_PROXY_INPUT: "off",
        MIRROR_INPUT_ACKS: "",
        MIRROR_SUBMIT_GUARD: "on",
      });
      expect(warn.mock.calls).toEqual([
        ["MIRROR_PROXY_INPUT no longer has an effect and can be removed"],
        ["MIRROR_SUBMIT_GUARD no longer has an effect and can be removed"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses an unsafe production configuration", () => {
    expect(() => gatewaySettings({ NODE_ENV: "production" })).toThrow("MIRROR_AUTH_SECRET");
  });

  it("takes an empty variable as unset and a public origin with a trailing slash", () => {
    expect(
      gatewaySettings({
        MIRROR_START_URL: "",
        BROWSER_CDP_URL: "",
        MIRROR_PUBLIC_ORIGIN: "https://browser.example.com/",
      }),
    ).toMatchObject({
      startUrl: "https://claude.ai/",
      externalBrowserUrl: undefined,
      publicOrigin: "https://browser.example.com",
    });
    expect(gatewaySettings({ MIRROR_PUBLIC_ORIGIN: "" }).publicOrigin).toBeUndefined();
    expect(
      gatewaySettings({
        MIRROR_PUBLIC_ORIGIN: "https://browser.example.com/",
        MIRROR_OIDC_ISSUER: "https://login.example.com",
        MIRROR_OIDC_CLIENT_ID: "client",
        MIRROR_OIDC_CLIENT_SECRET: "secret",
      }).oidc?.redirectUri,
    ).toBe("https://browser.example.com/gate/oidc/callback");
  });

  it("stops the gateway before it writes anything", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-settings-"));
    try {
      vi.stubEnv("CHROME_USER_DATA_DIR", directory);
      vi.stubEnv("MIRROR_TAB_REST_MS", "20m");
      await expect(startClientGateway({ listen: false, signals: false })).rejects.toThrow(
        "MIRROR_TAB_REST_MS",
      );
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
