export interface Screen {
  width: number;
  height: number;
}

export const DEFAULT_SCREEN: Screen = { width: 1920, height: 1080 };

/** Screen dimensions use the logical page viewport before capture magnification. */
export function screenMetrics(
  width: number,
  height: number,
  mobile: boolean,
  screen: Screen = DEFAULT_SCREEN,
) {
  return {
    screenWidth: mobile ? width : Math.max(screen.width, width),
    screenHeight: mobile ? height : Math.max(screen.height, height),
    positionX: 0,
    positionY: 0,
  };
}

export interface PageGeometry {
  w: number;
  h: number;
  dpr: number;
  /** Browser zoom: the window is larger by it, and the page still lays out at the same size. */
  zoom: number;
  /** The picture is read off the display, where only browser zoom can add density. */
  grabbing: boolean;
}

export interface PagePlatform {
  /** The page lays out as on a phone, following its viewport meta tag. */
  mobile?: boolean | undefined;
  /** The account's screen. */
  screen?: Screen | undefined;
  /** True when the browser engine owns screen metrics natively (AliasMode personas). */
  nativeScreen?: boolean | undefined;
}

/** How a page is given a geometry: the size of its window's contents, or a device override. */
export function pageMetrics(
  { w, h, dpr, zoom, grabbing }: PageGeometry,
  { mobile = false, screen = DEFAULT_SCREEN, nativeScreen = false }: PagePlatform,
) {
  const width = Math.round(w * zoom);
  const height = Math.round(h * zoom);
  return {
    width,
    height,
    /** The window alone can show it: no override, so inner and outer sizes stay consistent. */
    fitsWindow:
      nativeScreen &&
      !mobile &&
      zoom <= 1 &&
      !grabbing &&
      width >= 520 &&
      height >= 240 &&
      width <= screen.width &&
      height <= screen.height,
    /** For Emulation.setDeviceMetricsOverride. */
    override: {
      width,
      height,
      deviceScaleFactor: zoom > 1 || grabbing ? 1 : dpr,
      // Browser zoom has no effect on a mobile viewport. The layout is the same width either way.
      mobile: mobile && zoom <= 1,
      // Its scrollbars take no room, as they take none without a zoom.
      ...(mobile && zoom > 1 && { scrollbarType: "overlay" as const }),
      ...(nativeScreen && !mobile ? {} : screenMetrics(w, h, mobile, screen)),
    },
  };
}
