import type { ProxyCatalogOptions } from "./catalog";

/**
 * What is bound to proxy nodes (browser profiles and CPA credentials), and how it follows a node
 * that changed or went away.
 */
export function createNodeBindings(deps: {
  profiles(): readonly { proxyId?: string | null }[];
  countCredentials(ids: string[]): number;
  /** Closes the browsers and stops the exits that use the nodes. */
  leaveNodes(ids: string[]): Promise<void>;
  /** Gives CPA credentials bound to the nodes their new exits; returns the ones that failed. */
  restoreCredentials(ids: string[]): Promise<unknown[]>;
}): Required<Pick<ProxyCatalogOptions, "usageForNodes" | "onRemovedNodes" | "onChangedNodes">> {
  const usageForNodes = (ids: string[]) => ({
    profiles: deps.profiles().filter(({ proxyId }) => proxyId && ids.includes(proxyId)).length,
    credentials: deps.countCredentials(ids),
  });
  return {
    usageForNodes,
    async onRemovedNodes(ids) {
      const { profiles, credentials } = usageForNodes(ids);
      if (profiles || credentials)
        console.error(
          `Removed proxy nodes were in use: ${profiles} profiles and ${credentials} CPA credentials need another node`,
        );
      await deps.leaveNodes(ids);
    },
    async onChangedNodes(ids) {
      try {
        await deps.leaveNodes(ids);
      } finally {
        const failures = await deps.restoreCredentials(ids);
        if (failures.length)
          console.error("Some CPA exits did not follow their changed nodes:", failures);
      }
    },
  };
}
