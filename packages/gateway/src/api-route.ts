/** How the handlers of the workbench's API take their types from the protocol. */
import type { Api, ApiParams, ApiRoute } from "@mirror/protocol";

type Part<R extends ApiRoute, K extends string> = Api[R] extends { [P in K]?: infer T } ? T : never;

/**
 * Fastify's generics for a route of the API. A handler gives its reply and throws its failures (see
 * http-errors.ts). Anyone may send a body: its fields are unknown until the handler checks them.
 */
export interface Route<R extends ApiRoute> {
  Params: ApiParams<R>;
  Querystring: Partial<Part<R, "query">>;
  Body: Unchecked<Part<R, "body">> | undefined;
  Reply: Api[R]["reply"];
}
export type Unchecked<Body> = { [Field in keyof Body]?: unknown };

/** The same for a route whose JSON schema has checked the body. */
export type CheckedRoute<R extends ApiRoute> = Omit<Route<R>, "Body"> & { Body: Part<R, "body"> };
