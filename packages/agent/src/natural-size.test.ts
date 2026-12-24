import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  type PictureSizes,
  type eventWithTime,
} from "@mirror/protocol";
import { expect, it, vi } from "vitest";
import { followNaturalSizes, type PictureDom } from "./natural-size";

/** The page's realm, and the pictures in it by their ids. */
function realm(dom: Partial<PictureDom> = {}) {
  class Target {
    readonly listeners = new Map<string, () => void>();
    addEventListener(type: string, listener: () => void) {
      this.listeners.set(type, listener);
    }
  }
  class Picture extends Target {
    width = 0;
    height = 0;
    complete_ = false;
    get naturalWidth() {
      return this.width;
    }
    get naturalHeight() {
      return this.height;
    }
    get complete() {
      return this.complete_;
    }
    /** Its file, or the first part of it; `false`: its address is another one now. */
    has(size: [number, number] | false, complete = size !== false) {
      [this.width, this.height] = size || [0, 0];
      this.complete_ = complete;
      return this;
    }
    says(type: "load" | "error") {
      this.listeners.get(type)!.call(this);
    }
  }
  const pictures = new Map<number, Picture>();
  const frames: (() => void)[] = [];
  const tell = vi.fn<(event: eventWithTime) => void>();
  const sizes = followNaturalSizes(
    { EventTarget: Target, HTMLImageElement: Picture } as unknown as Window & typeof globalThis,
    {
      nodeOf: (id) => (pictures.get(id) as unknown as Node | undefined) ?? null,
      tell,
      dom: {
        parent: () => null,
        unanchored: () => false,
        nextFrame: (then) => void frames.push(then),
        ...dom,
      },
    },
  );
  return {
    Target,
    Picture,
    sizes,
    pictures,
    add(id: number, picture = new Picture()) {
      pictures.set(id, picture);
      return [picture, sizes.record(picture as unknown as Node, id)] as const;
    },
    frame: () => frames.splice(0).forEach((then) => then()),
    /** What was told since the last time, an array for each event. */
    told: () =>
      tell.mock.calls
        .splice(0)
        .map(([{ data }]) =>
          (
            data as unknown as { attributes: { id: number; attributes: Record<string, string> }[] }
          ).attributes.map(({ id, attributes }) => [id, attributes[NATURAL_SIZE]]),
        ),
    tell,
  };
}
const event = (data: object) =>
  ({ type: EventType.IncrementalSnapshot, data, timestamp: 1 }) as unknown as eventWithTime;
const scroll = event({ source: IncrementalSource.Scroll, id: 1, x: 0, y: 300 });
const change = (...ids: number[]) =>
  event({
    source: IncrementalSource.Mutation,
    attributes: ids.map((id) => ({ id, attributes: {} })),
  });

it("tells a picture's size when its file has come, with those that came along with it", () => {
  const { Picture, sizes, add, told } = realm();
  expect(add(1, new Picture().has([30, 16]))[1]).toBe("30 16");
  const [first, before] = add(2);
  const [second] = add(3);
  expect(before).toBeNull();
  first.has([300, 160]);
  second.has([20, 20]);
  first.says("load");
  expect(told()).toEqual([
    [
      [2, "300 160"],
      [3, "20 20"],
    ],
  ]);
  second.says("load");
  sizes.before(scroll);
  expect(told()).toEqual([]);
});

it("tells it before whatever the page does with one that is only partly here", () => {
  const { sizes, add, told } = realm();
  const [picture] = add(1);
  sizes.before(scroll);
  expect(told()).toEqual([]);
  picture.has([300, 160], false);
  sizes.before(scroll);
  expect(told()).toEqual([[[1, "300 160"]]]);
  picture.has([300, 160]).says("load");
  expect(told()).toEqual([]);
});

it("keeps the size of a picture until the one that replaces it is all here", () => {
  const { sizes, add, told } = realm();
  const [picture] = add(1);
  picture.has([300, 160]).says("load");
  told();
  picture.has(false);
  sizes.before(change(1));
  // Also in a snapshot taken meanwhile, and with the head of the next one there.
  expect(add(1, picture)[1]).toBe("300 160");
  picture.has([90, 90], false);
  sizes.before(scroll);
  expect(told()).toEqual([]);
  picture.has([90, 90]);
  sizes.before(scroll);
  expect(told()).toEqual([[[1, "90 90"]]]);
  // It never came, and then the page takes the address away, which no event tells of.
  picture.has([0, 0]).says("error");
  expect(told()).toEqual([[[1, null]]]);
  picture.has([90, 90]).says("load");
  picture.has([0, 0]);
  sizes.before(change(1));
  expect(told()).toEqual([[[1, "90 90"]], [[1, null]]]);
});

it("asks all of them once the page is laid out for another window", () => {
  const { sizes, add, told, frame, pictures } = realm();
  const [picture] = add(1);
  add(2);
  picture.has([390, 200]).says("load");
  told();
  sizes.before(event({ source: IncrementalSource.ViewportResize, width: 844, height: 390 }));
  picture.has([844, 433]);
  pictures.delete(2);
  expect(told()).toEqual([]);
  frame();
  expect(told()).toEqual([[[1, "844 433"]]]);
});

it("says so when the page does not let the browser keep what is read in place", () => {
  const [list, page, free] = [{}, {}, {}] as Element[];
  const around = new Map<unknown, Element>([[list, page!]]);
  const { add, tell, Picture } = realm({
    parent: (element) => around.get(element) ?? null,
    unanchored: (element) => element === free,
  });
  const arrive = (id: number, parent: Element) => {
    const picture = new Picture();
    around.set(picture, parent);
    add(id, picture)[0].has([10, 10]).says("load");
    return (tell.mock.lastCall![0].data as PictureSizes).moves;
  };
  expect(arrive(1, list!)).toBeUndefined();
  around.set(page!, free!);
  expect(arrive(2, list!)).toBe(true);
});

it("goes by the browser's own accessors, and has no size for another element of that name", () => {
  const { Target, Picture, sizes, add, told } = realm();
  const touched = vi.fn();
  for (const name of ["naturalWidth", "complete"])
    Object.defineProperty(Picture.prototype, name, { get: touched });
  Target.prototype.addEventListener = touched;
  const [picture] = add(1, new Picture().has([30, 16]));
  picture.has([90, 90]).says("load");
  expect(touched).not.toHaveBeenCalled();
  expect(told()).toEqual([[[1, "90 90"]]]);
  Object.defineProperty(Picture.prototype, "width", {
    get: () => {
      throw new TypeError("Illegal invocation");
    },
  });
  expect(sizes.record(Object.create(Picture.prototype) as Node, 2)).toBeNull();
});
