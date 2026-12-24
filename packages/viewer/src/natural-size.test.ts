// @vitest-environment node
import { EventType, IncrementalSource, NATURAL_SIZE, type eventWithTime } from "@mirror/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { naturalSizeReplay } from "./natural-size";

/** What a browser does with it: packages/agent/test/pictures.acceptance.mjs. */
class Picture {
  readonly nodeName = "IMG";
  readonly nodeType = 1;
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  clientWidth = 0;
  clientHeight = 0;
  /** What a rule of the page says. */
  ratio = "auto";
  readonly rules = new Map<string, string>();
  readonly style = {
    getPropertyValue: (name: string) => this.rules.get(name) ?? "",
    setProperty: (name: string, value: string) => void this.rules.set(name, value),
    removeProperty: (name: string) => void this.rules.delete(name),
  };
  readonly listeners: Record<string, () => void> = {};
  readonly ownerDocument = {
    defaultView: { getComputedStyle: () => ({ aspectRatio: this.ratio }) },
  };
  addEventListener(name: string, listener: () => void) {
    this.listeners[name] = listener;
  }
  arrive(width: number, height: number) {
    this.complete = true;
    [this.naturalWidth, this.naturalHeight] = [width, height];
    this.listeners[width > 0 ? "load" : "error"]!();
    frames.splice(0).forEach((frame) => frame());
  }
  get says() {
    return Object.fromEntries(this.rules);
  }
}
const frames: (() => void)[] = [];
beforeEach(() => vi.stubGlobal("requestAnimationFrame", (frame: () => void) => frames.push(frame)));
afterEach(() => vi.unstubAllGlobals());

const AS_IF_HERE = {
  contain: "size",
  "contain-intrinsic-size": "300px 160px",
  "aspect-ratio": "auto 300 / 160",
};

function replay(picture: Picture, recorded: string | null) {
  const holding = vi.fn((change: () => void) => change());
  const plugin = naturalSizeReplay(holding);
  const attributes = recorded === null ? {} : { [NATURAL_SIZE]: recorded };
  const replayer = {
    getMirror: () => ({ getNode: () => picture, getMeta: () => ({ attributes }) }),
  } as unknown as Parameters<typeof plugin.onBuild>[1]["replayer"];
  plugin.onBuild(picture as unknown as Node, { replayer });
  plugin.settle();
  const change = (attributes: Record<string, unknown>) =>
    plugin.handler(
      {
        type: EventType.IncrementalSnapshot,
        data: { source: IncrementalSource.Mutation, attributes: [{ id: 2, attributes }] },
      } as unknown as eventWithTime,
      false,
      { replayer },
    );
  return { holding, change };
}

it("lays a picture out as the page has it until its copy is here", () => {
  const picture = new Picture();
  const { holding } = replay(picture, "300 160");
  expect(picture.says).toEqual(AS_IF_HERE);
  picture.arrive(300, 160);
  expect(picture.says).toEqual({});
  expect(holding).toHaveBeenCalledOnce();
});

it("keeps the page's layout over a copy that failed, or is another one", () => {
  for (const [width, height] of [
    [0, 0],
    [299, 160],
  ] as const) {
    const picture = new Picture();
    replay(picture, "300 160");
    picture.arrive(width, height);
    expect(picture.says).toEqual(AS_IF_HERE);
  }
});

it("gives a picture that is early no room before the page has it, unless the page never says", () => {
  const picture = new Picture();
  const { change } = replay(picture, null);
  expect(picture.says).toEqual({ contain: "size" });
  change({ [NATURAL_SIZE]: "300 160" });
  expect(picture.says).toEqual(AS_IF_HERE);

  const early = new Picture();
  const { holding } = replay(early, null);
  early.arrive(300, 160);
  expect(early.says).toEqual({});
  expect(holding).toHaveBeenCalledOnce();

  // One with a room of its own is shown as it comes.
  const fixed = new Picture();
  [fixed.clientWidth, fixed.clientHeight] = [40, 40];
  replay(fixed, null);
  expect(fixed.says).toEqual({});
});

it("leaves the page its own ratio, in a rule or in the style", () => {
  const ruled = new Picture();
  ruled.ratio = "1 / 1";
  replay(ruled, "300 160");
  expect(ruled.says).not.toHaveProperty("aspect-ratio");

  const styled = new Picture();
  styled.rules.set("aspect-ratio", "2 / 1");
  styled.ratio = "2 / 1";
  replay(styled, "300 160");
  styled.arrive(300, 160);
  expect(styled.says).toEqual({ "aspect-ratio": "2 / 1" });
});

it("follows another source and a new style, and forgets a picture the page lost", () => {
  const picture = new Picture();
  const { change } = replay(picture, "300 160");
  picture.arrive(300, 160);
  // The old picture's room, until the page says the new one's.
  picture.complete = false;
  change({ src: "b.png" });
  expect(picture.says).toEqual(AS_IF_HERE);
  picture.rules.clear();
  picture.rules.set("color", "red");
  change({ style: "color: red" });
  expect(picture.says).toEqual({ color: "red", ...AS_IF_HERE });
  // Written by the page itself.
  picture.rules.set("aspect-ratio", "3 / 1");
  picture.ratio = "3 / 1";
  change({ style: { "aspect-ratio": "3 / 1" } });
  expect(picture.says).toMatchObject({ "aspect-ratio": "3 / 1" });
  picture.complete = true;
  change({ [NATURAL_SIZE]: null });
  expect(picture.says).toEqual({ color: "red", "aspect-ratio": "3 / 1" });
});
