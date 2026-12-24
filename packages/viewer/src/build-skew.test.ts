// @vitest-environment node
import { expect, it } from "vitest";
import { isStale, VIEWER_BUILD } from "./build-skew";

it.each([
  ["1+b.2", "1+a.1", true],
  ["1+a.1", "1+a.1", false],
  // A gateway that names none, and a build of a developer.
  [undefined, "1+a.1", false],
  ["1+b.2", VIEWER_BUILD, false],
])("served %s, a page of %s is stale: %s", (served, own, stale) => {
  expect(isStale(served, own)).toBe(stale);
});
