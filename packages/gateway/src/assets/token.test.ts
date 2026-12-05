import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assetPath, openAssetToken, sealAssetToken, type AssetRef } from "./token";

describe("asset tokens", () => {
  const ref: AssetRef = {
    url: "https://assets.example/image.png?size=2#pixel",
    sessionId: "session-a",
    tabId: "tab-7",
  };

  it("round-trips an absolute URL and its session/browser binding as URL-safe AES-GCM", () => {
    const key = randomBytes(32);
    const token = sealAssetToken(ref, key);

    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).not.toContain("=");
    expect(openAssetToken(token, key)).toEqual(ref);
  });

  it("gives one asset one stable token and rejects tampering or the wrong key", () => {
    const key = randomBytes(32);
    const first = sealAssetToken(ref, key);
    const second = sealAssetToken(ref, key);
    const last = first.at(-1)!;
    const tampered = `${first.slice(0, -1)}${last === "A" ? "B" : "A"}`;

    expect(first).toBe(second);
    expect(sealAssetToken({ ...ref, url: `${ref.url}?v=2` }, key)).not.toBe(first);
    expect(() => openAssetToken(tampered, key)).toThrow("Invalid asset token");
    expect(() => openAssetToken(first, randomBytes(32))).toThrow("Invalid asset token");
  });

  it("serves a token under its own session's path, as every asset address is written", () => {
    const key = randomBytes(32);
    const inSession = { ...ref, sessionId: "session a/1", documentUrl: "https://site.example/" };
    expect(assetPath(inSession, key)).toBe(
      `/s/${encodeURIComponent("session a/1")}/a/${sealAssetToken(inSession, key)}`,
    );
    expect(assetPath(inSession, key)).toBe(
      `/s/session%20a%2F1/a/${sealAssetToken(inSession, key)}`,
    );
    expect(openAssetToken(assetPath(inSession, key).split("/a/")[1]!, key)).toEqual(inSession);
  });

  it("requires AES-256 keys and absolute URLs", () => {
    expect(() => sealAssetToken(ref, Buffer.alloc(31))).toThrow("32-byte Buffer");
    expect(() => sealAssetToken({ ...ref, url: "/relative.png" }, Buffer.alloc(32))).toThrow(
      "absolute",
    );
  });
});
