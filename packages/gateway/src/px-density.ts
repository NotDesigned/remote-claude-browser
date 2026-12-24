/**
 * How many pixels a picture has for each CSS pixel of its page.
 *
 * Text is sharp when each pixel of the picture is one of the viewer's screen. In between it is nearly
 * as soft as well below that, and costs nearly as much, so there are two: the screen's own density
 * where the server has the time for it, and a lean one.
 *
 * Which of the two is settled as a picture begins. Another density is another size of the browser's
 * window: whoever reads would see the page stop, stretch and jump.
 */

/**
 * The most pixels a picture of the screen's own density may have. A server with four slow processors
 * (2.2 GHz) and nothing else to do answers a press 7 % later with 4.7 million than with 2.6, and
 * 25 % later with 7.6.
 */
const MOST_PIXELS = 5_500_000;
/** What a colour for each pixel costs beside one for every four, in pixels of the latter. */
const FULL_COLOUR = 1.5;
/** Of all processors of the server, in percent. A picture of twice the pixels takes 10 to 15 more. */
const BUSY_PERCENT = 60;

interface Viewport {
  w: number;
  h: number;
  dpr: number;
}

const pixelsOf = ({ w, h, dpr }: Viewport): number => w * h * dpr * dpr;

/** `busy` is null where that is not known, as before the second reading. */
export function startsLean(viewport: Viewport | null, busy: number | null): boolean {
  if ((busy ?? 0) > BUSY_PERCENT) return true;
  return viewport !== null && pixelsOf(viewport) > MOST_PIXELS;
}

export const leanDensity = (dpr: number): number => (dpr > 2 ? 2 : Math.min(dpr, 1.5));

/**
 * Whether each pixel of a picture that is not lean has a colour of its own. Thin strokes, as those of
 * code, are pale without; at two pixels for one they are wide enough for the shared ones.
 */
export function fullColourFor(viewport: Viewport): boolean {
  return viewport.dpr < 2 && pixelsOf(viewport) * FULL_COLOUR <= MOST_PIXELS;
}
