import type { IncomingMessage } from "node:http";

/**
 * The value of the first cookie called `name` in a Cookie header, trimmed; "" when it is present
 * but empty. The only cookie parser the gateway uses.
 */
export function readCookie(
  source: IncomingMessage | string | undefined,
  name: string,
): string | undefined {
  const header = typeof source === "object" ? source.headers.cookie : source;
  for (const part of header?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index >= 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/**
 * The Set-Cookie value for one of the gateway's cookies, which are all HttpOnly, Secure and
 * SameSite=Lax and never name a Domain (so the __Host- ones stay valid at Path=/). The value is
 * written as given: a caller whose value needs encoding encodes it.
 */
export function secureCookie(
  name: string,
  value: string,
  { path = "/", maxAge }: { path?: string; maxAge: number },
): string {
  return `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

/** Removes a cookie that secureCookie set at the same path. */
export function clearCookie(name: string, path = "/"): string {
  return secureCookie(name, "", { path, maxAge: 0 });
}
