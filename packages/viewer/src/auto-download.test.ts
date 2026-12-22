// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDownloadNotices, DOWNLOAD_NOTICE_MS } from "./auto-download";
import type { RuntimeAction } from "./app/runtime-state";
import type { DownloadEntry } from "./chrome/downloads";

const entry = (id: string, extra: Partial<DownloadEntry> = {}): DownloadEntry => ({
  t: "download",
  id,
  name: `${id}.pdf`,
  recv: 1,
  total: 2,
  state: "active",
  href: `/s/client-1/d/${id}`,
  ...extra,
});

function setup(phone = false, dismissed = new Set<string>()) {
  const actions: RuntimeAction[] = [];
  const start = vi.fn<(href: string, name: string) => void>();
  const notices = createDownloadNotices({
    dismissed,
    dispatch: (action) => actions.push(action),
    start,
    phone,
  });
  const offered = () =>
    actions.flatMap((action) => (action.type === "shown-downloads" ? [[...action.ids]] : []));
  const closed = () =>
    actions.flatMap((action) => (action.type === "dismiss-download" ? [action.id] : []));
  return { notices, start, offered, closed, dismissed, actions };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("download notices", () => {
  it("saves each download once, as soon as it has a link, and says nothing about it", () => {
    const { notices, start, offered, closed } = setup();
    notices.updated(entry("a"));
    notices.updated(entry("a", { recv: 2, state: "done" }));
    expect(start).toHaveBeenCalledExactlyOnceWith("/s/client-1/d/a", "a.pdf");
    expect(offered()).toEqual([]);
    expect(closed()).toEqual(["a"]);
  });

  it("keeps a finished one on offer for a while on a phone, which may have refused the save", () => {
    const { notices, offered, closed, dismissed } = setup(true);
    notices.updated(entry("a", { state: "done" }));
    expect(offered()).toEqual([["a"]]);
    vi.advanceTimersByTime(DOWNLOAD_NOTICE_MS - 1);
    expect(closed()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed()).toEqual(["a"]);
    // Closed for good: a later update or a reconnect's list does not bring it back.
    expect(dismissed.has("a")).toBe(true);
  });

  it("offers what a reconnect lists without saving it again, but not what was closed here", () => {
    const { notices, start, actions, offered, closed } = setup(false, new Set(["closed"]));
    notices.listed([entry("closed", { state: "done" }), entry("b", { state: "done" }), entry("c")]);
    expect(actions[0]).toMatchObject({
      type: "downloads",
      downloads: [{ id: "b" }, { id: "c" }],
    });
    expect(offered().at(-1)).toEqual(["b", "c"]);
    notices.updated(entry("c", { recv: 2 }));
    notices.updated(entry("closed", { state: "done" }));
    expect(start).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DOWNLOAD_NOTICE_MS);
    expect(closed()).toEqual(["b"]);
  });

  it("changes nothing once stopped", () => {
    const { notices, closed } = setup(true);
    notices.updated(entry("a", { state: "done" }));
    notices.dispose();
    vi.advanceTimersByTime(DOWNLOAD_NOTICE_MS);
    expect(closed()).toEqual([]);
  });
});
