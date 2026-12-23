// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { createFileUploadRelay } from "./uploads";

afterEach(() => vi.useRealTimers());

function pick(overrides: Record<string, unknown> = {}) {
  return {
    t: "filepick" as const,
    tab: "tab-1",
    key: "upload-key",
    multiple: true,
    maxFiles: 5,
    maxFileBytes: 1_000,
    maxTotalBytes: 2_000,
    ...overrides,
  };
}

function input(files: File[]): HTMLInputElement {
  return { files, value: "C:\\fakepath\\selected.txt" } as unknown as HTMLInputElement;
}

describe("viewer file upload relay", () => {
  it("opens the native picker on a filepick and shows nothing while it is open", () => {
    const openPicker = vi.fn(() => true);
    const states: unknown[] = [];
    const relay = createFileUploadRelay({
      fetch: vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
      openPicker,
      onState: (state) => states.push(state?.phase ?? null),
    });

    relay.handlePick(pick({ multiple: false }), "session-1");

    expect(openPicker).toHaveBeenCalledExactlyOnceWith(false);
    expect(states).toEqual(["choosing"]);
    relay.dispose();
  });

  it("falls back to asking for a tap when the browser refuses the picker", () => {
    const states: unknown[] = [];
    const relay = createFileUploadRelay({
      fetch: vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
      openPicker: () => false,
      onState: (state) => states.push(state?.phase ?? null),
    });

    relay.handlePick(pick(), "session-1");

    expect(states).toEqual(["picking"]);
    relay.dispose();
  });

  it("does not open the picker for files that are already staged", async () => {
    const openPicker = vi.fn(() => true);
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    const relay = createFileUploadRelay({ fetch: request as unknown as typeof fetch, openPicker });

    relay.selectFiles("tab-1", [new File(["image"], "pasted.png")]);
    relay.handlePick(pick(), "session-1");
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

    expect(openPicker).not.toHaveBeenCalled();
    relay.dispose();
  });

  it("takes a request once, though it comes over the socket and as an answer", async () => {
    const openPicker = vi.fn(() => true);
    const states: unknown[] = [];
    const relay = createFileUploadRelay({
      fetch: vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch,
      openPicker,
      onState: (state) => states.push(state?.phase ?? null),
    });
    relay.selectFiles("tab-1", [new File(["image"], "pasted.png")]);
    relay.handlePick(pick(), "session-1");
    await vi.waitFor(() => expect(states.at(-1)).toBe("error"));
    // The upload had failed before the second copy came: the failure stays in view.
    relay.handlePick(pick(), "session-1");
    expect(states.at(-1)).toBe("error");
    expect(openPicker).not.toHaveBeenCalled();
    relay.handlePick(pick({ key: "next-key" }), "session-1");
    expect(openPicker).toHaveBeenCalledOnce();
    relay.dispose();
  });

  it("gives the request back when the native picker is dismissed", async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    const states: unknown[] = [];
    const relay = createFileUploadRelay({
      fetch: request as unknown as typeof fetch,
      openPicker: () => true,
      onState: (state) => states.push(state?.phase ?? null),
    });

    relay.handlePick(pick(), "session-1");
    relay.cancelPick("tab-1");

    expect(request).toHaveBeenCalledExactlyOnceWith("/s/session-1/u/upload-key", {
      method: "DELETE",
    });
    expect(states).toEqual(["choosing", null]);
    relay.cancelPick("tab-1");
    expect(request).toHaveBeenCalledOnce();
    relay.dispose();
  });

  it("pairs a filepick received before local change and resets the cloned input", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }),
    );
    const relay = createFileUploadRelay({ fetch: request as typeof fetch });
    const selected = input([new File(["hello"], "résumé.txt", { type: "text/plain" })]);

    relay.handlePick(pick({ multiple: false }), "session-1");
    relay.select("tab-1", selected);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

    expect(selected.value).toBe("");
    expect(request.mock.calls[0]?.[0]).toBe("/s/session-1/u/upload-key");
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/octet-stream",
        "x-mirror-file-index": "0",
        "x-mirror-file-count": "1",
        "x-mirror-file-size": "5",
        "x-mirror-total-size": "5",
        "x-mirror-file-name": "r%C3%A9sum%C3%A9.txt",
        "x-mirror-file-type": "text%2Fplain",
      },
    });
    relay.dispose();
  });

  it("holds a local selection until its authoritative key arrives and sends files in order", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }),
    );
    const relay = createFileUploadRelay({ fetch: request as typeof fetch });
    relay.select(
      "tab-1",
      input([
        new File(["one"], "a.txt", { type: "text/plain" }),
        new File(["two"], "b.txt", { type: "text/plain" }),
      ]),
    );
    expect(request).not.toHaveBeenCalled();

    relay.handlePick(pick(), "session-1");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(
      request.mock.calls.map(
        (call) => (call[1]?.headers as Record<string, string>)["x-mirror-file-index"],
      ),
    ).toEqual(["0", "1"]);
    relay.dispose();
  });

  it("enforces gateway-advertised count and byte caps before making a request", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }),
    );
    const errors: unknown[] = [];
    const relay = createFileUploadRelay({
      fetch: request as typeof fetch,
      onError: (error) => errors.push(error),
    });
    relay.handlePick(pick({ maxFileBytes: 2 }), "session-1");
    relay.select("tab-1", input([new File(["large"], "large.bin")]));

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(request).toHaveBeenCalledWith("/s/session-1/u/upload-key", { method: "DELETE" });
    expect(String(errors[0])).toContain("大小上限");
    relay.dispose();
  });
  it("aborts a running request and cancels its remote key when control is cleared", async () => {
    let signal: AbortSignal | undefined;
    const request = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    });
    const errors = vi.fn();
    const relay = createFileUploadRelay({ fetch: request as typeof fetch, onError: errors });
    relay.handlePick(pick(), "session-1");
    relay.select("tab-1", input([new File(["one"], "a.txt")]));
    expect(signal?.aborted).toBe(false);
    relay.clear();
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
    expect(errors).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("/s/session-1/u/upload-key", { method: "DELETE" });
    relay.dispose();
  });
});
