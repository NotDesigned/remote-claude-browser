// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  autoScrollStep,
  BAR_GAP,
  BAR_MARGIN,
  barPlacement,
  COPY_FAILED,
  createSelectionActions,
  dragSelection,
  HANDLE_REACH,
  PASTE_DENIED,
  toLocal,
  type ClipboardLike,
} from "./selection-ui";

const area = { left: 0, right: 390, top: 0, bottom: 800 };
const bar = { width: 200, height: 40 };

describe("action bar placement", () => {
  it("goes centred above the selection", () => {
    const place = barPlacement({ left: 100, right: 200, top: 300, bottom: 320 }, bar, area);
    expect(place).toEqual({ left: 50, top: 300 - BAR_GAP - 40, placement: "above" });
  });

  it("stays inside the screen's sides", () => {
    expect(barPlacement({ left: 0, right: 10, top: 300, bottom: 320 }, bar, area).left).toBe(
      BAR_MARGIN,
    );
    expect(barPlacement({ left: 380, right: 389, top: 300, bottom: 320 }, bar, area).left).toBe(
      390 - BAR_MARGIN - 200,
    );
  });

  it("goes below the selection and its handles when there is no room above", () => {
    const place = barPlacement({ left: 100, right: 200, top: 20, bottom: 40 }, bar, area);
    expect(place).toEqual({ left: 50, top: 40 + HANDLE_REACH + BAR_GAP, placement: "below" });
  });

  it("stays above the keyboard: inside what the visual viewport shows", () => {
    // The keyboard covers everything below 420; the page is scrolled 100 into the visual viewport.
    const visible = { left: 0, right: 390, top: 100, bottom: 420 };
    const place = barPlacement({ left: 100, right: 200, top: 130, bottom: 400 }, bar, visible);
    expect(place.placement).toBe("inside");
    expect(place.top).toBeGreaterThanOrEqual(100 + BAR_MARGIN);
    expect(place.top + bar.height).toBeLessThanOrEqual(420 - BAR_MARGIN);
    // Room above: above it, never under the keyboard.
    const above = barPlacement({ left: 100, right: 200, top: 380, bottom: 400 }, bar, visible);
    expect(above.placement).toBe("above");
    expect(above.top + bar.height).toBeLessThanOrEqual(420);
  });
});

describe("handle dragging", () => {
  it("moves the dragged end, the other staying the anchor", () => {
    expect(dragSelection("end", 4, 9, 20)).toEqual({ anchor: 4, head: 9 });
    expect(dragSelection("start", 9, 2, 20)).toEqual({ anchor: 9, head: 2 });
  });

  it("never lets the handles cross or leave the text", () => {
    expect(dragSelection("end", 4, 1, 20)).toEqual({ anchor: 4, head: 5 });
    expect(dragSelection("start", 9, 15, 20)).toEqual({ anchor: 9, head: 8 });
    expect(dragSelection("end", 4, 99, 20)).toEqual({ anchor: 4, head: 20 });
    expect(dragSelection("start", 9, -5, 20)).toEqual({ anchor: 9, head: 0 });
  });

  it("scrolls the field while the finger is past its edge, faster further out", () => {
    expect(autoScrollStep(50, 10, 100)).toBe(0);
    expect(autoScrollStep(8, 10, 100)).toBeLessThan(0);
    expect(autoScrollStep(102, 10, 100)).toBe(3);
    expect(autoScrollStep(130, 10, 100)).toBe(15);
    expect(autoScrollStep(400, 10, 100)).toBe(24);
    expect(autoScrollStep(-400, 10, 100)).toBe(-24);
  });

  it("maps a viewer point into the replay's coordinates", () => {
    expect(toLocal({ x: 110, y: 220 }, { x: 10, y: 20, scale: 0.5 })).toEqual({ x: 200, y: 400 });
    expect(toLocal({ x: 5, y: 5 }, { x: 0, y: 0, scale: 0 })).toEqual({ x: 5, y: 5 });
  });
});

function actions(options: { clipboard?: ClipboardLike | null; execCopy?: boolean; text?: string }) {
  const calls: string[] = [];
  const notices: string[] = [];
  const text = options.text ?? "hello world";
  const selected = { value: "world" };
  const run = createSelectionActions({
    proxy: {
      selectedText: () => selected.value,
      deleteSelection: () => {
        calls.push("delete");
        return true;
      },
      insertText: (inserted) => calls.push(`insert ${inserted}`),
      selectAll: () => calls.push("select all"),
      selection: () => ({ text, anchor: 6, head: 11 }),
    },
    clipboard: () => (options.clipboard === undefined ? null : options.clipboard),
    execCopy: () => {
      calls.push("execCopy");
      return options.execCopy ?? true;
    },
    notice: (message) => notices.push(message),
  });
  return { run, calls, notices, selected };
}

describe("selection actions", () => {
  it("复制 writes the selected text in the tap, and sends nothing", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    const { run, calls } = actions({ clipboard: { writeText } });
    const copied = run.copy();
    // Called in the gesture itself, before any await.
    expect(writeText).toHaveBeenCalledWith("world");
    expect(await copied).toBe(true);
    expect(calls).toEqual([]);
  });

  it("复制 falls back to the proxy's own copy event, and says so when that fails too", async () => {
    const { run, calls } = actions({ clipboard: { writeText: () => Promise.reject(new Error()) } });
    expect(await run.copy()).toBe(true);
    expect(calls).toEqual(["execCopy"]);
    const none = actions({ clipboard: null, execCopy: false });
    expect(await none.run.copy()).toBe(false);
    expect(none.notices).toEqual([COPY_FAILED]);
  });

  it("剪切 copies, then deletes through the planned edit at once", async () => {
    const written: string[] = [];
    const { run, calls } = actions({
      clipboard: { writeText: async (text) => void written.push(text) },
    });
    const cut = run.cut();
    expect(calls).toEqual(["delete"]);
    expect(await cut).toBe(true);
    expect(written).toEqual(["world"]);
  });

  it("复制 and 剪切 do nothing without a selection", async () => {
    const { run, calls, selected } = actions({ clipboard: { writeText: async () => undefined } });
    selected.value = "";
    expect(await run.copy()).toBe(false);
    expect(await run.cut()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("粘贴 reads the clipboard in the tap and types it over the selection", async () => {
    const readText = vi.fn(async () => "pasted");
    const { run, calls } = actions({ clipboard: { readText } });
    const pasted = run.paste();
    expect(readText).toHaveBeenCalled();
    expect(await pasted).toBe(true);
    expect(calls).toEqual(["insert pasted"]);
  });

  it("粘贴 says so, and types nothing, when the clipboard is refused or missing", async () => {
    const denied = actions({ clipboard: { readText: () => Promise.reject(new Error("denied")) } });
    expect(await denied.run.paste()).toBe(false);
    expect(denied.calls).toEqual([]);
    expect(denied.notices).toEqual([PASTE_DENIED]);
    const missing = actions({ clipboard: null });
    expect(await missing.run.paste()).toBe(false);
    expect(missing.notices).toEqual([PASTE_DENIED]);
    const empty = actions({ clipboard: { readText: async () => "" } });
    expect(await empty.run.paste()).toBe(false);
    expect(empty.calls).toEqual([]);
  });

  it("全选 uses the select-all mapping, not for an empty field", async () => {
    const { run, calls } = actions({});
    expect(await run.selectAll()).toBe(true);
    expect(calls).toEqual(["select all"]);
    const empty = actions({ text: "" });
    expect(await empty.run.selectAll()).toBe(false);
    expect(empty.calls).toEqual([]);
  });
});
