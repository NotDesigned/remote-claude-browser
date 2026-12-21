import { describe, expect, it } from "vitest";
import {
  IDLE_KEEP_PER_USER,
  idleKeepPerUser,
  SESSION_IDLE_GRACE_MS,
  sessionIdleGraceMs,
  TAB_REST_MS,
  tabRestMs,
} from "./resource-policy";

describe("session idle grace", () => {
  it("defaults to half an hour, one minute in end-to-end tests", () => {
    expect(SESSION_IDLE_GRACE_MS).toBe(30 * 60_000);
    expect(sessionIdleGraceMs(undefined, false)).toBe(SESSION_IDLE_GRACE_MS);
    expect(sessionIdleGraceMs("", false)).toBe(SESSION_IDLE_GRACE_MS);
    expect(sessionIdleGraceMs(undefined, true)).toBe(60_000);
  });
  it("takes MIRROR_IDLE_GRACE_MS in any mode", () => {
    expect(sessionIdleGraceMs("60000", false)).toBe(60_000);
    expect(sessionIdleGraceMs(" 0 ", true)).toBe(0);
  });
  it("refuses a value that is not whole milliseconds", () => {
    for (const bad of ["1.5", "-1", "15m", "abc"])
      expect(() => sessionIdleGraceMs(bad, false)).toThrow(/MIRROR_IDLE_GRACE_MS/);
  });
});

describe("offline sessions kept per user", () => {
  it("defaults to two", () => {
    expect(IDLE_KEEP_PER_USER).toBe(2);
    expect(idleKeepPerUser(undefined)).toBe(2);
    expect(idleKeepPerUser(" ")).toBe(2);
  });
  it("takes MIRROR_IDLE_KEEP_PER_USER, zero included", () => {
    expect(idleKeepPerUser("5")).toBe(5);
    expect(idleKeepPerUser(" 0 ")).toBe(0);
  });
  it("refuses a value that is not a whole number", () => {
    for (const bad of ["1.5", "-1", "three", "1e400"])
      expect(() => idleKeepPerUser(bad)).toThrow(/MIRROR_IDLE_KEEP_PER_USER/);
  });
});

describe("tabRestMs", () => {
  it("defaults to twenty minutes, off in end-to-end tests, and takes MIRROR_TAB_REST_MS", () => {
    expect(TAB_REST_MS).toBe(20 * 60_000);
    expect(tabRestMs(undefined, false)).toBe(TAB_REST_MS);
    expect(tabRestMs("", true)).toBe(0);
    expect(tabRestMs("0", false)).toBe(0);
    expect(tabRestMs("600000", true)).toBe(600_000);
    for (const bad of ["-1", "1.5", "soon"])
      expect(() => tabRestMs(bad, false)).toThrow(/MIRROR_TAB_REST_MS/);
  });
});
