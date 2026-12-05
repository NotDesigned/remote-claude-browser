// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type SheetStore = typeof import("./sheet-store");

/** Just enough IndexedDB for sheet-store: one database, one store, events on the next task. */
function fakeIndexedDb() {
  const rows = new Map<string, string>();
  const connections: FakeDb[] = [];
  let failNextOpen = false;
  let hangNextOpen = false;
  let answerHungOpen: (() => FakeDb) | null = null;
  const later = (run: () => void) => setTimeout(run, 0);
  const request = <T>(result: () => T) => {
    const req = { result: undefined as T, error: null, onsuccess: null as null | (() => void) };
    later(() => {
      req.result = result();
      req.onsuccess?.();
    });
    return req;
  };
  class FakeDb {
    onclose: null | (() => void) = null;
    onversionchange: null | (() => void) = null;
    closed = false;
    /** Closed by the browser without a close event: transactions throw. */
    dead = false;
    close() {
      this.closed = true;
    }
    transaction() {
      if (this.closed || this.dead) throw new Error("InvalidStateError");
      return {
        objectStore: () => ({
          put: (text: string, hash: string) => rows.set(hash, text),
          delete: (hash: string) => rows.delete(hash),
          clear: () => rows.clear(),
          getAllKeys: () => request(() => [...rows.keys()]),
          getAll: () => request(() => [...rows.values()]),
        }),
      };
    }
  }
  const open = vi.fn(() => {
    const req = {
      result: undefined as unknown as FakeDb,
      error: null as Error | null,
      onupgradeneeded: null as null | (() => void),
      onsuccess: null as null | (() => void),
      onerror: null as null | (() => void),
    };
    const fail = failNextOpen;
    failNextOpen = false;
    const succeed = () => {
      req.result = new FakeDb();
      connections.push(req.result);
      req.onsuccess?.();
      return req.result;
    };
    if (hangNextOpen) {
      // WebKit's stuck open: no event until the test answers it.
      hangNextOpen = false;
      answerHungOpen = succeed;
      return req;
    }
    later(() => {
      if (fail) {
        req.error = new Error("blocked");
        req.onerror?.();
        return;
      }
      succeed();
    });
    return req;
  });
  return {
    indexedDB: { open },
    open,
    rows,
    connections,
    failNextOpen: () => (failNextOpen = true),
    /** The next open answers only when the returned function is called. */
    hangNextOpen: () => {
      hangNextOpen = true;
      return () => answerHungOpen!();
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("sheet-store", () => {
  let fake: ReturnType<typeof fakeIndexedDb>;
  let store: SheetStore;
  beforeEach(async () => {
    vi.resetModules();
    fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    store = await import("./sheet-store");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens one connection for every read and write of the page", async () => {
    store.storeSheet("a", "A");
    store.storeSheet("b", "B");
    store.forgetSheet("a");
    await settle();
    await expect(store.loadStoredSheets()).resolves.toEqual([["b", "B"]]);
    store.storeSheet("c", "C");
    await settle();
    expect(fake.open).toHaveBeenCalledTimes(1);
    expect([...fake.rows]).toEqual([
      ["b", "B"],
      ["c", "C"],
    ]);
  });

  it("reopens after the browser closes the connection", async () => {
    store.storeSheet("a", "A");
    await settle();
    fake.connections[0]!.onclose?.();
    store.storeSheet("b", "B");
    await settle();
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.rows.get("b")).toBe("B");
  });

  it("lets another version through, then reopens", async () => {
    store.storeSheet("a", "A");
    await settle();
    fake.connections[0]!.onversionchange?.();
    expect(fake.connections[0]!.closed).toBe(true);
    store.storeSheet("b", "B");
    await settle();
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.rows.get("b")).toBe("B");
  });

  it("reopens when a connection closed without telling stops taking transactions", async () => {
    store.storeSheet("a", "A");
    await settle();
    fake.connections[0]!.dead = true;
    store.storeSheet("lost", "L");
    await settle();
    store.storeSheet("b", "B");
    await settle();
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.rows.has("lost")).toBe(false);
    expect(fake.rows.get("b")).toBe("B");
  });

  it("starts without sheets when opening fails, and tries again next time", async () => {
    fake.failNextOpen();
    await expect(store.loadStoredSheets()).resolves.toEqual([]);
    store.storeSheet("a", "A");
    await settle();
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.rows.get("a")).toBe("A");
  });

  it("gives up on an open that never answers, and opens again", async () => {
    vi.useFakeTimers();
    const answerLate = fake.hangNextOpen();
    const reading = store.loadStoredSheets();
    store.storeSheet("lost", "L");
    await vi.advanceTimersByTimeAsync(300);
    await expect(reading).resolves.toEqual([]);
    // Merely slow so far: writes keep waiting on the one open.
    store.storeSheet("waiting", "W");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.open).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    store.storeSheet("a", "A");
    await vi.advanceTimersByTimeAsync(5);
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect([...fake.rows]).toEqual([["a", "A"]]);

    // The stuck open answers at last: closed unused, the new connection carries on.
    const late = answerLate();
    expect(late.closed).toBe(true);
    store.storeSheet("b", "B");
    await vi.advanceTimersByTimeAsync(5);
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.rows.get("b")).toBe("B");
  });

  it("offers nothing to wait for without IndexedDB", async () => {
    vi.unstubAllGlobals();
    vi.resetModules();
    const bare = (await import("./sheet-store")) as SheetStore;
    expect(bare.loadStoredSheets()).toBeNull();
    expect(() => bare.storeSheet("a", "A")).not.toThrow();
  });
});
