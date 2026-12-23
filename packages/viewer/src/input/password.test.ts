import { describe, expect, it } from "vitest";
import { unmaskedEdit } from "./password";

describe("editing a password known only to the remote browser", () => {
  it.each([
    ["insert", [2, 2], "**X**", [3, 3], "AbX9!"],
    ["backspace", [2, 2], "***", [1, 1], "A9!"],
    ["delete", [2, 2], "***", [2, 2], "Ab!"],
    ["replace selection", [1, 3], "*x*", [2, 2], "Ax!"],
    ["literal star over a masked character", [1, 2], "****", [2, 2], "A*9!"],
    ["paste over all", [0, 4], "New1!", [5, 5], "New1!"],
  ] as const)(
    "tells the unknown characters apart on %s",
    (_name, oldSelection, value, selection, expected) => {
      const edit = unmaskedEdit(
        { text: "****", anchor: oldSelection[0], head: oldSelection[1] },
        { text: value, anchor: selection[0], head: selection[1] },
      );
      const secret = "Ab9!";
      const known = (text: string) =>
        text.replace(/[-]/g, (mask) => secret[edit.before.indexOf(mask)]!);
      expect(known(edit.before)).toBe(secret);
      expect(known(edit.after)).toBe(expected);
    },
  );

  it("knows an undo that brings a masked character back", () => {
    const deleted = { text: "***", anchor: 1, head: 1 };
    expect(unmaskedEdit(deleted, { text: "****", anchor: 2, head: 2 }).unknown).toBe(true);
    expect(unmaskedEdit(deleted, { text: "*a**", anchor: 2, head: 2 }).unknown).toBe(false);
  });
});
