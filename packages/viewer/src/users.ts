import type { NewUser, UserChanges } from "@mirror/protocol";
import { ApiError, apiRequest } from "./api";
import { removePrefixed, sessionArea } from "./storage";

export const myAccount = () => apiRequest("GET /api/me");

export async function currentUser(fetcher?: typeof fetch) {
  return (await apiRequest("GET /api/me", { fetcher })).user;
}

export const createUser = (body: NewUser, fetcher?: typeof fetch) =>
  apiRequest("POST /api/users", { body, fetcher });
export const updateUser = (id: string, body: UserChanges, fetcher?: typeof fetch) =>
  apiRequest("PATCH /api/users/:id", { params: { id }, body, fetcher });
export const deleteUser = (id: string, fetcher?: typeof fetch) =>
  apiRequest("DELETE /api/users/:id", { params: { id }, fetcher });

/** Signing out of a sign-in that has already expired is done, not a failure. */
export async function logout(fetcher?: typeof fetch): Promise<void> {
  await apiRequest("POST /logout", { fetcher, allowUnauthorized: true }).catch((error: unknown) => {
    if (!(error instanceof ApiError && error.status === 401)) throw error;
  });
}

/** Acts as another user, or as oneself again (null), from a fresh page. */
export async function actAs(userId: string | null): Promise<void> {
  if (userId === null) await apiRequest("DELETE /api/me/acting");
  else await apiRequest("POST /api/admin/acting", { body: { userId } });
  removePrefixed(sessionArea(), "mirror-cpa-");
  window.location.assign("/?new=1");
}

export const adminOverview = () => apiRequest("GET /api/admin/overview");
export const endAdminSession = (sid: string) =>
  apiRequest("DELETE /api/admin/sessions/:sid", { params: { sid } });

export async function myBrowserSessions() {
  return (await apiRequest("GET /api/me/sessions")).sessions;
}
export const endMyBrowserSession = (sid: string) =>
  apiRequest("DELETE /api/me/sessions/:sid", { params: { sid } });

export const changeMyPassword = (currentPassword: string, password: string) =>
  apiRequest("POST /api/me/password", { body: { currentPassword, password } });
