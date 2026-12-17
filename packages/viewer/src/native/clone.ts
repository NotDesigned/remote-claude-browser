/**
 * Copies what a replayed element shows into the viewer's own document, for the native view to lay
 * out with its own styles. The page's styles stay behind, so whatever they hid is left out here,
 * and only attributes that carry content or meaning come along. Each copy remembers its source so
 * a tap on it can be sent to the remote page.
 */

const SKIPPED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "canvas",
  "link",
  "meta",
  "object",
  "embed",
  "video",
  "audio",
]);

const HTML_ATTRIBUTES = new Set([
  "alt",
  "title",
  "colspan",
  "rowspan",
  "start",
  "type",
  "role",
  "class",
  "lang",
  "dir",
  "open",
  "disabled",
  "checked",
  "data-testid",
  "data-state",
  "aria-label",
  "aria-expanded",
  "aria-checked",
  "aria-selected",
  "aria-pressed",
  "aria-disabled",
]);

const SVG = "http://www.w3.org/2000/svg";

/** What a tap on the copy should press on the page. */
export const TAPPABLE =
  "button,a[href],summary,label,input,select,[role='button'],[role='menuitem'],[role='tab'],[role='checkbox'],[role='radio'],[role='switch'],[role='option']";

export interface Copy {
  element: Element;
  /** The replay element each copied element stands for. */
  sources: WeakMap<Node, Element>;
}

export interface CopyOptions {
  /** Whether a replayed element is shown; the default asks the browser. */
  shown?(element: Element): boolean;
}

/** What a tap on a copy presses: the replay element, and its node id for a later replay. */
export interface TapTarget {
  source: Element;
  copy: Element;
}

function shownByDefault(element: Element): boolean {
  const check = (element as Element & { checkVisibility?(options?: object): boolean })
    .checkVisibility;
  if (typeof check === "function") return check.call(element, { visibilityProperty: true });
  return element.getClientRects().length > 0;
}

function hiddenForReaders(element: Element): boolean {
  const name = element.getAttribute("class") ?? "";
  return /(^|\s)sr-only(\s|$)/.test(name);
}

export function copyShown(
  source: Element,
  into: Document,
  options: CopyOptions = {},
  sources: WeakMap<Node, Element> = new WeakMap(),
): Copy {
  const shown = options.shown ?? shownByDefault;
  const copyElement = (element: Element): Element | null => {
    const name = element.localName;
    if (SKIPPED.has(name) || hiddenForReaders(element)) return null;
    const svg = element.namespaceURI === SVG;
    // Inside an SVG the browser does not say what is shown; the drawing comes whole.
    if (!svg && element !== source && !shown(element)) return null;
    const copy = svg ? into.createElementNS(SVG, name) : into.createElement(name);
    for (const attribute of [...element.attributes]) {
      const key = attribute.name;
      if (key.startsWith("on") || key === "style" || key === "id") continue;
      if (svg ? key !== "href" && key !== "xlink:href" : HTML_ATTRIBUTES.has(key))
        copy.setAttribute(key, attribute.value);
    }
    if (!svg) {
      // Resolved against the replay, where relative addresses mean the page's own.
      if (name === "a" && (element as HTMLAnchorElement).href)
        copy.setAttribute("href", (element as HTMLAnchorElement).href);
      if (name === "img" && (element as HTMLImageElement).src)
        copy.setAttribute(
          "src",
          (element as HTMLImageElement).currentSrc || (element as HTMLImageElement).src,
        );
      if (name === "input" && (element as HTMLInputElement).checked)
        copy.setAttribute("checked", "");
    }
    sources.set(copy, element);
    for (const child of element.childNodes) {
      if (child.nodeType === 3) copy.appendChild(into.createTextNode(child.textContent ?? ""));
      else if (child.nodeType === 1) {
        const inner = copyElement(child as Element);
        if (inner !== null) copy.appendChild(inner);
      }
    }
    return copy;
  };
  const element = copyElement(source) ?? into.createElement("div");
  return { element, sources };
}

/**
 * The replay element a tap on this copy presses: the nearest control the copy stands in for, or a
 * status row whose button the page stretches over the whole row (claude.ai's tool rows open that
 * way; the button's own box is empty, so the press goes to the row's middle).
 */
export function tapSource(target: Element, sources: WeakMap<Node, Element>): TapTarget | null {
  for (let at: Element | null = target, depth = 0; at !== null && depth < 8; depth++) {
    const source = sources.get(at);
    if (source !== undefined) {
      if (source.matches(TAPPABLE)) return { source, copy: at };
      const stretched = [...source.children].find(
        (child) =>
          child.localName === "button" &&
          /(^|\s)cds-row-stretch(\s|$)/.test(child.getAttribute("class") ?? ""),
      );
      // Its own box is empty: the page lays the press area over the whole row.
      if (stretched !== undefined) return { source, copy: at };
    }
    at = at.parentElement;
  }
  return null;
}
