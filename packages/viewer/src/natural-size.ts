/**
 * Lays out each picture at the natural size it has in the page, not at that of the copy here.
 *
 * This browser's own copy comes at another moment than the page's, or never. What is read would
 * move when the page scrolls to make room for its picture, and once more for the copy. So the size
 * is written into the picture's style until the copy is here, in terms that the page's rules keep
 * their say over (max-width, object-fit, a height of its own): the browser lays the picture out as if
 * it had come, and shows as much of it as there is. Only a rule about the style attribute itself
 * (`img:not([style])`) is off until then.
 *
 * Where the copy failed, Chromium no longer lays out a picture but a box like any other, or a line of
 * its words. There an empty picture of that size takes its place.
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

/** As large as the picture that is missing, with the page's words for it. */
const standIn = (size: string, words: string) => {
  const [width, height] = size.split(" ");
  const text = words.replace(/\p{C}/gu, " ").replace(/[&<]/g, (sign) => `&#${sign.charCodeAt(0)};`);
  return `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect width="100%" height="100%" fill="none" stroke="gray"/>` +
      `<text x="8" y="20" fill="gray" font-family="sans-serif" font-size="14">${text}</text></svg>`,
  )}")`;
};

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
  /** Those that are still to be written to. */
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
    const own = [...(written.get(picture) ?? [])].filter(
      ([property, value]) => picture.style.getPropertyValue(property) === value,
    );
    for (const [property] of own) picture.style.removeProperty(property);
    if (own.length > 0 && picture.style.length === 0) picture.removeAttribute("style");
    written.set(picture, new Map());
    const size = sizes.get(picture);
    if (size === undefined ? picture.complete : size === ownSize(picture))
      unsettled.delete(picture);
    else unsettled.add(picture);
  };

  /** What is to be written for it, by how the page lays it out. */
  const rulesFor = (picture: HTMLImageElement): [property: string, value: string][] => {
    const size = sizes.get(picture);
    // What the page has no picture for yet has no room there. The copy is not to make any: it can
    // be here before the page says that it has got its own.
    if (size === undefined)
      return picture.clientWidth && picture.clientHeight ? [] : [["contain", "size"]];
    const style = picture.ownerDocument.defaultView?.getComputedStyle(picture);
    // A rule of the page can show something else there.
    if (style?.content !== "normal") return [];
    if (picture.complete && ownSize(picture) === null) {
      const rules: [string, string][] = [["content", standIn(size, picture.alt)]];
      if (style.display === "inline") rules.push(["display", "inline-block"]);
      return rules;
    }
    const rules: [string, string][] = [
      ["contain", "size"],
      ["contain-intrinsic-size", size.replace(/\S+/g, "$&px")],
    ];
    // A rule can give it another ratio.
    if (style.aspectRatio.startsWith("auto"))
      rules.push(["aspect-ratio", `auto ${size.replace(" ", " / ")}`]);
    return rules;
  };

  const settle = () => {
    // Each is asked how it is laid out before any is changed.
    const pictures = [...unsettled].map((picture) => ({ picture, rules: rulesFor(picture) }));
    unsettled.clear();
    for (const { picture, rules } of pictures)
      for (const [property, value] of rules) write(picture, property, value);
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
