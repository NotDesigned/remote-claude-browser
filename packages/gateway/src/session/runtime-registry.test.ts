import { describe, expect, it, vi } from "vitest";
import { createClientSessions, type ClientRecord } from "./clients";
import { untilAborted } from "../deadline";
import { createLifecycleLock } from "./lifecycle-lock";
import {
  createSessionRuntimeRegistry,
  SESSION_SLEEP_LIMIT_MS,
  type RegisteredRuntime,
  type RuntimeRegistryDeps,
  type RuntimeStart,
} from "./runtime-registry";

interface FakeRuntime extends RegisteredRuntime {
  sid: string;
  urls: string[];
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

type Registry = Awaited<ReturnType<typeof fixture>>["registry"];

async function fixture(overrides: Partial<RuntimeRegistryDeps<FakeRuntime>> = {}) {
  let now = 1_000_000;
  const sessions = await createClientSessions({ now: () => now });
  const events: string[] = [];
  const online = new Set<string>();
  const starts: { record: ClientRecord; start: RuntimeStart<FakeRuntime> }[] = [];
  const state = {
    stopping: false,
    mayRun: true,
    failing: false,
    tabs: [
      { url: "https://a.test/", title: "A", active: false },
      { url: "https://b.test/", title: "B", active: true },
    ] as ReturnType<RegisteredRuntime["tabs"]["list"]>,
  };
  const lock = createLifecycleLock();
  const deps: RuntimeRegistryDeps<FakeRuntime> = {
    lock,
    sessions,
    isStopping: () => state.stopping,
    isOnline: (sid) => online.has(sid),
    mayRun: () => state.mayRun,
    now: () => now,
    async start(record, start) {
      starts.push({ record, start });
      const runtime: FakeRuntime = {
        sid: record.sid,
        account: { id: sessions.profileOf(record.sid) },
        urls: record.windows?.urls ?? [],
        tabs: { list: () => state.tabs },
        stop: vi.fn(async () => {}),
      };
      start.attach(runtime);
      if (state.failing) {
        start.detach();
        throw new Error("exit unreachable");
      }
      await sessions.setSleeping(record, false);
      return runtime;
    },
    async disconnect(sid, ended) {
      events.push(`disconnect ${sid}${ended ? " ended" : ""} closing=${registry.isClosing(sid)}`);
    },
    async closeWindows(sid, runtime) {
      events.push(`close ${sid} closing=${registry.isClosing(sid)}`);
      await runtime?.stop();
    },
    forget: (sid) => events.push(`forget ${sid}`),
    onChange: () => events.push("change"),
    ...overrides,
  };
  const registry = createSessionRuntimeRegistry(deps);
  const acquire = async (owner = "user-1/device-1", key = "key-1") => sessions.acquire(owner, key);
  return {
    registry,
    lock,
    sessions,
    events,
    online,
    starts,
    state,
    acquire,
    advance: (ms: number) => (now += ms),
  };
}

describe("session runtime registry", () => {
  it("starts a session once however many ask, inside the lifecycle lock", async () => {
    const { registry, acquire, starts } = await fixture();
    const record = await acquire();
    const [first, second] = await Promise.all([
      registry.ensure(record.sid),
      registry.ensure(record.sid),
    ]);
    expect(first).toBe(second);
    expect(starts).toHaveLength(1);
    expect(registry.get(record.sid)).toBe(first);
    expect(registry.isLive(record.sid)).toBe(true);
    expect(registry.isStarted(record.sid)).toBe(true);
    expect(registry.profileInUse("default")).toBe(true);
  });

  it("refuses to start while stopping, for a forbidden owner, or for an unknown session", async () => {
    const { registry, acquire, state } = await fixture();
    const record = await acquire();
    state.mayRun = false;
    await expect(registry.ensure(record.sid)).rejects.toMatchObject({
      statusCode: 403,
      code: "CLIENT_FORBIDDEN",
    });
    await expect(registry.ensure("client-99")).rejects.toMatchObject({ statusCode: 403 });
    state.mayRun = true;
    state.stopping = true;
    await expect(registry.ensure(record.sid)).rejects.toMatchObject({
      statusCode: 503,
      code: "SERVICE_STOPPING",
    });
    expect(registry.has(record.sid)).toBe(false);
  });

  it("forgets a start that failed so the next request tries again", async () => {
    let fail = true;
    const { registry, acquire } = await fixture({
      async start(record, start) {
        const runtime = {
          sid: record.sid,
          account: { id: "default" },
          urls: [],
          tabs: { list: () => [] },
          stop: vi.fn(async () => {}),
        };
        start.attach(runtime);
        if (fail) {
          start.detach();
          throw new Error("chrome failed");
        }
        return runtime;
      },
    });
    const record = await acquire();
    await expect(registry.ensure(record.sid)).rejects.toThrow("chrome failed");
    expect(registry.has(record.sid)).toBe(false);
    expect(registry.isStarted(record.sid)).toBe(false);
    fail = false;
    await expect(registry.ensure(record.sid)).resolves.toMatchObject({ sid: record.sid });
  });

  it("tears down in order: closing first, windows, the caller's work, then forgotten", async () => {
    const { registry, acquire, events, sessions } = await fixture();
    const record = await acquire();
    const runtime = await registry.ensure(record.sid);
    let closingDuringAfter = false;
    await registry.teardown(record.sid, {
      afterStop: async () => {
        closingDuringAfter = registry.isClosing(record.sid);
        events.push("after");
      },
    });
    expect(events).toEqual([
      `disconnect ${record.sid} closing=true`,
      `close ${record.sid} closing=true`,
      "after",
      "change",
    ]);
    expect(closingDuringAfter).toBe(true);
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(registry.has(record.sid)).toBe(false);
    expect(registry.isClosing(record.sid)).toBe(false);
    expect(registry.isStarted(record.sid)).toBe(false);
    // Without release the record stays.
    expect(sessions.get(record.sid)).toBe(record);
  });

  it("refuses new starts and new teardowns of a session that is closing", async () => {
    const windows = deferred<void>();
    const { registry, acquire } = await fixture({ closeWindows: () => windows.promise });
    const record = await acquire();
    await registry.ensure(record.sid);
    const teardown = registry.teardown(record.sid);
    await vi.waitFor(() => expect(registry.isClosing(record.sid)).toBe(true));
    expect(registry.isLive(record.sid)).toBe(false);
    expect(registry.liveForProfile("default")).toEqual([]);
    await expect(registry.beginLocked(record.sid)).rejects.toMatchObject({
      statusCode: 503,
      code: "CLIENT_CLOSING",
    });
    await expect(registry.releaseLocked(record.owner, record.sid)).rejects.toMatchObject({
      statusCode: 409,
      code: "CLIENT_CLOSING",
    });
    await expect(
      registry.switchProfileLocked(record.owner, record.sid, "p-0123456789"),
    ).rejects.toMatchObject({ statusCode: 409, code: "CLIENT_CLOSING" });
    windows.resolve();
    await teardown;
  });

  it("keeps a runtime whose windows failed to close, and closes them before the next start", async () => {
    let stuck = true;
    const { registry, acquire, events, starts } = await fixture({
      async closeWindows(sid, runtime) {
        events.push(`close ${sid}`);
        if (stuck) throw new Error("window stuck");
        await runtime?.stop();
      },
    });
    const record = await acquire();
    const runtime = await registry.ensure(record.sid);
    await expect(registry.teardown(record.sid)).rejects.toThrow("window stuck");
    expect(registry.get(record.sid)).toBe(runtime);
    expect(registry.isStarted(record.sid)).toBe(true);
    expect(registry.isClosing(record.sid)).toBe(false);
    expect(events.at(-1)).toBe("change");

    // Its parts are stopped, so nobody may be handed it.
    expect(registry.isLive(record.sid)).toBe(false);
    expect(registry.liveForProfile("default")).toEqual([]);

    // No second browser on the same scope while the first one may still have windows open.
    await expect(registry.ensure(record.sid)).rejects.toThrow("window stuck");
    expect(starts).toHaveLength(1);

    stuck = false;
    const next = await registry.ensure(record.sid);
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(next).not.toBe(runtime);
    expect(registry.get(record.sid)).toBe(next);
    expect(registry.isLive(record.sid)).toBe(true);
    expect(starts).toHaveLength(2);
  });

  it("still cuts the viewers off and closes the windows when their addresses cannot be saved", async () => {
    const { registry, acquire, events, sessions } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    vi.spyOn(sessions, "setWindows").mockRejectedValue(new Error("disk full"));
    const afterStop = vi.fn(async () => {});
    await expect(registry.teardown(record.sid, { afterStop })).rejects.toThrow("disk full");
    expect(events).toContain(`disconnect ${record.sid} closing=true`);
    expect(events).toContain(`close ${record.sid} closing=true`);
    expect(registry.has(record.sid)).toBe(false);
    expect(registry.isStarted(record.sid)).toBe(false);
    expect(afterStop).not.toHaveBeenCalled();
  });

  it("goes on to release the record after a reported stop failure", async () => {
    const reported: unknown[] = [];
    const { registry, acquire, events, sessions } = await fixture({
      closeWindows: async () => {
        throw new Error("window stuck");
      },
    });
    const record = await acquire();
    await registry.teardown(record.sid, {
      release: record.owner,
      onStopError: (error) => reported.push(error),
    });
    expect(reported).toHaveLength(1);
    expect(sessions.get(record.sid)).toBeUndefined();
    expect(events).toContain(`forget ${record.sid}`);
  });

  it("releases only the owner's session, with the terminal close code", async () => {
    const { registry, acquire, events, sessions } = await fixture();
    const record = await acquire();
    await expect(registry.releaseLocked("user-2/device-1", record.sid)).rejects.toMatchObject({
      statusCode: 403,
      code: "CLIENT_FORBIDDEN",
    });
    await registry.releaseLocked(record.owner, record.sid);
    expect(sessions.get(record.sid)).toBeUndefined();
    expect(events).toEqual([
      `disconnect ${record.sid} ended closing=true`,
      `close ${record.sid} closing=true`,
      `forget ${record.sid}`,
      "change",
    ]);
  });

  it("switches a session's profile by closing its windows, and not when it is already there", async () => {
    const { registry, acquire, sessions, events } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    await registry.switchProfileLocked(record.owner, record.sid, "default");
    expect(events).toEqual([]);
    await registry.switchProfileLocked(record.owner, record.sid, "p-0123456789");
    expect(sessions.profileOf(record.sid)).toBe("p-0123456789");
    expect(registry.has(record.sid)).toBe(false);
  });

  it("puts an offline session to sleep, and not one that is online or has another owner", async () => {
    const { registry, acquire, online, sessions } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    online.add(record.sid);
    await registry.sleep(record.sid, record);
    expect(registry.has(record.sid)).toBe(true);
    online.delete(record.sid);
    await registry.sleep(record.sid, { other: "token" });
    expect(registry.has(record.sid)).toBe(true);
    await registry.sleep(record.sid, record);
    expect(registry.has(record.sid)).toBe(false);
    expect(sessions.get(record.sid)?.sleepingSince).toBeDefined();
    expect((await registry.ensure(record.sid)).urls).toEqual([
      "https://a.test/",
      "https://b.test/",
    ]);
  });

  it.each([
    ["it slept", (r: Registry, record: ClientRecord) => r.sleep(record.sid, record)],
    ["its browser died or was changed", (r: Registry, { sid }: ClientRecord) => r.teardown(sid)],
    [
      "the gateway stopped",
      (r: Registry) =>
        r.stopAll(
          async () => {},
          () => {},
        ),
    ],
  ])("opens a session's pages again after %s", async (_, end) => {
    const { registry, acquire, sessions } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    await end(registry, record);
    const windows = {
      urls: ["https://a.test/", "https://b.test/"],
      titles: ["A", "B"],
      active: 1,
    };
    expect(sessions.get(record.sid)?.windows).toEqual(windows);
    expect((await registry.ensure(record.sid)).urls).toEqual(windows.urls);
  });

  it("has the pages of a running session on record, should the gateway be killed", async () => {
    const { registry, acquire, state, sessions } = await fixture();
    const { sid } = await acquire();
    await registry.ensure(sid);
    const save = vi.spyOn(sessions, "setWindows");
    const sweep = () => registry.settleSleepingLocked(() => {});
    await sweep();
    expect(sessions.get(sid)?.windows?.urls).toEqual(["https://a.test/", "https://b.test/"]);
    await sweep();
    expect(save).toHaveBeenCalledOnce();
    state.tabs = [{ url: "https://c.test/", title: "C", active: true }];
    await sweep();
    expect(sessions.get(sid)?.windows).toEqual({
      urls: ["https://c.test/"],
      titles: ["C"],
      active: 0,
    });
    // As its windows go one by one with a browser that ends.
    state.tabs = [];
    await registry.teardown(sid);
    expect(sessions.get(sid)?.windows?.urls).toEqual(["https://c.test/"]);
  });

  it("notes that none of the pages is to open by itself, until the session runs again", async () => {
    const { registry, acquire, sessions } = await fixture();
    const { sid } = await acquire();
    await registry.ensure(sid);
    await registry.teardown(sid, { unopened: true });
    expect(sessions.get(sid)?.windows).toMatchObject({ active: 1, unopened: true });
    await registry.ensure(sid);
    await registry.settleSleepingLocked(() => {});
    expect(sessions.get(sid)?.windows).not.toHaveProperty("unopened");
  });

  it("keeps the pages that wait while the session cannot start", async () => {
    const { registry, acquire, state } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    await registry.sleep(record.sid, record);
    state.failing = true;
    state.tabs = [{ url: "https://half-open.test/", title: "", active: true }];
    await expect(registry.ensure(record.sid)).rejects.toThrow("exit unreachable");
    // Such as a changed exit does, whether it is asleep or still on its way.
    await registry.teardown(record.sid);
    state.failing = false;
    expect((await registry.ensure(record.sid)).urls).toEqual([
      "https://a.test/",
      "https://b.test/",
    ]);
  });

  it("takes no page along to another profile, nor one from a session that is over", async () => {
    const { registry, acquire, sessions } = await fixture();
    const record = await acquire();
    await registry.ensure(record.sid);
    await registry.switchProfileLocked(record.owner, record.sid, "p-0123456789");
    expect((await registry.ensure(record.sid)).urls).toEqual([]);
    const saved = vi.spyOn(sessions, "setWindows");
    await registry.releaseLocked(record.owner, record.sid);
    expect(saved).not.toHaveBeenCalled();
  });

  it("remembers neither a temporary tab nor a panel, nor a tab without an address yet", async () => {
    const { registry, acquire, state } = await fixture();
    state.tabs = [
      { url: "https://a.test/", title: "A", active: false },
      { url: "chrome-extension://claude/sidepanel.html", title: "", active: false, panel: true },
      { url: "https://claude.ai/magic-link#secret", title: "", active: true, temp: true },
      { url: "", title: "", active: false },
      { url: "https://b.test/", title: "B", active: false },
    ];
    const record = await acquire();
    await registry.ensure(record.sid);
    await registry.sleep(record.sid, record);
    expect(record.windows).toEqual({
      urls: ["https://a.test/", "https://b.test/"],
      titles: ["A", "B"],
      active: -1,
    });
    // Only temporary tabs: nothing to reopen, so the session starts as a new one would.
    await registry.ensure(record.sid);
    state.tabs = [
      { url: "https://claude.ai/magic-link#secret", title: "", active: true, temp: true },
    ];
    await registry.sleep(record.sid, record);
    expect(record.windows).toBeUndefined();
  });

  it("releases a session asleep for a day instead of starting it", async () => {
    const { registry, acquire, sessions, advance } = await fixture();
    const record = await acquire();
    await sessions.setSleeping(record, true);
    advance(SESSION_SLEEP_LIMIT_MS - 1);
    expect(await registry.expireSleepingLocked(record)).toBe(false);
    advance(1);
    await expect(registry.ensure(record.sid)).rejects.toMatchObject({ statusCode: 403 });
    expect(sessions.get(record.sid)).toBeUndefined();
  });

  it("runs teardowns one at a time with other lifecycle work", async () => {
    const order: string[] = [];
    const windows = deferred<void>();
    const { registry, acquire } = await fixture({
      closeWindows: async (sid) => {
        order.push(`close ${sid}`);
        await windows.promise;
      },
    });
    const record = await acquire();
    const releasing = registry.releaseDevice(record.owner.split("/")[1]!, () => {});
    const starting = registry.ensure(record.sid).catch((error: { code?: string }) => {
      order.push(`start ${error.code}`);
    });
    await vi.waitFor(() => expect(order).toEqual([`close ${record.sid}`]));
    windows.resolve();
    await releasing;
    await starting;
    expect(order).toEqual([`close ${record.sid}`, "start CLIENT_FORBIDDEN"]);
  });

  /** A registry whose starts go on until they are let go, by session, or are given up. */
  async function slowStarts({ givesUp = false } = {}) {
    const starting = new Map<string, ReturnType<typeof deferred<void>>>();
    const base = await fixture({
      async start(record, start) {
        const gate = deferred<void>();
        starting.set(record.sid, gate);
        await (givesUp ? untilAborted(gate.promise, start.signal) : gate.promise);
        const runtime: FakeRuntime = {
          sid: record.sid,
          account: { id: base.sessions.profileOf(record.sid) },
          urls: [],
          tabs: { list: () => [] },
          stop: vi.fn(async () => {}),
        };
        start.attach(runtime);
        return runtime;
      },
    });
    const begin = async (key: string) => {
      const { sid } = await base.acquire("u/d", key);
      const started = base.registry.ensure(sid);
      await vi.waitFor(() => expect(starting.has(sid)).toBe(true));
      return { sid, started, finish: () => starting.get(sid)!.resolve() };
    };
    return { ...base, starting, begin };
  }

  it("starts browsers side by side, and lets no start hold up a running session", async () => {
    const { registry, begin } = await slowStarts();
    const running = await begin("a");
    running.finish();
    const runtime = await running.started;
    const slow = await begin("b");
    const beside = await begin("c");
    beside.finish();
    await expect(beside.started).resolves.toMatchObject({ sid: beside.sid });
    await expect(registry.ensure(running.sid)).resolves.toBe(runtime);
    slow.finish();
    await slow.started;
  });

  it("gives up the start of a session that ends, and holds up nobody", async () => {
    const { registry, lock, begin, sessions } = await slowStarts({ givesUp: true });
    const { sid, started } = await begin("a");
    const refused = expect(started).rejects.toMatchObject({ code: "CLIENT_CLOSING" });
    const { owner } = sessions.get(sid)!;
    await lock.run(() => registry.releaseLocked(owner, sid));
    await refused;
    expect(registry.isStarted(sid)).toBe(false);
    expect(sessions.get(sid)).toBeUndefined();
  });

  it("starts anew for whoever waits, when the start was given up for a change of the session", async () => {
    const { registry, lock, begin, starting, sessions } = await slowStarts({ givesUp: true });
    const { sid, started } = await begin("a");
    const first = starting.get(sid);
    const { owner } = sessions.get(sid)!;
    await lock.run(() => registry.switchProfileLocked(owner, sid, "p-0123456789"));
    await vi.waitFor(() => expect(starting.get(sid)).not.toBe(first));
    starting.get(sid)!.resolve();
    await expect(started).resolves.toMatchObject({ account: { id: "p-0123456789" } });
  });

  it("ends a session whose browser was about to open its windows once they are there to close", async () => {
    const { registry, begin, events, sessions } = await slowStarts();
    const { sid, started, finish } = await begin("a");
    const releasing = registry.releaseDevice("d", () => {});
    await vi.waitFor(() => expect(events.some((event) => /^disconnect/.test(event))).toBe(true));
    expect(events.some((event) => /^close/.test(event))).toBe(false);
    finish();
    const runtime = await started;
    await releasing;
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(registry.has(sid)).toBe(false);
    expect(sessions.get(sid)).toBeUndefined();
  });

  it("closes the windows a session is still opening, which ends its start", async () => {
    const opened = deferred<void>();
    const { registry, lock, acquire } = await fixture({
      async start(record, start) {
        const stop = vi.fn(async () => opened.reject(new Error("closed while opening")));
        const account = { id: "default" };
        start.attach({ sid: record.sid, account, urls: [], tabs: { list: () => [] }, stop });
        await opened.promise.finally(start.detach);
        throw new Error("never opened");
      },
    });
    const { owner, sid } = await acquire();
    const started = expect(registry.ensure(sid)).rejects.toMatchObject({ code: "CLIENT_CLOSING" });
    await vi.waitFor(() => expect(registry.has(sid)).toBe(true));
    await lock.run(() => registry.releaseLocked(owner, sid));
    await started;
    expect(registry.isStarted(sid)).toBe(false);
  });

  it("gives up the starts at shutdown, and leaves none behind", async () => {
    const { registry, begin, state } = await slowStarts({ givesUp: true });
    const { sid, started } = await begin("a");
    const refused = expect(started).rejects.toMatchObject({ code: "SERVICE_STOPPING" });
    state.stopping = true;
    await registry.stopAll(
      async () => {},
      () => {},
    );
    await refused;
    expect(registry.isStarted(sid)).toBe(false);
  });

  it("closes the browsers at shutdown without waiting for windows, and all of them at once", async () => {
    const { registry, acquire, sessions } = await fixture();
    const [a, b] = [await acquire("u/d", "a"), await acquire("u/d", "b")];
    const runtimes = [await registry.ensure(a.sid), await registry.ensure(b.sid)];
    // Its Chrome does not answer: only that it is killed ends the wait for its windows.
    const killed = deferred<void>();
    runtimes[0]!.stop.mockReturnValue(killed.promise);
    const closeBrowsers = vi.fn(async () => {
      expect(runtimes.map(({ stop }) => stop.mock.calls.length)).toEqual([1, 1]);
      // Whatever cuts the rest short, the tabs are safe.
      expect(sessions.get(a.sid)?.windows?.urls).toHaveLength(2);
      killed.reject(new Error("Target closed"));
      // The other browsers take a moment longer.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const reported: unknown[] = [];
    await registry.stopAll(closeBrowsers, (error) => reported.push(error));
    expect(closeBrowsers).toHaveBeenCalledOnce();
    expect(reported).toEqual([]);
    expect(registry.size).toBe(0);
  });
});
