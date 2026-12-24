// @vitest-environment node
import { expect, it, vi } from "vitest";
import { followDocument } from "./each-document";

/** An event target whose listeners the browser can take away, as document.open does. */
class FakeTarget {
  private readonly listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  dispatchEvent({ type }: { type: string }) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  loseListeners() {
    this.listeners.clear();
  }
}

function browser() {
  /** Whom a change to a document's children tells. */
  const observers = new Map<FakeTarget, () => void>();
  class MutationObserver {
    constructor(readonly changed: () => void) {}
    observe(document: FakeTarget) {
      observers.set(document, this.changed);
    }
  }
  const window = Object.assign(new FakeTarget(), {
    document: new FakeTarget(),
    EventTarget: FakeTarget,
    Event,
    MutationObserver,
  });
  const started = vi.fn<(document: Document, reopened: boolean) => void>();
  followDocument(window as unknown as Window & typeof globalThis, "probe")(started);
  return {
    window,
    started,
    childrenChanged: () => observers.get(window.document)!(),
  };
}

it("starts with the document of now, and again with one that takes its place in the window", () => {
  const { window, started } = browser();
  expect(started.mock.calls).toEqual([[window.document, false]]);
  window.dispatchEvent(new Event("load"));
  expect(started).toBeCalledTimes(1);

  // Of a document whose pictures never come it hears the first only.
  for (const says of ["DOMContentLoaded", "load"]) {
    started.mockClear();
    window.document = new FakeTarget();
    window.dispatchEvent(new Event(says));
    window.dispatchEvent(new Event("load"));
    expect(started.mock.calls).toEqual([[window.document, false]]);
  }
});

it("starts again when document.open took the listeners, not when only the children changed", () => {
  const { window, started, childrenChanged } = browser();
  started.mockClear();
  childrenChanged();
  expect(started).not.toBeCalled();

  for (let round = 0; round < 2; round++) {
    started.mockClear();
    window.loseListeners();
    window.document.loseListeners();
    childrenChanged();
    childrenChanged();
    expect(started.mock.calls).toEqual([[window.document, true]]);
  }
  // The window is listened to again as well.
  window.document = new FakeTarget();
  window.dispatchEvent(new Event("DOMContentLoaded"));
  expect(started).toHaveBeenLastCalledWith(window.document, false);
});
