import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { HttpError, registerErrorHandler } from "../http-errors";
import { createLifecycleLock } from "../session/lifecycle-lock";
import { registerSessionRoutes } from "./session-routes";

type Context = Parameters<typeof registerSessionRoutes>[1];
type RemoteCc = Parameters<typeof registerSessionRoutes>[2];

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

describe("a sign-in opened in a session", () => {
  function setup() {
    const app = Fastify();
    registerErrorHandler(app);
    const lock = createLifecycleLock();
    const state = { mine: true };
    const handle = vi.fn(async () => {});
    let started!: () => void;
    const browser = new Promise<void>((resolve) => (started = resolve));
    const ensure = vi.fn(async () => {
      await browser;
      return { tabs: { activeTabId: "a", handle } };
    });
    registerSessionRoutes(
      app,
      {
        access: {
          authorizeSession() {
            if (!state.mine) throw new HttpError(403, { error: "not yours" });
            return { owner: "user/device" };
          },
          requireLiveOwner: () => ({ id: "user" }),
        },
        accounts: {},
        clientSessions: { profileOf: () => "default" },
        lock,
        registry: { ensure },
        requireSession: () => async () => {},
        workspace: {},
      } as unknown as Context,
      {
        openLoginIn: async (_user, _id, _profile, _sid, open) =>
          open({ url: "https://claude.ai/oauth" } as Parameters<typeof open>[0]),
      } as RemoteCc,
    );
    const open = () =>
      app
        .inject({ method: "POST", url: "/api/client/session/client-1/remote-cc/logins/x/open" })
        .then((reply) => reply);
    return { lock, state, handle, ensure, started, open };
  }

  it("holds nobody up while the session's browser starts", async () => {
    const { lock, handle, ensure, started, open } = setup();
    const opening = open();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    await expect(lock.run(() => "free")).resolves.toBe("free");
    expect(handle).not.toHaveBeenCalled();
    started();
    expect((await opening).statusCode).toBe(200);
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({ action: "newtab", url: "https://claude.ai/oauth" }),
    );
  });

  it("opens nothing in a session that changed hands meanwhile", async () => {
    const { state, handle, ensure, started, open } = setup();
    const opening = open();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    state.mine = false;
    started();
    expect((await opening).statusCode).toBe(403);
    expect(handle).not.toHaveBeenCalled();
  });
});
