import type { FrontendUser } from "@mirror/protocol";
import type { CpaRuntime } from "./runtime";

/** CPA sign-ins done in a workspace's own browser. */
export function createCpaBrowserOAuth(deps: {
  runtime: Pick<CpaRuntime, "browserAuthorizing" | "captureBrowserCallback">;
  profileUser(profileId: string): FrontendUser | undefined;
  profileNode(profileId: string): string | null | undefined;
  /** Tells the workspace's viewers how the tab's sign-in went. */
  publish(sid: string, tab: string, status: "submitted" | "error"): void;
}) {
  return {
    /** Whether a page of the profile at this address is part of a sign-in still under way. */
    authorizing(profileId: string, address: string): boolean {
      const user = deps.profileUser(profileId);
      return !!user && deps.runtime.browserAuthorizing(user, deps.profileNode(profileId), address);
    },
    /** Picks a sign-in's callback up from the address a tab went to. */
    async capture(profileId: string, sid: string, tab: string, address: string): Promise<void> {
      const user = deps.profileUser(profileId);
      if (!user) return;
      try {
        if (await deps.runtime.captureBrowserCallback(user, deps.profileNode(profileId), address))
          deps.publish(sid, tab, "submitted");
      } catch {
        deps.publish(sid, tab, "error");
        console.error("CPA automatic callback failed; manual submission remains available");
      }
    },
  };
}
