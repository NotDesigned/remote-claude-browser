// @vitest-environment node
import { expect, it } from "vitest";
import { whenPaintable } from "./paintable";

type Listener = (event: { target: unknown }) => void;
class FakeTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, target: unknown = this) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ target });
  }
  get listening() {
    return [...this.listeners.values()].reduce((sum, { size }) => sum + size, 0);
  }
}

const link = (extra: object = {}) => ({
  sheet: null as unknown,
  disabled: false,
  media: "",
  ...extra,
});

/** A window whose document is still being parsed, with these stylesheets in it. */
function page(links: ReturnType<typeof link>[] = []) {
  const document = Object.assign(new FakeTarget(), {
    readyState: "loading",
    querySelectorAll: () => links,
  });
  const window = Object.assign(new FakeTarget(), {
    document,
    matchMedia: (query: string) => ({ matches: query !== "print" }),
  });
  let begun = 0;
  whenPaintable(window as unknown as Window, () => (begun += 1));
  return {
    window,
    document,
    begun: () => begun,
    reach(state: string) {
      document.readyState = state;
      document.fire("readystatechange");
    },
  };
}

it("begins once the document is parsed, before its scripts and pictures are in", () => {
  const { begun, reach, document, window } = page();
  expect(begun()).toBe(0);
  reach("interactive");
  expect(begun()).toBe(1);
  reach("complete");
  window.fire("load");
  expect(begun()).toBe(1);
  expect(document.listening + window.listening).toBe(0);
});

it("waits for the stylesheets the browser waits for", () => {
  const sheet = link();
  const { begun, reach, document } = page([
    sheet,
    link({ media: "print" }),
    link({ disabled: true }),
    link({ sheet: {} }),
  ]);
  reach("interactive");
  expect(begun()).toBe(0);
  document.fire("load", {});
  expect(begun()).toBe(0);
  sheet.sheet = {};
  document.fire("load", sheet);
  expect(begun()).toBe(1);
});

it("goes on without a stylesheet that failed, before the document was parsed or after", () => {
  const early = link();
  const late = link();
  const { begun, reach, document } = page([early, late]);
  document.fire("error", early);
  reach("interactive");
  expect(begun()).toBe(0);
  document.fire("error", late);
  expect(begun()).toBe(1);
});

it("begins at load whatever is missing", () => {
  const { begun, reach, window, document } = page([link()]);
  reach("interactive");
  document.readyState = "complete";
  window.fire("load");
  expect(begun()).toBe(1);
});
