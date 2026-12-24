/** What a page is laid out at: CSS pixels, and device pixels for each. */
export interface Viewport {
  w: number;
  h: number;
  dpr: number;
}

/**
 * The size a page gets where the viewer has this much room: no larger than the account's screen, to
 * which more room is scaled down. The viewer asks for it, and the gateway opens tabs at it before
 * that, so both have to come to the same numbers.
 */
export function viewportWithin(
  room: Viewport,
  screen: { width: number; height: number } | undefined,
): Viewport {
  const { w, h, dpr } = room;
  if (screen === undefined || w <= 0 || h <= 0) return room;
  const scale = Math.min(1, screen.width / w, screen.height / h);
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)), dpr };
}

const MAX_SIDE = 10_000;
const MAX_DPR = 10;

export function isViewport(value: unknown): value is Viewport {
  const { w, h, dpr } = (value ?? {}) as Viewport;
  const side = (length: number) => Number.isSafeInteger(length) && length > 0 && length <= MAX_SIDE;
  return side(w) && side(h) && Number.isFinite(dpr) && dpr > 0 && dpr <= MAX_DPR;
}
