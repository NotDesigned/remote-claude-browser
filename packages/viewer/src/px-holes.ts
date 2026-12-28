/**
 * Holes in a picture, through which page mode's copy of the page under it is seen and pressed.
 *
 * A clip-path does both. But what a path clips a browser draws apart and masks, all of it, each time a
 * picture comes: that was a third of what an answer that streams costs a computer, and a quarter of a
 * scroll. So the picture is clear there, and an empty box over it, its glass, takes the presses beside the
 * holes: where nothing is drawn, a clip-path costs nothing.
 */
import type { Box } from "@mirror/protocol";

export interface PictureHoles {
  /** Lies over the picture, as large as it, and takes what is done to it. */
  glass: HTMLElement;
  /** Cuts out these boxes, and none of those before: the screen's CSS pixels, from the picture's corner. */
  cut(holes: readonly Box[]): void;
  /** Where a picture is drawn that is not moved, and read again whole: the canvas itself without holes. */
  whole(): HTMLCanvasElement;
  /** It has been drawn there, and is shown now. */
  drawn(): void;
  /** The canvas itself has been drawn on, as a picture that a hand moves is. */
  moved(): void;
  /** It may have another size. */
  fit(): void;
}

/** `moves`: a hand moves the picture, which is drawn anew with each frame. */
export function createPictureHoles(
  canvas: HTMLCanvasElement,
  moves: () => boolean = () => false,
): PictureHoles {
  const page = canvas.ownerDocument;
  const glass = page.createElement("div");
  glass.className = "px-glass";
  let holes: readonly Box[] = [];
  /** Where the glass has them. It says so itself in other words than it was told. */
  let clip = "";
  /** As large the picture was on the screen when they were cut. */
  let shown = { width: 0, height: 0 };
  /** What the canvas would show without them. */
  let whole: HTMLCanvasElement | null = null;

  const draw = (from: HTMLCanvasElement, to: HTMLCanvasElement) => {
    // This clears it, too.
    if (to.width !== from.width) to.width = from.width;
    if (to.height !== from.height) to.height = from.height;
    to.getContext("2d")?.drawImage(from, 0, 0);
  };
  const moved = () => {
    const [across, down] = [canvas.width / shown.width, canvas.height / shown.height];
    const context = holes.length > 0 ? canvas.getContext("2d") : null;
    for (const { x, y, w, h } of holes) {
      const [left, top] = [Math.round(x * across), Math.round(y * down)];
      const [right, bottom] = [Math.round((x + w) * across), Math.round((y + h) * down)];
      context?.clearRect(left, top, right - left, bottom - top);
    }
  };
  const drawn = () => {
    if (whole !== null) draw(whole, canvas);
    moved();
  };
  return {
    glass,
    cut(next) {
      const { width, height } = canvas.getBoundingClientRect();
      const path = next.map(({ x, y, w, h }) => `M${x} ${y}h${w}v${h}h${-w}z`).join("");
      const [right, bottom] = [Math.ceil(width), Math.ceil(height)];
      const last = clip;
      clip = path && `path(evenodd, "M0 0h${right}v${bottom}h${-right}z${path}")`;
      if (clip === last) return;
      glass.style.clipPath = clip;
      if (whole === null && next.length > 0) draw(canvas, (whole = page.createElement("canvas")));
      holes = next;
      shown = { width, height };
      // One that moves is drawn with the next frame, from what came last.
      if (!moves()) drawn();
      if (next.length === 0) whole = null;
    },
    whole: () => whole ?? canvas,
    drawn,
    moved,
    fit() {
      const shape = `${canvas.width} / ${canvas.height}`;
      if (glass.style.aspectRatio !== shape) glass.style.aspectRatio = shape;
      if (glass.style.width !== canvas.style.width) glass.style.width = canvas.style.width;
    },
  };
}
