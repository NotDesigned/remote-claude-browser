// @vitest-environment node
import { describe, expect, it } from "vitest";
import { FakeDocument } from "./fake-dom";
import { passwordText } from "./password";

describe("editing a password known only to the remote browser", () => {
  /** The page's password, shown here as `****`, with the person's selection in it. */
  const prefilled = (start: number, end: number) => {
    const field = new FakeDocument().createElement("input");
    field.value = "****";
    field.setSelectionRange(start, end);
    const text = passwordText(field as unknown as HTMLInputElement);
    const before = text.get();
    /** What the page's own text becomes, `text` being the field's here. */
    const onPage = (secret = "Ab9!") =>
      [...text.get()].map((one) => secret[before.indexOf(one)] ?? one).join("");
    return { field, text, onPage };
  };

  it.each([
    ["insert", [2, 2], "**X**", [3, 3], "AbX9!"],
    ["backspace", [2, 2], "***", [1, 1], "A9!"],
    ["delete", [2, 2], "***", [2, 2], "Ab!"],
    ["replace selection", [1, 3], "*x*", [2, 2], "Ax!"],
    ["literal star over a masked character", [1, 2], "****", [2, 2], "A*9!"],
    ["paste over all", [0, 4], "New1!", [5, 5], "New1!"],
    // Chrome counts a password's caret in characters here, and one for a line break it dropped.
    ["emoji", [1, 1], "*😀***", [4, 4], "A😀b9!"],
    ["paste ending in a line break", [0, 2], "xy**", [3, 3], "xy9!"],
  ] as const)(
    "tells the unknown characters apart on %s",
    (_name, selection, value, caret, expected) => {
      const { field, text, onPage } = prefilled(selection[0], selection[1]);
      expect(onPage()).toBe("Ab9!");
      text.password.editing();
      field.value = value;
      field.setSelectionRange(caret[0], caret[1]);
      text.password.edited();
      expect(onPage()).toBe(expected);
    },
  );

  it("reads nothing of what the replay writes, and the whole of what a password manager does", () => {
    const { field, text } = prefilled(4, 4);
    field.value = "a*b*c";
    expect(text.get()).toMatch(/^[\ue000-\uf8ff]{5}$/);
    field.value = "*filled*";
    text.password.edited();
    expect(text.get()).toBe("*filled*");
  });
});
