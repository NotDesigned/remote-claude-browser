/**
 * The accounts a session can use. Each is a Chrome of its own on the server, so their logins never
 * mix; switching moves this session to another one, closing the pages it had open.
 */
import type { AccountInfo, BrowserPlatform } from "@mirror/protocol";
import { apiRequest } from "./api";

export const listAccounts = (sid?: string, fetcher?: typeof fetch) =>
  apiRequest("GET /api/accounts", { query: { sid }, fetcher });

export async function createAccount(
  name: string,
  proxyId?: string,
  fetcher?: typeof fetch,
  platform?: BrowserPlatform,
): Promise<AccountInfo> {
  const made = await apiRequest("POST /api/accounts", {
    body: { name, proxyId, platform },
    fetcher,
  });
  return {
    proxyId: null,
    ...made,
    proxyName: null,
    running: false,
    sessions: 0,
    onlineSessions: 0,
    signedIn: false,
    unavailable: false,
    email: null,
    claudeExtension: false,
  };
}

export const renameAccount = (id: string, name: string) =>
  apiRequest("PATCH /api/accounts/:id", { params: { id }, body: { name } });
export const setDefaultAccount = (id: string) =>
  apiRequest("POST /api/accounts/:id/default", { params: { id } });
export const deleteAccount = (id: string) =>
  apiRequest("DELETE /api/accounts/:id", { params: { id } });

export const setAccountProxy = (id: string, proxyId: string | null) =>
  apiRequest("PATCH /api/accounts/:id/proxy", { params: { id }, body: { proxyId } });
export const setAccountPlatform = (id: string, platform: BrowserPlatform, fetcher?: typeof fetch) =>
  apiRequest("PATCH /api/accounts/:id/platform", { params: { id }, body: { platform }, fetcher });
export const setClaudeExtension = (id: string, enabled: boolean) =>
  apiRequest("PATCH /api/accounts/:id/claude-extension", { params: { id }, body: { enabled } });
export const checkAccountExit = (id: string) =>
  apiRequest("POST /api/accounts/:id/exit/check", { params: { id } });

export const listPasskeys = (id: string) =>
  apiRequest("GET /api/accounts/:id/passkeys", { params: { id } });
export const deletePasskey = (id: string, passkey: string) =>
  apiRequest("DELETE /api/accounts/:id/passkeys/:passkey", { params: { id, passkey } });

export const switchAccount = (sid: string, account: string) =>
  apiRequest("POST /api/client/session/:sid/account", { params: { sid }, body: { account } });
