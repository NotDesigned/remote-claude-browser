// @vitest-environment node
import { describe, expect, it } from "vitest";
import { inputModeOverride, resolveInputMode } from "./input-mode";

const memory = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const offered = { hybrid: true, hybridDefault: false };
const none = { hybrid: false, hybridDefault: false };

describe("input mode override", () => {
  it("keeps ?input=legacy and ?input=hybrid for the tab's session", () => {
    const storage = memory();
    expect(inputModeOverride("?input=legacy", storage)).toBe("legacy");
    expect(inputModeOverride("", storage)).toBe("legacy");
    expect(inputModeOverride("?input=hybrid", storage)).toBe("hybrid");
    expect(inputModeOverride("", storage)).toBe("hybrid");
  });

  it("forgets the choice with ?input=auto, and a stored value it does not know", () => {
    const storage = memory({ "mirror.input-mode": "hybrid" });
    expect(inputModeOverride("?input=auto", storage)).toBeNull();
    expect(storage.items.has("mirror.input-mode")).toBe(false);
    const odd = memory({ "mirror.input-mode": "weird" });
    expect(inputModeOverride("", odd)).toBeNull();
    expect(odd.items.has("mirror.input-mode")).toBe(false);
  });

  it("works without storage", () => {
    expect(inputModeOverride("?input=legacy", null)).toBe("legacy");
    expect(inputModeOverride("?input=hybrid", null)).toBe("hybrid");
    expect(inputModeOverride("", null)).toBeNull();
    const blocked = () => {
      throw new Error("blocked");
    };
    expect(
      inputModeOverride("?input=hybrid", {
        getItem: blocked,
        setItem: blocked,
        removeItem: blocked,
      }),
    ).toBe("hybrid");
  });
});

describe("input mode", () => {
  it("is the gateway's default without a choice", () => {
    expect(resolveInputMode(null, offered)).toBe("legacy");
    expect(resolveInputMode(null, { ...offered, hybridDefault: true })).toBe("hybrid");
    expect(resolveInputMode(null, none)).toBe("legacy");
  });

  it("follows a choice among what the gateway offers, and can always opt out", () => {
    expect(resolveInputMode("hybrid", offered)).toBe("hybrid");
    expect(resolveInputMode("legacy", { ...offered, hybridDefault: true })).toBe("legacy");
  });

  it("never turns on a mode the gateway does not offer", () => {
    expect(resolveInputMode("hybrid", none)).toBe("legacy");
  });
});
