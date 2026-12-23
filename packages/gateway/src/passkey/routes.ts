/** The passkeys kept for a user's browser profiles: list and delete. */
import type { FastifyInstance } from "fastify";
import type { Route } from "../api-route";
import type { GatewayContext } from "../routes/context";
import { ClientSessionError } from "../session/clients";

export function registerPasskeyRoutes(
  app: FastifyInstance,
  ctx: Pick<GatewayContext, "access" | "lock" | "passkeyStore" | "workspace">,
): void {
  const { access, lock, passkeyStore, workspace } = ctx;
  app.get<Route<"GET /api/accounts/:id/passkeys">>(
    "/api/accounts/:id/passkeys",
    { config: workspace.config },
    async (request, reply) => {
      const owner = workspace.owner(request, 401, "请重新登录");
      const user = access.requireLiveOwner(request.raw, owner);
      access.requireOwnProfile(user.id, request.params.id);
      return reply
        .header("cache-control", "no-store")
        .send({ passkeys: passkeyStore.list(request.params.id) });
    },
  );
  app.delete<Route<"DELETE /api/accounts/:id/passkeys/:passkey">>(
    "/api/accounts/:id/passkeys/:passkey",
    { config: workspace.config },
    async (request, reply) => {
      const owner = workspace.owner(request, 401, "请重新登录");
      return await lock.run(() => {
        const user = access.requireLiveOwner(request.raw, owner);
        access.requireOwnProfile(user.id, request.params.id);
        if (!passkeyStore.remove(request.params.id, request.params.passkey))
          throw new ClientSessionError(404, "PASSKEY_UNKNOWN", "没有这个通行密钥");
        return reply.code(204).send();
      });
    },
  );
}
