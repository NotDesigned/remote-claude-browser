import { expect, it, vi } from "vitest";
import { followNaturalSizes } from "./natural-size";

/** A realm whose pictures change by hand; `lay` runs the observers, as a frame of the page does. */
function realm() {
  class Picture {
    constructor(
      public width = 0,
      public height = 0,
    ) {}
    get naturalWidth() {
      return this.width;
    }
    get naturalHeight() {
      return this.height;
    }
  }
  class Entry {
    constructor(private readonly of: Picture) {}
    get target() {
      return this.of;
    }
  }
  const observed: Picture[] = [];
  let lay = (_changed: Picture[]) => {};
  class Observer {
    constructor(callback: (entries: Entry[]) => void) {
      lay = (changed) => callback(changed.map((picture) => new Entry(picture)));
    }
    observe(picture: Picture) {
      observed.push(picture);
    }
  }
  const window = {
    HTMLImageElement: Picture,
    ResizeObserver: Observer,
    ResizeObserverEntry: Entry,
  } as unknown as Window & typeof globalThis;
  return { window, Picture, Observer, observed, lay: (...changed: Picture[]) => lay(changed) };
}

it("tells each other size once, the pictures of a frame together", () => {
  const { window, Picture, observed, lay } = realm();
  const changed = vi.fn();
  const record = followNaturalSizes(window, changed);
  const [there, coming, other] = [new Picture(30, 16), new Picture(), new Picture()];
  const pictures = [there, coming, other] as unknown as Node[];
  expect(pictures.map(record)).toEqual(["30 16", null, null]);
  // Observing tells of each that takes room.
  lay(there);
  expect(changed).not.toHaveBeenCalled();
  [coming.width, coming.height, other.width, other.height] = [300, 160, 20, 20];
  lay(coming, other);
  lay(coming);
  expect(changed.mock.calls).toEqual([
    [
      [
        { picture: coming, size: "300 160" },
        { picture: other, size: "20 20" },
      ],
    ],
  ]);
  coming.width = 0;
  lay(coming);
  expect(changed).toHaveBeenLastCalledWith([{ picture: coming, size: null }]);
  // Another snapshot has it as it is, and it is followed once.
  coming.width = 90;
  expect(record(pictures[1]!)).toBe("90 160");
  lay(coming);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(observed).toEqual([there, coming, other]);
});

it("goes by the browser's own accessors, and has no size for another element of that name", () => {
  const { window, Picture, Observer, lay } = realm();
  const record = followNaturalSizes(window, () => {});
  const touched = vi.fn();
  Object.defineProperty(Picture.prototype, "naturalWidth", { get: touched });
  Observer.prototype.observe = touched;
  const picture = new Picture(30, 16);
  expect(record(picture as unknown as Node)).toBe("30 16");
  lay(picture);
  expect(touched).not.toHaveBeenCalled();
  Object.defineProperty(Picture.prototype, "width", {
    get: () => {
      throw new TypeError("Illegal invocation");
    },
  });
  expect(record(Object.create(Picture.prototype) as Node)).toBeNull();
});
