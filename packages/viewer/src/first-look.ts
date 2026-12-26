/**
 * A copy that has just been built is shown once its stylesheets are there, as a page is in a
 * browser: until then it would be bare text. Those whose rules the page itself cannot read, as of
 * another host, are links in the copy too, and the viewer fetches them after it.
 */

/** Nobody is kept from the page for longer by one that does not come. */
const LONGEST_WAIT_MS = 5_000;
/** The addresses of those that did not: a page is built anew often, and waits for them once. */
const tooLate = new Set<string>();

/** A sheet on its way that counts here: not one for print, nor an alternate or a disabled one. */
function isAwaited(link: HTMLLinkElement): boolean {
  const { media, relList, sheet, disabled, isConnected } = link;
  return (
    sheet === null &&
    !disabled &&
    isConnected &&
    link.href !== "" &&
    !tooLate.has(link.href) &&
    !relList.contains("alternate") &&
    (media === "" || link.ownerDocument.defaultView?.matchMedia(media).matches === true)
  );
}

/** Calls `shown` once all of them have come or failed; false, without a call, when none is awaited. */
export function awaitStylesheets(doc: Document, shown: () => void): boolean {
  const awaited = new Set(
    [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].filter(isAwaited),
  );
  if (awaited.size === 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = ({ target }: Event) => {
    awaited.delete(target as HTMLLinkElement);
    // The page may have taken another away meanwhile, of which no event tells.
    for (const link of awaited) if (!isAwaited(link)) awaited.delete(link);
    if (awaited.size === 0) end();
  };
  const end = () => {
    clearTimeout(timer);
    for (const type of ["load", "error"]) doc.removeEventListener(type, settle, true);
    shown();
  };
  // Neither event bubbles, but both are seen on their way down.
  for (const type of ["load", "error"]) doc.addEventListener(type, settle, true);
  timer = setTimeout(() => {
    for (const { href } of awaited) tooLate.add(href);
    end();
  }, LONGEST_WAIT_MS);
  return true;
}
