import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";

import {
  BUSY_PROBE_INTERVAL_MS,
  createIdleReaper,
  MAX_BUSY_OFFLINE_MS,
  OVER_LIMIT_MIN_OFFLINE_MS,
  PAGE_GENERATING_EXPRESSION,
  PRESSURE_MIN_OFFLINE_MS,
  STALLED_GENERATION_MS,
  type BusyState,
  type IdleReaperOptions,
  type IdleSession,
} from "./idle-reaper";

function setup(extra: Partial<IdleReaperOptions> = {}) {
  let at = 0;
  const token = {};
  let records: IdleSession[] = [{ sid: "client-1", token }];
  const online = new Set<string>();
  const busy = vi.fn(async (_sid: string): Promise<BusyState> => false);
  const releases: { sid: string; at: number }[] = [];
  const release = vi.fn(async (sid: string, expected: unknown) => {
    releases.push({ sid, at });
    records = records.filter((record) => record.sid !== sid || record.token !== expected);
  });
  const onError = vi.fn();
  const reaper = createIdleReaper({
    sessions: () => records,
    isOnline: (sid) => online.has(sid),
    isBusy: busy,
    release,
    now: () => at,
    onError,
    ...extra,
  });
  return {
    releases,
    releasedAt: () => releases[0]?.at,
    reaper,
    token,
    online,
    busy,
    release,
    onError,
    time: (value: number) => {
      at = value;
    },
    replace: (next: IdleSession[]) => {
      records = next;
    },
  };
}

