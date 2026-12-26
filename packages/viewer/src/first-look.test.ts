// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitStylesheets } from "./first-look";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function page(
  ...links: { href?: string; media?: string; rel?: string; disabled?: boolean; sheet?: object }[]
) {
  const listeners = new Map<string, (event: object) => void>();
  const matchMedia = (media: string) => ({ matches: media !== "print" });
  const doc = {
    defaultView: { matchMedia },
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    querySelectorAll: () => made,
  };
  const made = links.map(
    ({ href = "/a.css", media = "", rel = "", disabled = false, sheet = null }) => ({
      href,
      media,
      disabled,
      sheet: sheet as object | null,
      isConnected: true,
      relList: { contains: (name: string) => name === rel },
      ownerDocument: doc,
    }),
  );
  const shown = vi.fn();
  const waits = awaitStylesheets(doc as unknown as Document, shown);
  return {
    made,
    waits,
    shown,
    listeners,
    tell: (type: string, target: object) => listeners.get(type)?.({ target }),
  };
}

it("waits for each stylesheet that says how the page looks, whether it comes or fails", () => {
  const { made, waits, shown, listeners, tell } = page({}, {}, { media: "print" });
  expect(waits).toBe(true);
  made[0]!.sheet = {};
  tell("load", made[0]!);
  // A picture.
  tell("load", {});
  expect(shown).not.toHaveBeenCalled();
  tell("error", made[1]!);
  expect(shown).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
  vi.runAllTimers();
  expect(shown).toHaveBeenCalledOnce();
});

it("waits for none that is there, or that the page does not use", () => {
  const { waits, shown } = page(
    { sheet: {} },
    { media: "print" },
    { rel: "alternate" },
    { disabled: true },
  );
  expect(waits).toBe(false);
  expect(shown).not.toHaveBeenCalled();
});

it("does not wait on for one that the page has taken away, nor for long", () => {
  const gone = page({}, {});
  gone.made[1]!.isConnected = false;
  gone.made[0]!.sheet = {};
  gone.tell("load", gone.made[0]!);
  expect(gone.shown).toHaveBeenCalledOnce();
  const never = page({ href: "/never.css" });
  vi.advanceTimersByTime(5_000);
  expect(never.shown).toHaveBeenCalledOnce();
  expect(page({ href: "/never.css" }).waits).toBe(false);
});
