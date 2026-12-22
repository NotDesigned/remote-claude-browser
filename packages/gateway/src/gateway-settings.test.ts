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
  ])("refuses %s=%s", (name, value) => {
    expect(() => gatewaySettings({ [name]: value })).toThrow(name);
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
