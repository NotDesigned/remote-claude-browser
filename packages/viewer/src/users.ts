import { ApiError, apiRequest } from "./api";
import type { ServerStatusMsg } from "@mirror/protocol";
import { removePrefixed, sessionArea } from "./storage";
/** Frontend identities. Browser-site credentials stay inside each user's Chrome profile. */
export type UserRole = "admin" | "user";

export interface FrontendUser {
  id: string;
  username: string;
  role: UserRole;
  /** The administrator signed in here, while acting as this user. */
  actedBy?: string;
}

export interface ManagedUser extends FrontendUser {
  enabled: boolean;
  createdAt: number;
  maxSessions: number | null;
  /** Offline sessions kept running; null follows the server default. */
  keepOffline: number | null;
}

export interface UserChanges {
  username?: string;
  password?: string;
  role?: UserRole;
  enabled?: boolean;
  maxSessions?: number | null;
  keepOffline?: number | null;
}

export interface MyAccount {
  hasPassword: boolean;
  /** Single sign-on when configured: its button label and the linked external accounts. */
  sso: { label: string; linked: { email: string | null; lastLoginAt: number }[] } | null;
}

export async function myAccount(fetcher?: typeof fetch): Promise<MyAccount> {
  const { hasPassword, sso } = await apiRequest<MyAccount>("/api/me", "GET", undefined, fetcher);
  return { hasPassword: hasPassword !== false, sso: sso ?? null };
}

export async function currentUser(fetcher?: typeof fetch): Promise<FrontendUser> {
  return (await apiRequest<{ user: FrontendUser }>("/api/me", "GET", undefined, fetcher)).user;
}

export interface NewUser {
  username: string;
  password: string;
  role: UserRole;
  maxSessions?: number | null;
  keepOffline?: number | null;
}

export function createUser(details: NewUser, fetcher?: typeof fetch): Promise<ManagedUser> {
  return apiRequest("/api/users", "POST", details, fetcher);
}

export function updateUser(
  id: string,
  changes: UserChanges,
  fetcher?: typeof fetch,
): Promise<ManagedUser> {
  return apiRequest(`/api/users/${encodeURIComponent(id)}`, "PATCH", changes, fetcher);
}

export function deleteUser(id: string, fetcher?: typeof fetch): Promise<void> {
  return apiRequest(`/api/users/${encodeURIComponent(id)}`, "DELETE", undefined, fetcher);
}

/** Signing out of a sign-in that has already expired is done, not a failure. */
export async function logout(fetcher?: typeof fetch): Promise<void> {
  await apiRequest("/logout", "POST", undefined, fetcher, { allowUnauthorized: true }).catch(
    (error: unknown) => {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    },
  );
}

/** Acts as another user, or as oneself again (null), from a fresh page. */
export async function actAs(userId: string | null): Promise<void> {
  if (userId === null) await apiRequest("/api/me/acting", "DELETE");
  else await apiRequest("/api/admin/acting", "POST", { userId });
  removePrefixed(sessionArea(), "mirror-cpa-");
  window.location.assign("/?new=1");
}

export interface AdminSession {
  sid: string;
  label: string;
  userId: string;
  username: string;
  profileId: string;
  profileName: string;
  online: boolean;
  running: boolean;
  currentDevice: boolean;
  createdAt: number;
}

export interface AdminOverview {
  users: (ManagedUser & {
    profileCount: number;
    sessionCount: number;
    onlineSessions: number;
    /** The linked single sign-on account's email ("" if unknown); null if none. */
    sso?: string | null;
  })[];
  sessions: AdminSession[];
  /** Offline sessions kept per user when a user has no number of their own. */
  keepOfflineDefault: number;
  resources: ServerStatusMsg;
  runningProfiles: number;
}

export const adminOverview = () => apiRequest<AdminOverview>("/api/admin/overview");
export const endAdminSession = (sid: string) =>
  apiRequest<void>(`/api/admin/sessions/${encodeURIComponent(sid)}`, "DELETE");

export interface MyBrowserSession {
  sid: string;
  label: string;
  profileId: string;
  profileName: string;
  currentDevice: boolean;
  online: boolean;
  createdAt: number;
}

export async function myBrowserSessions(): Promise<MyBrowserSession[]> {
  return (await apiRequest<{ sessions: MyBrowserSession[] }>("/api/me/sessions")).sessions;
}

export async function endMyBrowserSession(sid: string): Promise<void> {
  await apiRequest(`/api/me/sessions/${encodeURIComponent(sid)}`, "DELETE");
}

export async function changeMyPassword(currentPassword: string, password: string): Promise<void> {
  await apiRequest("/api/me/password", "POST", { currentPassword, password });
}
