import type { FrontendUser } from "@mirror/protocol";
import type { ProxyCatalog } from "../egress/catalog";
import type { createRuntimeClient } from "../egress/runtime-client";
import { egressScope } from "../egress/scoped-exits";
import type { CpaRuntimeOptions } from "./runtime";
import { CpaError } from "./store";

/** The exits CPA credentials go out through: the owner's, for a shared instance the first admin's. */
export function createCpaExits(deps: {
  catalog: Pick<ProxyCatalog, "resolveProxyForUser">;
  network: Pick<
    ReturnType<typeof createRuntimeClient>,
    "timeZoneForEgress" | "egressStatus" | "checkEgress"
  >;
  bootstrapAdmin(): FrontendUser;
}): Pick<
  CpaRuntimeOptions,
  "resolveProxyForUser" | "checkProxyForUser" | "proxyStatusForInstance"
> {
  const { catalog, network } = deps;
  const exitOwner = (user: FrontendUser, instance: { scope: string }) =>
    instance.scope === "shared" ? deps.bootstrapAdmin() : user;
  return {
    async resolveProxyForUser(user, proxyId, instance) {
      if (!proxyId) throw new CpaError(409, "CPA_PROXY_REQUIRED", "请为授权选择出口节点");
      const owner = exitOwner(user, instance);
      const proxy = await catalog.resolveProxyForUser(owner, proxyId);
      const scope = egressScope(owner.id, proxyId);
      const { timeZone } = await network.timeZoneForEgress(scope);
      return { ...proxy, timeZone, health: await network.egressStatus(scope) };
    },
    async checkProxyForUser(user, proxyId, instance) {
      const owner = exitOwner(user, instance);
      const proxy = await catalog.resolveProxyForUser(owner, proxyId);
      const health = await network.checkEgress(egressScope(owner.id, proxyId));
      if (health.status !== "healthy" || !health.timeZone)
        throw new CpaError(
          503,
          "CPA_EXIT_UNAVAILABLE",
          health.error ?? "出口检测失败，请检查节点后重试",
        );
      return { ...proxy, timeZone: health.timeZone, health };
    },
    proxyStatusForInstance: (instance, proxyId) =>
      network.egressStatus(egressScope(instance.ownerId ?? deps.bootstrapAdmin().id, proxyId)),
  };
}
