/**
 * A page loaded before a deploy goes on with the old viewer against the new gateway, which knows it.
 * Every `hello` names the build the gateway serves; when it is not this page's own, the page says
 * so. It never reloads by itself: only the person knows when that interrupts nothing.
 */

declare const __VIEWER_BUILD__: string | undefined;

/** This bundle's build, set by vite.config.ts; "dev" for the development server and tests. */
export const VIEWER_BUILD: string = typeof __VIEWER_BUILD__ === "string" ? __VIEWER_BUILD__ : "dev";

/** Whether the gateway serves another build than this page's. */
export const isStale = (served: string | undefined, own = VIEWER_BUILD): boolean =>
  served !== undefined && own !== "dev" && served !== own;
