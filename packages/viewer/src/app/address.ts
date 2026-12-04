/**
 * Rewrites this page's address in place: the same history entry and state, and nothing reloads. A
 * URL gives its path, query and fragment (it is always on this site); a string is used as it is.
 */
export function replaceAddress(url: URL | string): void {
  const address = typeof url === "string" ? url : `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", address);
}
