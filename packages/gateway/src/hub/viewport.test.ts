import { EventType, type Down } from "@mirror/protocol";
import { describe, expect, it, vi } from "vitest";
import { createViewportAgreement, ViewportInputGate, type ViewportHub } from "./viewport";

function snapshot(epoch: number, reason: Extract<Down, { t: "snapshot" }>["reason"]) {
  return { tab: "t1", epoch, reason };
}

describe("ViewportInputGate", () => {
  it("locks input only for viewport epochs, not routine trim or navigation epochs", () => {
    const gate = new ViewportInputGate();

    gate.noteSnapshot(snapshot(2, "viewport"));
    expect(gate.allowsInput("driver", "t1")).toBe(false);
    gate.acknowledge("driver", "t1", 2);
    expect(gate.allowsInput("driver", "t1")).toBe(true);

    gate.noteSnapshot(snapshot(3, "resync"));
    gate.acknowledge("driver", "t1", 3);
    gate.noteSnapshot(snapshot(4, "nav"));
    gate.noteSnapshot(snapshot(4, "resync"));
    expect(gate.allowsInput("driver", "t1")).toBe(true);

    gate.noteSnapshot(snapshot(5, "viewport"));
    expect(gate.allowsInput("driver", "t1")).toBe(false);
    gate.acknowledge("driver", "t1", 5);
    expect(gate.allowsInput("driver", "t1")).toBe(true);
  });

  it("tracks acknowledgements independently per viewer and tab", () => {
    const gate = new ViewportInputGate();
    gate.noteSnapshot({ tab: "t1", epoch: 7, reason: "viewport" });
    gate.noteSnapshot({ tab: "t2", epoch: 3, reason: "viewport" });
    gate.acknowledge("a", "t1", 7);

    expect(gate.allowsInput("a", "t1")).toBe(true);
    expect(gate.allowsInput("a", "t2")).toBe(false);
    expect(gate.allowsInput("b", "t1")).toBe(false);

    gate.removeViewer("a");
    expect(gate.allowsInput("a", "t1")).toBe(false);
  });

  it("treats a reconnected socket as a new unacknowledged viewer", () => {
    const gate = new ViewportInputGate();
    gate.noteSnapshot({ tab: "t1", epoch: 12, reason: "viewport" });
    expect(gate.acknowledge("socket-before-drop", "t1", 12)).toBe(true);
    expect(gate.allowsInput("socket-before-drop", "t1")).toBe(true);

    gate.removeViewer("socket-before-drop");
    expect(gate.allowsInput("socket-after-reconnect", "t1")).toBe(false);
    gate.beginViewportChange("t1");
    expect(gate.acknowledge("socket-after-reconnect", "t1", 12)).toBe(false);
    gate.noteSnapshot({ tab: "t1", epoch: 13, reason: "viewport" });
    expect(gate.acknowledge("socket-after-reconnect", "t1", 13)).toBe(true);
    expect(gate.allowsInput("socket-after-reconnect", "t1")).toBe(true);
  });

  it("locks immediately when a viewport transition begins", () => {
    const gate = new ViewportInputGate();
    expect(gate.allowsInput("driver", "t1")).toBe(false);
    gate.beginViewportChange("t1");
    expect(gate.allowsInput("driver", "t1")).toBe(false);
    expect(gate.acknowledge("driver", "t1", 1)).toBe(false);
    gate.noteSnapshot(snapshot(1, "viewport"));
    expect(gate.allowsInput("driver", "t1")).toBe(false);
    expect(gate.acknowledge("driver", "t1", 1)).toBe(true);
    expect(gate.allowsInput("driver", "t1")).toBe(true);
  });
});

