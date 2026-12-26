// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createPaintableWait } from "./paintable";

type Listener = (event: object) => void;
class FakeTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  get listening() {
    return [...this.listeners.values()].reduce((sum, { size }) => sum + size, 0);
  }
}

/** Interfaces whose accessors answer with what `is` holds, as a browser's do. */
function browser() {
  const made = (...names: string[]) => {
    const Interface = class extends FakeTarget {
      constructor(readonly is: Record<string, unknown>) {
        super();
      }
    };
    for (const name of names)
      Object.defineProperty(Interface.prototype, name, {
        configurable: true,
        get(this: { is: Record<string, unknown> }) {
          return this.is[name];
        },
      });
    return Interface;
  };
  return {
    Document: made("readyState", "body"),
    Event: made("target"),
    NodeList: made("length"),
    MediaQueryList: made("matches"),
    Node: made("textContent"),
    HTMLStyleElement: made("sheet"),
    HTMLLinkElement: made("sheet", "disabled", "media"),
  };
}

/** A window whose document is still being parsed, with these stylesheets in it. */
function page(links: Record<string, unknown>[] = [], styles: Record<string, unknown>[] = []) {
  const of = browser();
  const list = <T>(elements: T[]) =>
    Object.assign(new of.NodeList({ length: elements.length }), elements);
  const found = {
    links: links.map(
      (link) => new of.HTMLLinkElement({ sheet: null, disabled: false, media: "", ...link }),
    ),
    styles: styles.map(
      (style) => new of.HTMLStyleElement({ sheet: {}, textContent: "", ...style }),
    ),
  };
  const document = Object.assign(new of.Document({ readyState: "loading", body: null }), {
    querySelectorAll: (selector: string) =>
      list<unknown>(selector === "style" ? found.styles : found.links),
  });
  const window = Object.assign(new FakeTarget(), {
    ...of,
    document,
    matchMedia: (query: string) => new of.MediaQueryList({ matches: query !== "print" }),
    setTimeout,
    clearTimeout,
  });
  const begun = vi.fn();
  createPaintableWait(window as unknown as Window & typeof globalThis)(begun);
  const fire = (at: FakeTarget, type: string, target: unknown = at) => {
    for (const listener of [...(at.listeners.get(type) ?? [])]) listener(new of.Event({ target }));
  };
  return {
    ...of,
    ...found,
    begun,
    listening: () => document.listening + window.listening,
    settle: (type: "load" | "error", element: unknown) => fire(document, type, element),
    load: () => fire(window, "load"),
    /** The parser has come to what is shown. */
    body() {
      document.is.body = {};
    },
    reach(state: string) {
      document.is.readyState = state;
      fire(document, "readystatechange");
    },
  };
}

it("begins once the document is parsed, before its scripts and pictures are in", () => {
  const { begun, reach, load, listening } = page();
  expect(begun).not.toBeCalled();
  reach("interactive");
  expect(begun).toBeCalledTimes(1);
  reach("complete");
  load();
  expect(begun).toBeCalledTimes(1);
  expect(listening()).toBe(0);
});

it("waits for the stylesheets the browser waits for", () => {
  const { begun, reach, settle, links } = page([
    {},
    { media: "print" },
    { disabled: true },
    { sheet: {} },
  ]);
  reach("interactive");
  settle("load", {});
  expect(begun).not.toBeCalled();
  links[0]!.is.sheet = {};
  settle("load", links[0]);
  expect(begun).toBeCalledTimes(1);
});

it("waits for a stylesheet that imports another, and not for one the site's policy forbids", () => {
  const { begun, reach, settle, styles } = page(
    [],
    [
      { textContent: "main { color: red }" },
      { textContent: '@import url("/theme.css")', sheet: null },
      { textContent: '@import url("/theme.css")' },
    ],
  );
  reach("interactive");
  expect(begun).not.toBeCalled();
  settle("load", styles[2]);
  expect(begun).toBeCalledTimes(1);
});

it("goes on without a stylesheet that failed, before the document was parsed or after", () => {
  const { begun, reach, settle, links } = page([{}, {}]);
  settle("error", links[0]);
  reach("interactive");
  expect(begun).not.toBeCalled();
  settle("error", links[1]);
  expect(begun).toBeCalledTimes(1);
});

it("begins without a stylesheet that does not come", () => {
  vi.useFakeTimers();
  try {
    const { begun, reach, load, listening } = page([{}]);
    vi.advanceTimersByTime(60_000);
    reach("interactive");
    vi.advanceTimersByTime(2_900);
    expect(begun).not.toBeCalled();
    vi.advanceTimersByTime(200);
    expect(begun).toBeCalledTimes(1);
    expect(listening()).toBe(0);
    load();
    expect(begun).toBeCalledTimes(1);

    const loaded = page([{}]);
    loaded.reach("interactive");
    loaded.reach("complete");
    vi.advanceTimersByTime(60_000);
    expect(loaded.begun).toBeCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("begins with what there is when a script keeps the rest of the document back", () => {
  vi.useFakeTimers();
  try {
    const { begun, body, listening } = page();
    vi.advanceTimersByTime(10_000);
    expect(begun).not.toBeCalled();
    body();
    vi.advanceTimersByTime(3_000);
    expect(begun).toBeCalledTimes(1);
    expect(listening()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(begun).toBeCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for a stylesheet that keeps a script and the paint back, however long", () => {
  vi.useFakeTimers();
  try {
    const { begun, body, settle, links } = page([{}]);
    body();
    vi.advanceTimersByTime(10_000);
    expect(begun).not.toBeCalled();
    settle("load", links[0]);
    expect(begun).toBeCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("gives the stylesheets of a parsed document a time of their own", () => {
  vi.useFakeTimers();
  try {
    const { begun, reach } = page([{}]);
    vi.advanceTimersByTime(2_000);
    reach("interactive");
    vi.advanceTimersByTime(2_900);
    expect(begun).not.toBeCalled();
    vi.advanceTimersByTime(200);
    expect(begun).toBeCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("reads nothing through what the page has put in place of the browser's own", () => {
  const {
    begun,
    reach,
    settle,
    links,
    listening: _,
    ...of
  } = page([{}, { media: "screen" }], [{}]);
  const read = vi.fn();
  for (const Interface of [of.Document, of.Event, of.NodeList, of.MediaQueryList, of.Node])
    for (const name of Object.getOwnPropertyNames(Interface.prototype))
      if (name !== "constructor") Object.defineProperty(Interface.prototype, name, { get: read });
  for (const name of ["sheet", "disabled", "media"])
    Object.defineProperty(of.HTMLLinkElement.prototype, name, { get: read });
  reach("interactive");
  for (const link of links) settle("load", link);
  expect(begun).toBeCalledTimes(1);
  expect(read).not.toBeCalled();
});
