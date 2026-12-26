import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { PAGE_EVALUATE_TIMEOUT_MS } from "../browser/evaluate";
import type { TargetRef } from "../types";
import { createBusyPages, PAGE_GENERATING_EXPRESSION } from "./busy-pages";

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

describe("busy pages", () => {
  function setup(answers: Record<string, unknown>) {
    const send = vi.fn(async (session: string): Promise<unknown> => ({
      result: { value: answers[session] },
    }));
    const targets = new Map<string, TargetRef>(
      Object.keys(answers).map((id) => [id, { targetId: id, sessionId: id, type: "page" }]),
    );
    const blocked = new Set<string>();
    const waiting = new Set<string>();
    const pages = createBusyPages({
      authorizing: (profile, address) => profile === "p" && address.startsWith("https://oauth."),
    });
    const metadata = new Map<string, { url: string }>();
    const files = { downloads: [] as object[], uploads: new Map<string, number>() };
    const runtime = {
      sid: "s1",
      account: {
        id: "p",
        downloads: { list: (sid: string) => (sid === "s1" ? files.downloads : []) },
      },
      uploads: { receiving: (tab: string) => files.uploads.get(tab) },
      browser: { send },
      dialogs: { waits: (tab: string) => waiting.has(tab) },
      metadata,
      recovery: { isBlocked: (tab: string) => blocked.has(tab) },
      targets,
    } as unknown as Parameters<typeof pages.page>[0];
    return { pages, runtime, send, blocked, waiting, metadata, files };
  }

  it("counts a CPA authorization without asking the page, and never asks one that cannot answer", async () => {
    const { pages, runtime, send, blocked, waiting, metadata } = setup({ a: "40:5" });
    metadata.set("a", { url: "https://oauth.test/authorize" });
    expect(await pages.page(runtime, "a")).toBe(true);
    metadata.clear();
    blocked.add("a");
    expect(await pages.page(runtime, "a")).toBe(false);
    blocked.clear();
    waiting.add("a");
    expect(await pages.page(runtime, "a")).toBe(false);
    expect(send).not.toHaveBeenCalled();
    waiting.clear();
    expect(await pages.page(runtime, "a")).toBe("40:5");
    expect(await pages.page(runtime, "gone")).toBe(false);
  });

  it("takes a page that does not answer for one that goes on without a change", async () => {
    vi.useFakeTimers();
    try {
      const { pages, runtime, send } = setup({ hung: undefined, writing: "7:1" });
      send.mockImplementation((session) =>
        session === "hung"
          ? new Promise(() => undefined)
          : Promise.resolve({ result: { value: "7:1" } }),
      );
      const asked = async () => {
        const answer = pages.session(runtime);
        await vi.advanceTimersByTimeAsync(PAGE_EVALUATE_TIMEOUT_MS);
        return answer;
      };
      const first = await asked();
      expect(first).toEqual({ activity: expect.stringContaining("7:1") });
      expect(await asked()).toEqual(first);
      runtime.targets.delete("writing");
      expect(await asked()).toEqual({ activity: expect.any(String) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("describes a session by every page writing a reply", async () => {
    const writing = setup({ a: "40:5", b: false, c: "7:1" });
    expect(await writing.pages.session(writing.runtime)).toEqual({ activity: "40:5|7:1" });
    const quiet = setup({ a: false, b: undefined });
    expect(await quiet.pages.session(quiet.runtime)).toBe(false);
  });

  it("holds a session while a file is on its way, and tells whether it still comes", async () => {
    const { pages, runtime, files } = setup({ a: false });
    files.downloads = [
      { id: "whole", recv: 9, state: "done" },
      { id: "video", recv: 1, state: "active" },
    ];
    expect(await pages.session(runtime)).toEqual({ activity: "video:1" });
    files.downloads = [{ id: "video", recv: 2, state: "active" }];
    expect(await pages.session(runtime)).toEqual({ activity: "video:2" });
    files.downloads = [];
    expect(await pages.session(runtime)).toBe(false);
  });

  it("holds the tab a file is on its way into, and its session, whatever its page is at", async () => {
    const { pages, runtime, files, blocked } = setup({ a: false, b: false });
    files.uploads.set("a", 0);
    const first = await pages.page(runtime, "a");
    expect(first).toEqual(expect.any(String));
    expect(await pages.page(runtime, "b")).toBe(false);
    expect(await pages.session(runtime)).toEqual({ activity: first });
    files.uploads.set("a", 9);
    blocked.add("a");
    const next = await pages.page(runtime, "a");
    expect(next).toEqual(expect.any(String));
    expect(next).not.toBe(first);
  });
});
