import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { clearCookie, readCookie, secureCookie } from "./cookies";

const request = (cookie?: string) => ({ headers: { cookie } }) as IncomingMessage;

describe("readCookie", () => {
  it("reads the first cookie of that name, trimmed, from a header or a request", () => {
    const header = " other=1; name = first ; name=second";
    expect(readCookie(header, "name")).toBe("first");
    expect(readCookie(request(header), "name")).toBe("first");
    expect(readCookie(request(header), "other")).toBe("1");
  });

  it("keeps an empty value apart from a missing cookie", () => {
    expect(readCookie("name=; x=1", "name")).toBe("");
    expect(readCookie("x=1; broken", "name")).toBeUndefined();
    expect(readCookie(request(), "name")).toBeUndefined();
    expect(readCookie(undefined, "name")).toBeUndefined();
  });

  it("keeps everything after the first equals sign", () => {
    expect(readCookie("token=a=b=c", "token")).toBe("a=b=c");
  });
});

describe("secureCookie", () => {
  it("writes every gateway cookie HttpOnly, Secure and SameSite=Lax, in one fixed order", () => {
    expect(secureCookie("__Host-mirror-user", "token", { maxAge: 86_400 })).toBe(
      "__Host-mirror-user=token; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400",
    );
    expect(secureCookie("mirror-return", "%2Fa%3Fb", { path: "/gate", maxAge: 600 })).toBe(
      "mirror-return=%2Fa%3Fb; Path=/gate; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
    );
    expect(clearCookie("mirror-oidc-state", "/gate/oidc")).toBe(
      "mirror-oidc-state=; Path=/gate/oidc; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    );
    expect(clearCookie("mirror-remote-cc")).toBe(
      "mirror-remote-cc=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    );
  });
});
