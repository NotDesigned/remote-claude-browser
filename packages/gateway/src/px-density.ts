/**
 * How many pixels a picture has for each CSS pixel of its page.
 *
 * Text is sharp when each pixel of the picture is one of the viewer's screen, and soft at any density
 * in between. So a screen of two for one gets two where the server has the time for it, and one and a
 * half where not. On four processors of 2.2 GHz a laptop's picture answers a press as quickly at two
 * (185 ms) while the rest of the server takes 15 %, and 100 ms later while it takes 45 %.
 *
 * A phone gets nearly two whatever its screen has. That takes no more time than one and a half, as its
 * page is small; at three a scroll has half the pictures.
 *
 * Whether the server is busy is settled as a picture begins. Another density is another size of the
 * browser's window: whoever reads would see the page stop, stretch and jump.
 */
const MOST = 2;
const LEAN = 1.5;

/** The most pixels a picture may have that is not lean: 1440x815 at two for one has 4.7 million. */
const MOST_PIXELS = 5_500_000;
/** Narrower than this is a phone. */
const PHONE_WIDTH = 480;
/**
 * The most pixels a phone's picture is wide. A new page has the whole window for a moment, until it has
 * its zoom, and many sites lay out for a tablet from 768 on.
 */
const PHONE_PICTURE_WIDTH = 760;
/** What a colour for each pixel costs beside one for every four, in pixels of the latter. */
const FULL_COLOUR = 1.5;
/** Of all processors of the server, in percent, as a picture begins. */
const BUSY_PERCENT = 35;

interface Viewport {
  w: number;
  h: number;
  dpr: number;
}

const pixelsOf = ({ w, h, dpr }: Viewport): number => w * h * Math.min(dpr, MOST) ** 2;

/** `percent` is null where that is not known, as before the second reading. */
export const isBusy = (percent: number | null): boolean => (percent ?? 0) > BUSY_PERCENT;

export function densityFor(viewport: Viewport, busy: boolean): number {
  const { w, dpr } = viewport;
  if (w < PHONE_WIDTH) return Math.min(dpr, MOST, PHONE_PICTURE_WIDTH / w);
  const lean = busy || pixelsOf(viewport) > MOST_PIXELS;
  return Math.min(dpr, lean ? LEAN : MOST);
}

/**
 * Whether each pixel of the picture has a colour of its own. Thin strokes, as those of code, are pale
 * without; at two pixels for one they are wide enough for the shared ones. A press is answered as
 * quickly with it on a busy server, too.
 */
export const fullColourFor = (viewport: Viewport): boolean =>
  viewport.dpr < 2 && pixelsOf(viewport) * FULL_COLOUR <= MOST_PIXELS;
