/**
 * The natural size of the page's pictures, as soon as the page is laid out with it.
 *
 * A picture that says no size of its own takes its room once it has come, and the page keeps what
 * is being read in place by scrolling in the same frame. The viewer's own copy comes at another
 * moment: without the size, what is read there would move for the page's scroll, and again for the
 * picture (viewer/src/natural-size.ts).
 */
import { sizeOf } from "@mirror/protocol";
import { apply } from "./captured";

const getterOf = (proto: object, name: string) =>
  Object.getOwnPropertyDescriptor(proto, name)!.get!;

/**
 * Returns what reads a picture that is being recorded, and follows it from then on. `changed` gets
 * the pictures whose size is another one than was read last, before the scroll event of the frame
 * they changed. One whose room does not depend on it is not among them.
 */
export function followNaturalSizes(
  realm: Window & typeof globalThis,
  changed: (pictures: { picture: Node; size: string | null }[]) => void,
): (picture: Node) => string | null {
  // The browser's own, taken before any page script: a page that replaces them sees nothing of this.
  const width = getterOf(realm.HTMLImageElement.prototype, "naturalWidth");
  const height = getterOf(realm.HTMLImageElement.prototype, "naturalHeight");
  const target = getterOf(realm.ResizeObserverEntry.prototype, "target");
  const { observe } = realm.ResizeObserver.prototype;
  const known = new WeakMap<Node, string | null>();
  const read = (picture: Node) => {
    try {
      return sizeOf(apply(width, picture, []) as number, apply(height, picture, []) as number);
    } catch {
      return null; // Another element of that name.
    }
  };
  const observer = new realm.ResizeObserver((entries) => {
    const pictures = entries.flatMap((entry) => {
      const picture = apply(target, entry, []) as Node;
      const size = read(picture);
      if (size === known.get(picture)) return [];
      known.set(picture, size);
      return { picture, size };
    });
    if (pictures.length > 0) changed(pictures);
  });
  return (picture) => {
    const size = read(picture);
    if (!known.has(picture)) apply(observe, observer, [picture]);
    known.set(picture, size);
    return size;
  };
}