describe("ViewportAgreement", () => {
  it("stops waiting for the snapshot of a tab that has closed", async () => {
    vi.useFakeTimers();
    const hub: ViewportHub = { viewport: null, requestSnapshot: () => undefined };
    let open = true;
    const agreement = createViewportAgreement({
      send: async () => ({}),
      sessionFor: () => (open ? "session-1" : undefined),
      hubFor: () => (open ? hub : undefined),
      isDriver: () => true,
      debounceMs: 5,
      snapshotRetryMs: 50,
    });
    try {
      agreement.handle("driver", { t: "view", tab: "t1", w: 800, h: 600, dpr: 1 });
      await vi.advanceTimersByTimeAsync(10);
      expect(vi.getTimerCount()).toBe(1);
      open = false;
      await vi.advanceTimersByTimeAsync(100);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      agreement.dispose();
      vi.useRealTimers();
    }
  });

  it("gives the page its size after a screenshot, which ends with the size it began with", async () => {
    vi.useFakeTimers();
    let taken = () => {};
    const pixelShot = new Promise<void>((resolve) => (taken = resolve));
    const hub: ViewportHub = { viewport: null, requestSnapshot: () => undefined, pixelShot };
    const send = vi.fn(async () => ({}));
    const agreement = createViewportAgreement({
      send,
      sessionFor: () => "session-1",
      hubFor: () => hub,
      isDriver: () => true,
      debounceMs: 5,
    });
    try {
      agreement.handle("driver", { t: "view", tab: "t1", w: 800, h: 600, dpr: 1 });
      await vi.advanceTimersByTimeAsync(100);
      expect(send).not.toHaveBeenCalled();
      taken();
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      agreement.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["viewport", "nav", "resync"] as const)(
    "recovers an old-size snapshot with matching %s geometry",
    async (reason) => {
      vi.useFakeTimers();
      let agreement: ReturnType<typeof createViewportAgreement> | undefined;
      try {
        const recordedSnapshot = (epoch: number, width: number) => ({
          ...snapshot(epoch, "viewport"),
          data: [
            {
              type: EventType.Meta as const,
              timestamp: 1,
              data: { href: "about:blank", width, height: 911 },
            },
          ],
        });
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = {
          viewport: null,
          requestSnapshot,
          // The hub's cache is not the snapshot that the viewer is about to apply.
          hasGeometry: () => true,
        };
        agreement = createViewportAgreement({
          send: async () => ({}),
          sessionFor: () => "session-1",
          hubFor: () => hub,
          isDriver: () => true,
          debounceMs: 5,
          snapshotRetryMs: 50,
        });

        agreement.handle("driver", { t: "view", tab: "t1", w: 1360, h: 911, dpr: 1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(requestSnapshot).toHaveBeenCalledTimes(1);
        agreement.noteSnapshot(recordedSnapshot(1, 1050));
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 1 })).toBe(false);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);

        await vi.advanceTimersByTimeAsync(5);
        expect(requestSnapshot).toHaveBeenCalledTimes(2);
        agreement.noteSnapshot(recordedSnapshot(2, 1050));
        // A persistently mismatched page falls back to normal retries, rather than a tight loop.
        await vi.advanceTimersByTimeAsync(49);
        expect(requestSnapshot).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(requestSnapshot).toHaveBeenCalledTimes(3);

        expect(agreement.noteSnapshot({ ...recordedSnapshot(3, 1360), reason })).toBe("viewport");
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(true);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        await vi.advanceTimersByTimeAsync(100);
        expect(requestSnapshot).toHaveBeenCalledTimes(3);
      } finally {
        agreement?.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(["resolve", "reject"] as const)(
    "replaces a hung negotiation after reset and ignores its late %s",
    async (outcome) => {
      vi.useFakeTimers();
      let agreement: ReturnType<typeof createViewportAgreement> | undefined;
      try {
        let resolveOld!: (value: unknown) => void;
        let rejectOld!: (error: Error) => void;
        const oldOverride = new Promise<unknown>((resolve, reject) => {
          resolveOld = resolve;
          rejectOld = reject;
        });
        const widths: number[] = [];
        const hub: ViewportHub = { viewport: null, requestSnapshot: vi.fn() };
        agreement = createViewportAgreement({
          send: async (_sessionId, _method, params) => {
            widths.push(params?.width as number);
            return widths.length === 1 ? oldOverride : {};
          },
          sessionFor: () => "session-1",
          hubFor: () => hub,
          isDriver: () => true,
          debounceMs: 5,
          snapshotRetryMs: 20,
        });

        agreement.handle("driver", { t: "view", tab: "t1", w: 600, h: 400, dpr: 1 });
        await vi.advanceTimersByTimeAsync(5);
        expect(widths).toEqual([600]);
        expect(hub.requestSnapshot).not.toHaveBeenCalled();

        agreement.resetTab("t1");
        agreement.noteSnapshot(snapshot(2, "viewport"));
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 2 })).toBe(false);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
        agreement.handle("driver", { t: "view", tab: "t1", w: 900, h: 700, dpr: 2 });
        await vi.advanceTimersByTimeAsync(5);
        expect(widths).toEqual([600, 900]);
        expect(hub.viewport).toEqual({ w: 900, h: 700, dpr: 2 });
        expect(hub.requestSnapshot).toHaveBeenCalledTimes(1);
        agreement.noteSnapshot(snapshot(3, "viewport"));
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(true);

        if (outcome === "resolve") resolveOld({});
        else rejectOld(new Error("dead renderer command rejected late"));
        await vi.advanceTimersByTimeAsync(50);
        expect(widths).toEqual([600, 900]);
        expect(hub.viewport).toEqual({ w: 900, h: 700, dpr: 2 });
        expect(hub.requestSnapshot).toHaveBeenCalledTimes(1);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      } finally {
        agreement?.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("cancels pending viewport debounce and snapshot retries on reset", async () => {
    vi.useFakeTimers();
    let agreement: ReturnType<typeof createViewportAgreement> | undefined;
    try {
      const send = vi.fn(async () => ({}));
      const hub: ViewportHub = { viewport: null, requestSnapshot: vi.fn() };
      agreement = createViewportAgreement({
        send,
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: () => true,
        debounceMs: 5,
        snapshotRetryMs: 20,
      });
      agreement.handle("driver", { t: "view", tab: "t1", w: 600, h: 400, dpr: 1 });
      agreement.resetTab("t1");
      await vi.advanceTimersByTimeAsync(50);
      expect(send).not.toHaveBeenCalled();

      agreement.handle("driver", { t: "view", tab: "t1", w: 900, h: 700, dpr: 1 });
      await vi.advanceTimersByTimeAsync(5);
      expect(hub.requestSnapshot).toHaveBeenCalledTimes(1);
      agreement.resetTab("t1");
      await vi.advanceTimersByTimeAsync(50);
      expect(send).toHaveBeenCalledTimes(1);
      expect(hub.requestSnapshot).toHaveBeenCalledTimes(1);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
    } finally {
      agreement?.dispose();
      vi.useRealTimers();
    }
  });

  it("debounces the driver's latest metrics, forces a snapshot, and gates until ack", async () => {
    vi.useFakeTimers();
    try {
      const calls: { method: string; params?: Record<string, unknown> }[] = [];
      const reasons: string[] = [];
      const hub: ViewportHub = {
        viewport: null,
        requestSnapshot: (reason) => reasons.push(reason),
      };
      const agreement = createViewportAgreement({
        send: async (_sessionId, method, params) => {
          calls.push({ method, params });
          return {};
        },
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: (viewerId) => viewerId === "driver",
      });

      expect(agreement.handle("follower", { t: "view", tab: "t1", w: 500, h: 400, dpr: 1 })).toBe(
        false,
      );
      // A lone request applies at once; the debounce below covers the burst that follows it.
      agreement.handle("driver", { t: "view", tab: "t1", w: 600, h: 450, dpr: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      agreement.noteSnapshot({ tab: "t1", epoch: 1, reason: "viewport" });
      calls.length = 0;
      reasons.length = 0;

      expect(agreement.handle("driver", { t: "view", tab: "t1", w: 700, h: 500, dpr: 1 })).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(200);
      agreement.handle("driver", { t: "view", tab: "t1", w: 800, h: 600, dpr: 2 });
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
      await vi.advanceTimersByTimeAsync(299);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      expect(calls).toEqual([
        {
          method: "Emulation.setDeviceMetricsOverride",
          params: {
            width: 800,
            height: 600,
            deviceScaleFactor: 2,
            mobile: false,
            screenWidth: 1920,
            screenHeight: 1080,
            positionX: 0,
            positionY: 0,
          },
        },
      ]);
      expect(hub.viewport).toEqual({ w: 800, h: 600, dpr: 2 });
      expect(agreement.viewportFor("t1")).toEqual({ w: 800, h: 600, dpr: 2 });
      expect(reasons).toEqual(["viewport"]);
      expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 7 })).toBe(false);

      agreement.noteSnapshot({ tab: "t1", epoch: 7, reason: "viewport" });
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
      expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 7 })).toBe(true);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);

      agreement.noteSnapshot({ tab: "t1", epoch: 8, reason: "resync" });
      agreement.noteSnapshot({ tab: "t1", epoch: 9, reason: "nav" });
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      agreement.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not unlock an obsolete viewport epoch when a newer resize is pending", async () => {
    vi.useFakeTimers();
    try {
      const appliedWidths: number[] = [];
      const hub: ViewportHub = { viewport: null, requestSnapshot: vi.fn() };
      const agreement = createViewportAgreement({
        send: async (_sessionId, _method, params) => {
          appliedWidths.push(params?.width as number);
          return {};
        },
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: () => true,
        debounceMs: 10,
      });

      agreement.handle("driver", { t: "view", tab: "t1", w: 600, h: 400, dpr: 1 });
      await vi.advanceTimersByTimeAsync(10);
      expect(appliedWidths).toEqual([600]);

      agreement.handle("driver", { t: "view", tab: "t1", w: 900, h: 700, dpr: 1.5 });
      await vi.advanceTimersByTimeAsync(10);
      expect(appliedWidths).toEqual([600]);
      agreement.noteSnapshot({ tab: "t1", epoch: 3, reason: "viewport" });
      expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(false);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);

      await vi.advanceTimersByTimeAsync(0);
      expect(appliedWidths).toEqual([600, 900]);
      agreement.noteSnapshot({ tab: "t1", epoch: 4, reason: "viewport" });
      expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 4 })).toBe(true);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      agreement.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a missing viewport snapshot without reopening input", async () => {
    vi.useFakeTimers();
    try {
      const hub: ViewportHub = { viewport: null, requestSnapshot: vi.fn() };
      const agreement = createViewportAgreement({
        send: async () => ({}),
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: () => true,
        debounceMs: 5,
        snapshotRetryMs: 20,
      });
      agreement.handle("driver", { t: "view", tab: "t1", w: 640, h: 480, dpr: 1 });
      await vi.advanceTimersByTimeAsync(5);
      expect(hub.requestSnapshot).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20);
      expect(hub.requestSnapshot).toHaveBeenCalledTimes(2);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
      agreement.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects invalid metrics before locking or touching CDP", async () => {
    const send = vi.fn(async () => ({}));
    const agreement = createViewportAgreement({
      send,
      sessionFor: () => "session-1",
      hubFor: () => ({ viewport: null, requestSnapshot: vi.fn() }),
      isDriver: () => true,
    });
    expect(agreement.handle("driver", { t: "view", tab: "t1", w: 0, h: 600, dpr: 1 })).toBe(false);
    expect(
      agreement.handle("driver", { t: "view", tab: "t1", w: 800, h: 600, dpr: Infinity }),
    ).toBe(false);
    expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
    expect(send).not.toHaveBeenCalled();
    agreement.dispose();
  });

  describe("unchanged geometry", () => {
    const setup = (hub: ViewportHub) => {
      const send = vi.fn(async () => ({}));
      const confirmViewport = vi.fn();
      const agreement = createViewportAgreement({
        send,
        sessionFor: () => "session",
        hubFor: () => hub,
        isDriver: () => true,
        confirmViewport,
      });
      return { send, confirmViewport, agreement };
    };
    const view = { t: "view", tab: "tab", w: 1360, h: 900, dpr: 1 } as const;

    it("confirms a current snapshot without a device override or a new snapshot", async () => {
      const requestSnapshot = vi.fn();
      const { send, confirmViewport, agreement } = setup({
        viewport: { w: 1360, h: 900, dpr: 1 },
        epoch: 7,
        requestSnapshot,
        hasGeometry: () => true,
      });
      expect(agreement.handle("viewer", view)).toBe(true);
      expect(confirmViewport).toHaveBeenCalledWith("viewer", "tab", { w: 1360, h: 900 });
      expect(agreement.gate.allowsInput("viewer", "tab")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(send).not.toHaveBeenCalled();
      expect(requestSnapshot).not.toHaveBeenCalled();
      agreement.dispose();
    });

    it("negotiates as usual when the geometry changed", async () => {
      const requestSnapshot = vi.fn();
      const { send, confirmViewport, agreement } = setup({
        viewport: { w: 800, h: 600, dpr: 1 },
        requestSnapshot,
        hasGeometry: () => true,
      });
      agreement.handle("viewer", view);
      expect(confirmViewport).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(send).toHaveBeenCalledOnce();
      expect(requestSnapshot).toHaveBeenCalledWith("viewport");
      agreement.dispose();
    });
  });

  it("keeps the arrangement under way when the same size is asked for again", async () => {
    vi.useFakeTimers();
    try {
      const requestSnapshot = vi.fn();
      const agreement = createViewportAgreement({
        send: async () => ({}),
        sessionFor: () => "session-1",
        hubFor: () => ({ viewport: null, requestSnapshot }),
        isDriver: () => true,
      });
      const view = { t: "view", tab: "t1", w: 800, h: 600, dpr: 1 } as const;
      agreement.handle("driver", view);
      await vi.advanceTimersByTimeAsync(1);
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      // Back on the tab, or back on the line, before its snapshot came.
      agreement.handle("again", view);
      expect(agreement.gate.allowsInput("again", "t1")).toBe(false);
      agreement.noteSnapshot(snapshot(3, "viewport"));
      expect(agreement.handle("again", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(agreement.gate.allowsInput("again", "t1")).toBe(true);
      expect(requestSnapshot).toHaveBeenCalledTimes(1);
      agreement.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a tab that opens at its viewer's size", () => {
    const size = { w: 1000, h: 700, dpr: 1 };
    const view = { t: "view", tab: "t1", ...size } as const;
    /** A tab whose page runs once `runs` is called, and takes any size it is given at once. */
    function opening() {
      let runs!: () => void;
      const running = new Promise<void>((resolve) => (runs = resolve));
      const page = { snapshot: false, loading: false };
      const send = vi.fn(async () => ({}));
      const requestSnapshot = vi.fn();
      const confirmViewport = vi.fn();
      const hub: ViewportHub = {
        viewport: null,
        epoch: 4,
        requestSnapshot,
        followsGeometry: () => page.snapshot,
        hasGeometry: (w, h) => page.snapshot && w === size.w && h === size.h,
        awaitsDocument: () => page.loading,
      };
      const agreement = createViewportAgreement({
        send,
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: (viewer) => viewer === "driver",
        pageSize: () => running.then(() => size),
        confirmViewport,
      });
      return { agreement, page, runs, send, requestSnapshot, confirmViewport };
    }

    it("has it once its page runs, and confirms it to the viewer who then asks", async () => {
      const { agreement, page, runs, send, confirmViewport } = opening();
      agreement.expect("t1", size);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(send).not.toHaveBeenCalled();
      page.snapshot = true;
      runs();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(agreement.viewportFor("t1")).toEqual(size));
      await new Promise((resolve) => setTimeout(resolve, 5));
      // Nobody has asked for it yet, and nobody is told.
      expect(confirmViewport).not.toHaveBeenCalled();
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
      agreement.handle("driver", view);
      expect(confirmViewport).toHaveBeenCalledWith("driver", "t1", { w: 1000, h: 700 });
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      agreement.dispose();
    });

    it("settles with the first snapshot of a page that is still loading, asking it nothing", async () => {
      const { agreement, page, runs, send, requestSnapshot } = opening();
      agreement.expect("t1", size);
      page.snapshot = true;
      runs();
      await vi.waitFor(() => expect(agreement.viewportFor("t1")).toEqual(size));
      await new Promise((resolve) => setTimeout(resolve, 5));
      // The site has answered: the tab's own document has begun, and has shown nothing yet.
      Object.assign(page, { snapshot: false, loading: true });
      agreement.handle("driver", view);
      expect(send).toHaveBeenCalledTimes(1);
      expect(requestSnapshot).toHaveBeenCalledExactlyOnceWith("viewport");
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
      Object.assign(page, { snapshot: true, loading: false });
      agreement.noteSnapshot(snapshot(5, "viewport"));
      expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 5 })).toBe(true);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      agreement.dispose();
    });

    it("gives way to a viewer who asked before its page ran", async () => {
      const { agreement, runs, send } = opening();
      agreement.expect("t1", { w: 500, h: 400, dpr: 2 });
      agreement.handle("driver", view);
      runs();
      await vi.waitFor(() => expect(agreement.viewportFor("t1")).toEqual(size));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(send).toHaveBeenCalledTimes(1);
      agreement.dispose();
    });
  });

  describe("a hub that follows the page's size", () => {
    const resize = async (recorded: boolean) => {
      vi.useFakeTimers();
      try {
        const requestSnapshot = vi.fn();
        const confirmViewport = vi.fn();
        let shown = { w: 1280, h: 720 };
        const hub: ViewportHub = {
          viewport: { w: 1280, h: 720, dpr: 1 },
          epoch: 4,
          requestSnapshot,
          followsGeometry: () => true,
          hasGeometry: (w, h) => shown.w === w && shown.h === h,
        };
        const agreement = createViewportAgreement({
          send: async () => {
            if (recorded) setTimeout(() => (shown = { w: 1000, h: 700 }), 60);
            return {};
          },
          sessionFor: () => "session-1",
          hubFor: () => hub,
          isDriver: () => true,
          confirmViewport,
        });
        agreement.handle("driver", { t: "view", tab: "t1", w: 1000, h: 700, dpr: 1 });
        await vi.advanceTimersByTimeAsync(40);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
        expect(confirmViewport).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        agreement.dispose();
        return { agreement, requestSnapshot, confirmViewport };
      } finally {
        vi.useRealTimers();
      }
    };

    it("agrees once the recorder reported the new size, without a snapshot", async () => {
      const { agreement, requestSnapshot, confirmViewport } = await resize(true);
      expect(requestSnapshot).not.toHaveBeenCalled();
      expect(confirmViewport).toHaveBeenCalledWith("driver", "t1", { w: 1000, h: 700 });
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
    });

    it("asks for a snapshot when the recorder does not report it", async () => {
      const { agreement, requestSnapshot, confirmViewport } = await resize(false);
      expect(requestSnapshot).toHaveBeenCalledWith("viewport");
      expect(confirmViewport).not.toHaveBeenCalled();
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
    });
  });

  it("lets the driver go on typing while only the height changes", async () => {
    vi.useFakeTimers();
    let shown = { w: 1280, h: 715 };
    const hub: ViewportHub = {
      viewport: { ...shown, dpr: 1 },
      epoch: 4,
      requestSnapshot: () => undefined,
      followsGeometry: () => true,
      hasGeometry: (w, h) => shown.w === w && shown.h === h,
    };
    const agreement = createViewportAgreement({
      send: async () => ({}),
      sessionFor: () => "session-1",
      hubFor: () => hub,
      isDriver: () => true,
      confirmViewport: () => undefined,
    });
    const asks = async (w: number, h: number) => {
      agreement.handle("driver", { t: "view", tab: "t1", w, h, dpr: 1 });
      const allowed = agreement.gate.allowsInput("driver", "t1");
      shown = { w, h };
      await vi.advanceTimersByTimeAsync(1_000);
      expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
      return allowed;
    };
    try {
      // Not before there has been any agreement.
      expect(await asks(1280, 800)).toBe(false);
      expect(await asks(1280, 715)).toBe(true);
      expect(await asks(1280, 800)).toBe(true);
      // Another width breaks the lines anew.
      expect(await asks(1000, 800)).toBe(false);
    } finally {
      agreement.dispose();
      vi.useRealTimers();
    }
  });

  describe("native desktop viewport", () => {
    it("clears device metrics override before resizing the native window", async () => {
      vi.useFakeTimers();
      try {
        const order: string[] = [];
        const hub: ViewportHub = { viewport: null, requestSnapshot: vi.fn() };
        const agreement = createViewportAgreement({
          send: async (_sessionId, method) => {
            order.push(method);
            return {};
          },
          resizeWindow: async (_tabId, width, height) => {
            order.push(`resizeWindow:${width}x${height}`);
          },
          sessionFor: () => "session-1",
          hubFor: () => hub,
          isDriver: () => true,
          nativeScreen: true,
          screen: { width: 2560, height: 1440 },
          debounceMs: 5,
          snapshotRetryMs: 50,
        });

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual(["Emulation.clearDeviceMetricsOverride", "resizeWindow:1200x800"]);
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives a page its size again when something else changed it, and only then", async () => {
      vi.useFakeTimers();
      let shown = { w: 1920, h: 1000 };
      const resizeWindow = vi.fn(async (_tab: string, w: number, h: number) => {
        shown = { w, h };
      });
      const hub: ViewportHub = {
        viewport: null,
        epoch: 7,
        requestSnapshot: vi.fn(),
        hasGeometry: () => true,
        followsGeometry: () => true,
      };
      const agreement = createViewportAgreement({
        send: async () => ({}),
        resizeWindow,
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: () => true,
        confirmViewport: vi.fn(),
        pageSize: async () => shown,
        nativeScreen: true,
        screen: { width: 2560, height: 1440 },
      });
      try {
        await agreement.renew("t1");
        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 1 });
        await vi.advanceTimersByTimeAsync(20);
        await agreement.renew("t1");
        await vi.advanceTimersByTimeAsync(20);
        expect(resizeWindow).toHaveBeenCalledOnce();
        // A side panel has opened beside it.
        shown = { w: 814, h: 792 };
        await agreement.renew("t1");
        // The person goes on: nothing they see changes.
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        await vi.advanceTimersByTimeAsync(20);
        expect(resizeWindow.mock.calls).toEqual([
          ["t1", 1200, 800],
          ["t1", 1200, 800],
        ]);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        expect(hub.requestSnapshot).not.toHaveBeenCalled();
      } finally {
        agreement.dispose();
        vi.useRealTimers();
      }
    });

    it("falls back to per-tab Emulation metrics when native window resize cannot update Blink", async () => {
      vi.useFakeTimers();
      try {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = { viewport: null, requestSnapshot };
        const recordedSnapshot = (epoch: number, width: number, height: number) => ({
          ...snapshot(epoch, "viewport"),
          data: [
            {
              type: EventType.Meta as const,
              timestamp: epoch,
              data: { href: "https://platform.claude.com/", width, height },
            },
          ],
        });
        const agreement = createViewportAgreement({
          send: async (_sessionId, method, params) => {
            calls.push({ method, params });
            return {};
          },
          resizeWindow: async () => undefined,
          sessionFor: () => "session-1",
          hubFor: () => hub,
          isDriver: () => true,
          nativeScreen: true,
          screen: { width: 2560, height: 1440 },
          debounceMs: 5,
          snapshotRetryMs: 50,
        });

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toEqual([
          { method: "Emulation.clearDeviceMetricsOverride", params: undefined },
        ]);
        expect(requestSnapshot).toHaveBeenCalledTimes(1);

        // First snapshot still has stale pre-emulation dimensions -> fast retry.
        agreement.noteSnapshot(recordedSnapshot(1, 2560, 1353));
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(false);
        await vi.advanceTimersByTimeAsync(5);
        expect(requestSnapshot).toHaveBeenCalledTimes(2);

        // Second snapshot is still stuck -> fall back to per-tab Emulation override (keeping native screen.*).
        agreement.noteSnapshot(recordedSnapshot(2, 2560, 1353));
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toEqual([
          { method: "Emulation.clearDeviceMetricsOverride", params: undefined },
          {
            method: "Emulation.setDeviceMetricsOverride",
            params: {
              width: 1200,
              height: 800,
              deviceScaleFactor: 2,
              mobile: false,
            },
          },
        ]);
        expect(requestSnapshot).toHaveBeenCalledTimes(3);

        // Fallback snapshot matches -> input unlocks cleanly.
        expect(agreement.noteSnapshot(recordedSnapshot(3, 1200, 800))).toBe("viewport");
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(true);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    const nativeAgreement = (
      calls: Array<{ method: string; params?: Record<string, unknown> }>,
      hub: ViewportHub,
      pageSize?: () => Promise<{ w: number; h: number }>,
    ) =>
      createViewportAgreement({
        ...(pageSize ? { pageSize } : {}),
        send: async (_sessionId, method, params) => {
          calls.push({ method, params });
          return {};
        },
        resizeWindow: async (_tabId, width, height) => {
          calls.push({ method: `resizeWindow:${width}x${height}` });
        },
        sessionFor: () => "session-1",
        hubFor: () => hub,
        isDriver: () => true,
        nativeScreen: true,
        screen: { width: 2560, height: 1440 },
        debounceMs: 5,
        snapshotRetryMs: 50,
      });
    const metaSnapshot = (epoch: number, width: number, height: number) => ({
      ...snapshot(epoch, "viewport"),
      data: [
        {
          type: EventType.Meta as const,
          timestamp: epoch,
          data: { href: "https://claude.ai/", width, height },
        },
      ],
    });

    it("sends later tabs straight to the per-tab override once the native resize failed", async () => {
      vi.useFakeTimers();
      try {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = { viewport: null, requestSnapshot };
        const agreement = nativeAgreement(calls, hub);

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(0);
        agreement.noteSnapshot(metaSnapshot(1, 2560, 1353));
        await vi.advanceTimersByTimeAsync(5);
        agreement.noteSnapshot(metaSnapshot(2, 2560, 1353));
        await vi.advanceTimersByTimeAsync(0);
        expect(agreement.noteSnapshot(metaSnapshot(3, 1200, 800))).toBe("viewport");
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 3 })).toBe(true);

        // A new tab: no native attempt that would only show the old size twice first.
        calls.length = 0;
        requestSnapshot.mockClear();
        agreement.handle("driver", { t: "view", tab: "t2", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(5);
        expect(calls.map(({ method }) => method)).toEqual([
          "resizeWindow:1200x800",
          "Emulation.setDeviceMetricsOverride",
        ]);
        expect(requestSnapshot).toHaveBeenCalledTimes(1);
        expect(agreement.noteSnapshot({ ...metaSnapshot(4, 1200, 800), tab: "t2" })).toBe(
          "viewport",
        );
        expect(agreement.handle("driver", { t: "view-ack", tab: "t2", epoch: 4 })).toBe(true);
        expect(agreement.gate.allowsInput("driver", "t2")).toBe(true);
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("finds out from the page's size, not from snapshots, that the window resize failed", async () => {
      vi.useFakeTimers();
      try {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = { viewport: null, requestSnapshot };
        const agreement = nativeAgreement(calls, hub, async () =>
          calls.some(({ method }) => method === "Emulation.setDeviceMetricsOverride")
            ? { w: 1185, h: 800 } // a scroll bar's width is not the page's
            : { w: 2560, h: 1353 },
        );

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(300);
        expect(requestSnapshot).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(125);
        expect(calls.map(({ method }) => method)).toEqual([
          "Emulation.clearDeviceMetricsOverride",
          "resizeWindow:1200x800",
          "resizeWindow:1200x800",
          "Emulation.setDeviceMetricsOverride",
        ]);
        expect(requestSnapshot).toHaveBeenCalledTimes(1);
        expect(agreement.noteSnapshot(metaSnapshot(1, 1200, 800))).toBe("viewport");
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 1 })).toBe(true);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("takes one snapshot, of the last size, when the window is resized meanwhile", async () => {
      vi.useFakeTimers();
      try {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = { viewport: null, requestSnapshot };
        let shown = { w: 2560, h: 1353 };
        const agreement = nativeAgreement(calls, hub, async () => shown);

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(50);
        agreement.handle("driver", { t: "view", tab: "t1", w: 1000, h: 700, dpr: 2 });
        shown = { w: 1200, h: 800 };
        await vi.advanceTimersByTimeAsync(25);
        shown = { w: 1000, h: 700 };
        await vi.advanceTimersByTimeAsync(25);
        expect(hub.viewport).toEqual({ w: 1000, h: 700, dpr: 2 });
        expect(requestSnapshot).toHaveBeenCalledTimes(1);
        expect(agreement.noteSnapshot(metaSnapshot(1, 1000, 700))).toBe("viewport");
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("applies the override again when a forced override still shows the old size", async () => {
      vi.useFakeTimers();
      try {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const requestSnapshot = vi.fn();
        const hub: ViewportHub = { viewport: null, requestSnapshot };
        const agreement = nativeAgreement(calls, hub);

        agreement.handle("driver", { t: "view", tab: "t1", w: 1200, h: 800, dpr: 2 });
        await vi.advanceTimersByTimeAsync(0);
        agreement.noteSnapshot(metaSnapshot(1, 2560, 1353));
        await vi.advanceTimersByTimeAsync(5);
        agreement.noteSnapshot(metaSnapshot(2, 2560, 1353));
        await vi.advanceTimersByTimeAsync(0);
        // The forced override did not show either, nor its quick retry.
        agreement.noteSnapshot(metaSnapshot(3, 2560, 1353));
        await vi.advanceTimersByTimeAsync(5);
        agreement.noteSnapshot(metaSnapshot(4, 2560, 1353));
        calls.length = 0;
        requestSnapshot.mockClear();

        // Not a tight loop: nothing until the retry interval, then a fresh override and snapshot.
        await vi.advanceTimersByTimeAsync(40);
        expect(calls).toEqual([]);
        expect(requestSnapshot).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10);
        expect(calls.map(({ method }) => method)).toEqual([
          "resizeWindow:1200x800",
          "Emulation.setDeviceMetricsOverride",
        ]);
        expect(requestSnapshot).toHaveBeenCalledTimes(1);
        expect(agreement.noteSnapshot(metaSnapshot(5, 1200, 800))).toBe("viewport");
        expect(agreement.handle("driver", { t: "view-ack", tab: "t1", epoch: 5 })).toBe(true);
        expect(agreement.gate.allowsInput("driver", "t1")).toBe(true);
        agreement.dispose();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
