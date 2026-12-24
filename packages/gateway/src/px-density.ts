/**
 * How many pixels a picture has for each CSS pixel of its page.
 *
 * Text is sharp when each pixel of the picture is one of the viewer's screen, and soft at any density
 * in between. So a screen of two for one gets two where the server has the time for it, and one and a
 * half where not. Measured on four processors of 2.2 GHz with one picture on a laptop: a press is
 * answered 40 ms later at two, and a scroll has 13 to 17 pictures a second instead of 17 to 23.
 *
 * A phone of three for one gets two. That takes no more time than one and a half, as its page is
 * small; at three a scroll has half the pictures.
 *
 * Whether the server is busy is settled as a picture begins. Another density is another size of the
 * browser's window: whoever reads would see the page stop, stretch and jump.
 */
const MOST = 2;
const LEAN = 1.5;

/** The most pixels a picture may have that is not lean: 1440x815 at two for one has 4.7 million. */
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

const pixelsOf = ({ w, h, dpr }: Viewport): number => w * h * Math.min(dpr, MOST) ** 2;

/** `percent` is null where that is not known, as before the second reading. */
export const isBusy = (percent: number | null): boolean => (percent ?? 0) > BUSY_PERCENT;

export function densityFor(viewport: Viewport, busy: boolean): number {
  // A phone has few pixels even at two for one, and is never leaner.
  if (viewport.dpr > MOST) return MOST;
  const lean = busy || pixelsOf(viewport) > MOST_PIXELS;
  return Math.min(viewport.dpr, lean ? LEAN : MOST);
}

/**
 * Whether each pixel of the picture has a colour of its own. Thin strokes, as those of code, are pale
 * without; at two pixels for one they are wide enough for the shared ones.
 */
export const fullColourFor = (viewport: Viewport, busy: boolean): boolean =>
  !busy && viewport.dpr < 2 && pixelsOf(viewport) * FULL_COLOUR <= MOST_PIXELS;
