/**
 * Lays out each picture at the natural size it has in the page, not at that of the copy here.
 *
 * This browser's own copy comes at another moment than the page's, or never. What is read would
 * move when the page scrolls to make room for its picture, and once more for the copy. So the size
 * is written into the picture's style until the copy is here, in terms that all rules of the page
 * keep their say over (max-width, object-fit, a height of its own): the browser lays the picture
 * out as if it had come.
 */
import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  sizeOf,
  type eventWithTime,
} from "@mirror/protocol";
import type { Replayer } from "@rrweb/replay";

const ownSize = (picture: HTMLImageElement) =>
  picture.complete ? sizeOf(picture.naturalWidth, picture.naturalHeight) : null;

const attributesOf = (recorded: unknown) =>
  (recorded as { attributes?: Record<string, unknown> } | null)?.attributes ?? {};

const isPicture = (node: Node | null): node is HTMLImageElement => node?.nodeName === "IMG";

/**
 * `holding` makes a change of the layout that is none of the page's, and keeps what is in sight in
 * its place.
 */
export function naturalSizeReplay(holding: (change: () => void) => void) {
  /** The size of each picture that the page has. */
  const sizes = new WeakMap<Node, string>();
  /** What is written into the style of those whose copy is not here. */
  const written = new WeakMap<Node, Map<string, string>>();
  /** Those that need a look at how the page lays them out. */
  const unsettled = new Set<HTMLImageElement>();
  /** Those whose copy came, or failed, since the last frame. */
  const arrived = new Set<HTMLImageElement>();

  const write = (picture: HTMLImageElement, property: string, value: string) => {
    if (picture.style.getPropertyValue(property) !== "") return;
    picture.style.setProperty(property, value);
    written.get(picture)!.set(property, picture.style.getPropertyValue(property));
  };

  const layOut = (picture: HTMLImageElement) => {
    if (!written.has(picture))
      for (const event of ["load", "error"])
        picture.addEventListener(event, () => {
          if (written.get(picture)!.size === 0) return;
          if (arrived.size === 0) requestAnimationFrame(() => holding(takeIn));
          arrived.add(picture);
        });
    // The page may have written its own over it since.
    for (const [property, value] of written.get(picture) ?? [])
      if (picture.style.getPropertyValue(property) === value)
        picture.style.removeProperty(property);
    written.set(picture, new Map());
    unsettled.delete(picture);
    const size = sizes.get(picture);
    if (size === undefined ? picture.complete : size === ownSize(picture)) return;
    if (size !== undefined) {
      write(picture, "contain", "size");
      write(picture, "contain-intrinsic-size", size.replace(/\S+/g, "$&px"));
    }
    unsettled.add(picture);
  };

  const settle = () => {
    const pictures = [...unsettled].map((picture) => {
      const size = sizes.get(picture);
      // What the page has no picture for yet has no room there. The copy is not to make any: it can
      // be here before the page says that it has got its own.
      if (size === undefined)
        return { picture, empty: !picture.clientWidth || !picture.clientHeight };
      // A rule of the page can give it another ratio.
      const style = picture.ownerDocument.defaultView?.getComputedStyle(picture);
      return { picture, ratio: style?.aspectRatio.startsWith("auto") && size.replace(" ", " / ") };
    });
    unsettled.clear();
    for (const { picture, empty, ratio } of pictures) {
      if (empty) write(picture, "contain", "size");
      if (ratio) write(picture, "aspect-ratio", `auto ${ratio}`);
    }
  };

  const takeIn = () => {
    arrived.forEach(layOut);
    arrived.clear();
    settle();
  };

  const say = (picture: HTMLImageElement, size: string | null) => {
    if (size === null) sizes.delete(picture);
    else sizes.set(picture, size);
    layOut(picture);
  };

  return {
    /** Also to be called before a snapshot's scrollers are put where the page has them. */
    settle,
    onBuild(node: Node, { replayer }: { replayer: Pick<Replayer, "getMirror"> }) {
      // A frame's document, whose scrollers are next.
      if (node.nodeType === 9) return settle();
      if (!isPicture(node)) return;
      const size = attributesOf(replayer.getMirror().getMeta(node))[NATURAL_SIZE];
      say(node, (size as string | undefined) ?? null);
    },
    handler(
      event: eventWithTime,
      _isSync: boolean,
      { replayer }: { replayer: Pick<Replayer, "getMirror"> },
    ) {
      if (
        event.type === EventType.IncrementalSnapshot &&
        event.data.source === IncrementalSource.Mutation
      )
        for (const mutation of event.data.attributes) {
          const picture = replayer.getMirror().getNode(mutation.id);
          if (!isPicture(picture)) continue;
          const size = attributesOf(mutation)[NATURAL_SIZE];
          if (size !== undefined) say(picture, size as string | null);
          // Another source leaves it the size it had, and a new style is without what was written.
          else layOut(picture);
        }
      settle();
    },
  };
}
