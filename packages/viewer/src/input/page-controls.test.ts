// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fieldBottom } from "./page-controls";

interface Box {
  bottom: number;
  overflowY?: string;
  /** The bottoms of the controls in it, those inside its inner boxes too. */
  controls?: number[];
}

/** A field that ends at `bottom`, in boxes from the innermost out. */
function field(bottom: number, ...boxes: Box[]): HTMLElement {
  const rect = (at: number) => ({ getBoundingClientRect: () => ({ bottom: at }) });
  const parent = boxes.reduceRight<object | null>(
    (outer, box) => ({
      ...rect(box.bottom),
      style: { overflowY: box.overflowY ?? "visible" },
      querySelectorAll: () => (box.controls ?? []).map(rect),
      parentElement: outer,
    }),
    null,
  );
  const getComputedStyle = ({ style }: { style: object }) => style;
  return {
    ...rect(bottom),
    parentElement: parent,
    ownerDocument: { defaultView: { getComputedStyle } },
  } as unknown as HTMLElement;
}

describe("fieldBottom", () => {
  it("takes in the send button under a composer", () => {
    expect(fieldBottom(field(400, { bottom: 402 }, { bottom: 460, controls: [444, 448] }))).toBe(
      448,
    );
  });

  it("takes in no control beside or above the field, or of another part of the page", () => {
    expect(fieldBottom(field(400, { bottom: 402, controls: [390, 400] }))).toBe(400);
    expect(fieldBottom(field(400, { bottom: 800, controls: [40, 760] }))).toBe(400);
    // The nearest box with any decides.
    expect(
      fieldBottom(
        field(400, { bottom: 450, controls: [440] }, { bottom: 800, controls: [440, 510] }),
      ),
    ).toBe(440);
  });

  it("ends a draft that scrolls in a box where the box does", () => {
    const box = { bottom: 420, overflowY: "auto" };
    expect(fieldBottom(field(900, box))).toBe(420);
    expect(fieldBottom(field(900, box, { bottom: 480, controls: [460] }))).toBe(460);
  });
});