describe("idle workspace reaper", () => {
  it("starts persisted offline records at startup and waits the full default grace period", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(59_999);
    await h.reaper.sweep();
    expect(h.busy).not.toHaveBeenCalled();
    h.time(60_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledWith("client-1", h.token);
  });

  it("says why and after how long offline it put a session to sleep", async () => {
    const onReleased = vi.fn();
    const h = setup({ onReleased });
    await h.reaper.sweep();
    h.time(60_000);
    await h.reaper.sweep();
    expect(onReleased).toHaveBeenCalledExactlyOnceWith("client-1", "grace", 60_000);
  });

  it("restarts the grace window after an observed online interval", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(30_000);
    h.online.add("client-1");
    await h.reaper.sweep();
    h.online.clear();
    h.time(60_000);
    await h.reaper.sweep();
    h.time(119_999);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.time(120_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("defers a generating page with no ceiling and restarts the countdown when it ends", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.busy.mockResolvedValue(true);
    // Still writing long after the old 30-minute ceiling.
    for (let at = 60_000; at <= 2 * 60 * 60_000; at += 60_000) {
      h.time(at);
      await h.reaper.sweep();
    }
    expect(h.release).not.toHaveBeenCalled();
    h.busy.mockResolvedValue(false);
    h.time(2 * 60 * 60_000 + 30_000);
    await h.reaper.sweep();
    // Done at 2 h: the full grace starts from the last time it was seen writing.
    h.time(2 * 60 * 60_000 + 59_999);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.time(2 * 60 * 60_000 + 60_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("counts a reply that ended during the grace period from its end", async () => {
    const h = setup({ graceMs: 10 * 60_000 });
    await h.reaper.sweep();
    h.busy.mockResolvedValue({ activity: "a" });
    h.time(BUSY_PROBE_INTERVAL_MS);
    await h.reaper.sweep();
    h.busy.mockResolvedValue({ activity: "b" });
    h.time(5 * 60_000);
    await h.reaper.sweep();
    h.busy.mockResolvedValue(false);
    h.time(10 * 60_000);
    await h.reaper.sweep();
    h.time(15 * 60_000 - 1);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.time(15 * 60_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("only asks an offline page about once a minute during its grace period", async () => {
    const h = setup({ graceMs: 10 * 60_000 });
    await h.reaper.sweep();
    for (let at = 3_000; at < BUSY_PROBE_INTERVAL_MS; at += 3_000) {
      h.time(at);
      await h.reaper.sweep();
    }
    expect(h.busy).not.toHaveBeenCalled();
    h.time(BUSY_PROBE_INTERVAL_MS);
    await h.reaper.sweep();
    expect(h.busy).toHaveBeenCalledOnce();
  });

  it("treats a page whose DOM stopped changing as stuck, counting idle from its last change", async () => {
    const h = setup({ graceMs: 30 * 60_000 });
    await h.reaper.sweep();
    h.busy.mockResolvedValue({ activity: "same" });
    for (let at = 60_000; at <= 60 * 60_000; at += 60_000) {
      h.time(at);
      await h.reaper.sweep();
    }
    // Unchanged since 1 min: stuck from 11 min, released 30 min after its last change.
    expect(h.release).toHaveBeenCalledOnce();
    expect(STALLED_GENERATION_MS).toBe(10 * 60_000);
    const released = h.releasedAt();
    expect(released).toBeGreaterThanOrEqual(31 * 60_000);
    expect(released).toBeLessThanOrEqual(32 * 60_000);
  });

  it("keeps a page whose DOM keeps changing while it writes", async () => {
    const h = setup({ graceMs: 30 * 60_000 });
    await h.reaper.sweep();
    let n = 0;
    h.busy.mockImplementation(async () => ({ activity: String(n++) }));
    for (let at = 60_000; at <= 3 * 60 * 60_000; at += 60_000) {
      h.time(at);
      await h.reaper.sweep();
    }
    expect(h.release).not.toHaveBeenCalled();
  });

  it("releases a page that never stops looking busy at the absolute safety limit", async () => {
    const h = setup();
    let n = 0;
    h.busy.mockImplementation(async () => ({ activity: String(n++) }));
    await h.reaper.sweep();
    expect(MAX_BUSY_OFFLINE_MS).toBe(6 * 60 * 60_000);
    h.time(MAX_BUSY_OFFLINE_MS - 1);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    const checks = h.busy.mock.calls.length;
    h.time(MAX_BUSY_OFFLINE_MS);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
    // Past the limit nobody needs to ask the page.
    expect(h.busy.mock.calls.length).toBe(checks);
  });

  it("holds a busy page without a fingerprint (an authorization) until the safety limit", async () => {
    const h = setup();
    h.busy.mockResolvedValue(true);
    await h.reaper.sweep();
    for (let at = 60_000; at < MAX_BUSY_OFFLINE_MS; at += 30 * 60_000) {
      h.time(at);
      await h.reaper.sweep();
    }
    expect(h.release).not.toHaveBeenCalled();
    h.time(MAX_BUSY_OFFLINE_MS);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("never cuts a configured grace period short with the busy limit", async () => {
    let at = 0;
    const release = vi.fn(async () => undefined);
    let n = 0;
    const reaper = createIdleReaper({
      sessions: () => [{ sid: "s", token: 1 }],
      isOnline: () => false,
      isBusy: async () => ({ activity: String(n++) }),
      release,
      now: () => at,
      graceMs: 2 * MAX_BUSY_OFFLINE_MS,
    });
    await reaper.sweep();
    at = 2 * MAX_BUSY_OFFLINE_MS - 1;
    await reaper.sweep();
    expect(release).not.toHaveBeenCalled();
    at = 2 * MAX_BUSY_OFFLINE_MS;
    await reaper.sweep();
    expect(release).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping sweeps and does not run duplicate releases", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(60_000);
    let finish!: (busy: boolean) => void;
    h.busy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const first = h.reaper.sweep();
    const second = h.reaper.sweep();
    expect(first).toBe(second);
    expect(h.busy).toHaveBeenCalledOnce();
    finish(false);
    await Promise.all([first, second]);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("invalidates an awaited busy check on touch even if the reconnect already went offline again", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(60_000);
    let finish!: (busy: boolean) => void;
    h.busy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = h.reaper.sweep();
    h.reaper.touch("client-1");
    finish(false);
    await pending;
    expect(h.release).not.toHaveBeenCalled();
    await h.reaper.sweep();
    h.time(119_999);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.time(120_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it("never releases a replacement owner after awaiting a check for the old record token", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(60_000);
    let finish!: (busy: boolean) => void;
    h.busy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = h.reaper.sweep();
    const replacement = {};
    h.replace([{ sid: "client-1", token: replacement }]);
    finish(false);
    await pending;
    expect(h.release).not.toHaveBeenCalled();
    await h.reaper.sweep();
    h.time(120_000);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledWith("client-1", replacement);
  });

  it("rechecks online state after a busy check and keeps failed releases eligible for retry", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(60_000);
    h.busy.mockImplementationOnce(async () => {
      h.online.add("client-1");
      return false;
    });
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.online.clear();
    await h.reaper.sweep();
    h.time(120_000);
    const failure = new Error("close temporarily failed");
    h.release.mockRejectedValueOnce(failure);
    await h.reaper.sweep();
    expect(h.onError).toHaveBeenCalledWith(failure);
    h.time(120_001);
    await h.reaper.sweep();
    expect(h.release).toHaveBeenCalledTimes(2);
  });

  it("retains an eligible record after a failed busy check and cancels pending work on dispose", async () => {
    const h = setup();
    await h.reaper.sweep();
    h.time(60_000);
    const failure = new Error("renderer unavailable");
    h.busy.mockRejectedValueOnce(failure);
    await h.reaper.sweep();
    expect(h.onError).toHaveBeenCalledWith(failure);
    let finish!: (busy: boolean) => void;
    h.busy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = h.reaper.sweep();
    h.reaper.dispose();
    finish(false);
    await pending;
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
  });
});

describe("offline sessions kept per user", () => {
  function users(keep: Record<string, number>) {
    let at = 0;
    let records: IdleSession[] = [];
    const online = new Set<string>();
    const busy = new Set<string>();
    const isBusy = vi.fn(async (sid: string): Promise<BusyState> => busy.has(sid));
    const release = vi.fn(async (sid: string) => {
      records = records.filter((record) => record.sid !== sid);
    });
    const reaper = createIdleReaper({
      sessions: () => records,
      isOnline: (sid) => online.has(sid),
      isBusy,
      release,
      keepOffline: (user) => keep[user] ?? 3,
      now: () => at,
      graceMs: 60 * 60_000,
    });
    return {
      reaper,
      online,
      busy,
      isBusy,
      release,
      released: () => release.mock.calls.map(([sid]) => sid),
      time: (value: number) => {
        at = value;
      },
      /** Adds a session for `user`, offline from the next sweep unless marked online. */
      add: (sid: string, user: string) => {
        records = [...records, { sid, token: sid, user }];
      },
    };
  }
  /** Each session in turn goes offline one minute after the previous one. */
  async function staggered(h: ReturnType<typeof users>, sids: string[], user = "u") {
    for (const sid of sids) {
      h.online.add(sid);
      h.add(sid, user);
    }
    await h.reaper.sweep();
    let at = 0;
    for (const sid of sids) {
      h.online.delete(sid);
      await h.reaper.sweep();
      at += 60_000;
      h.time(at);
    }
  }

  it("sleeps the longest idle offline session once a user has more than they keep", async () => {
    const h = users({ u: 2 });
    await staggered(h, ["a", "b", "c", "d"]);
    h.time(10 * 60_000);
    await h.reaper.sweep();
    expect(h.released()).toEqual(["a", "b"]);
    // Within their number, the rest keep their grace period.
    await h.reaper.sweep();
    expect(h.released()).toEqual(["a", "b"]);
  });

  it("never sleeps an online session or one writing a reply; the next longest idle goes instead", async () => {
    const h = users({ u: 1 });
    h.busy.add("a");
    h.online.add("x");
    h.add("x", "u");
    await staggered(h, ["a", "b", "c"]);
    h.time(10 * 60_000);
    await h.reaper.sweep();
    // a is writing, the longest idle, and counts; x is online and does not.
    expect(h.released()).toEqual(["b", "c"]);
    h.time(30 * 60_000);
    await h.reaper.sweep();
    expect(h.released()).toEqual(["b", "c"]);
  });

  it("counts each user apart and takes a per-user number of zero", async () => {
    const h = users({ zero: 0 });
    await staggered(h, ["a", "b", "c"], "u");
    h.add("z", "zero");
    await h.reaper.sweep();
    h.time(3 * 60_000 + OVER_LIMIT_MIN_OFFLINE_MS - 1);
    await h.reaper.sweep();
    expect(h.released()).toEqual([]);
    h.time(3 * 60_000 + OVER_LIMIT_MIN_OFFLINE_MS);
    await h.reaper.sweep();
    expect(h.released()).toEqual(["z"]);
  });

  it("does not sleep a session that just went offline, even over the number", async () => {
    const h = users({ u: 0 });
    h.add("a", "u");
    await h.reaper.sweep();
    h.time(OVER_LIMIT_MIN_OFFLINE_MS - 1);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.time(OVER_LIMIT_MIN_OFFLINE_MS);
    await h.reaper.sweep();
    expect(h.released()).toEqual(["a"]);
  });

  it("under memory pressure sleeps one longest idle offline session that is not writing", async () => {
    const h = users({});
    await staggered(h, ["a", "b", "c"]);
    h.busy.add("a");
    h.reaper.pressure();
    h.time(PRESSURE_MIN_OFFLINE_MS - 1);
    await h.reaper.sweep();
    // Nobody offline long enough yet: the request lapses.
    expect(h.release).not.toHaveBeenCalled();
    h.time(PRESSURE_MIN_OFFLINE_MS + 3 * 60_000);
    await h.reaper.sweep();
    expect(h.release).not.toHaveBeenCalled();
    h.reaper.pressure();
    await h.reaper.sweep();
    expect(h.released()).toEqual(["b"]);
    await h.reaper.sweep();
    expect(h.released()).toEqual(["b"]);
  });
});

describe("PAGE_GENERATING_EXPRESSION", () => {
  const button = {
    getClientRects: () => [{}],
    getAttribute: (name: string) => (name === "aria-label" ? "Stop response" : null),
  };
  const generating = (
    pathname: string,
    buttons: unknown[] = [button],
    hostname = "claude.ai",
    page = { elements: 40, text: "Hello" },
  ) =>
    vm.runInNewContext(PAGE_GENERATING_EXPRESSION, {
      location: { pathname, hostname },
      document: {
        querySelectorAll: () => buttons,
        getElementsByTagName: () => ({ length: page.elements }),
        body: { textContent: page.text },
      },
    }) as string | false;

  it("holds a page writing a reply but not a Claude Code page", () => {
    expect(generating("/chat/abc")).toBe("40:5");
    expect(generating("/chat/abc", [])).toBe(false);
    expect(generating("/code")).toBe(false);
    expect(generating("/code/session_abc")).toBe(false);
    expect(generating("/codex")).toBe("40:5");
  });

  it("fingerprints the page so a reply that streams in can be told from a stuck one", () => {
    const before = generating("/chat/abc", [button], "claude.ai", { elements: 40, text: "Hel" });
    const after = generating("/chat/abc", [button], "claude.ai", { elements: 40, text: "Hello" });
    expect(before).not.toBe(after);
    expect(generating("/chat/abc", [button], "claude.ai", { elements: 41, text: "Hel" })).not.toBe(
      before,
    );
  });

  it("looks only at claude.ai, where a stop button means a reply in progress", () => {
    expect(generating("/chat/abc", [button], "www.claude.ai")).toBeTruthy();
    // A video site's stop button, or a lookalike host, is no reason to keep a workspace.
    expect(generating("/watch", [button], "video.example")).toBe(false);
    expect(generating("/chat/abc", [button], "notclaude.ai")).toBe(false);
    expect(generating("/chat/abc", [button], "claude.ai.example")).toBe(false);
  });
});
