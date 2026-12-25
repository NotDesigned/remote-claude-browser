import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerSessionRoutes } from "./session-routes";

type Context = Parameters<typeof registerSessionRoutes>[1];

describe("the health check", () => {
  function setup() {
    const state = { alive: true, pages: [] as string[] };
    const app = Fastify();
    registerSessionRoutes(
      app,
      {
        access: {},
        accounts: { allAlive: () => state.alive },
        registry: {
          size: 1,
          values: () => [
            { recovery: { status: () => state.pages.map((page) => ({ state: page })) } },
          ],
        },
        requireSession: () => async () => {},
        workspace: {},
      } as unknown as Context,
      { openLoginIn: async () => {} } as unknown as Parameters<typeof registerSessionRoutes>[2],
    );
    return { app, state };
  }

  it("answers for the server, not for one person's page that crashed too often", async () => {
    const { app, state } = setup();
    state.pages = ["failed"];
    const crashed = await app.inject({ url: "/healthz" });
    expect(crashed.statusCode).toBe(200);
    expect(crashed.json()).toEqual({ ok: true, browser: true, pages: ["failed"], clients: 1 });
    state.alive = false;
    const dead = await app.inject({ url: "/healthz" });
    expect(dead.statusCode).toBe(503);
    expect(dead.json()).toMatchObject({ ok: false, browser: false });
  });
});
