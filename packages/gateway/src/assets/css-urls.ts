/**
 * Finds the URLs in stylesheet text, srcset and URL attributes, and replaces each with what
 * `rewrite` makes of its absolute form, leaving every other byte as it was. `data:` URLs and
 * fragments stay. This is parsing, not sanitizing.
 */

const CSS_WHITESPACE = /[\t\n\f\r ]/;
const IDENT_CHAR = /[A-Za-z0-9_-]/;

interface Replacement {
  start: number;
  end: number;
  value: string;
}

/** Rewrite the URL spans in a srcset while retaining every descriptor and separator byte. */
export function rewriteSrcset(
  input: string,
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): string {
  const replacements: Replacement[] = [];
  let position = 0;

  while (position < input.length) {
    while (
      position < input.length &&
      (isCssWhitespace(input[position]!) || input[position] === ",")
    ) {
      position += 1;
    }
    if (position >= input.length) break;

    const urlStart = position;
    while (position < input.length && !isCssWhitespace(input[position]!)) position += 1;
    let urlEnd = position;

    if (input[urlEnd - 1] === ",") {
      while (urlEnd > urlStart && input[urlEnd - 1] === ",") urlEnd -= 1;
    } else {
      let parentheses = 0;
      while (position < input.length) {
        const char = input[position]!;
        if (char === "(") parentheses += 1;
        else if (char === ")" && parentheses > 0) parentheses -= 1;
        else if (char === "," && parentheses === 0) {
          position += 1;
          break;
        }
        position += 1;
      }
    }

    addUrlReplacement(input, urlStart, urlEnd, replacements, rewrite, baseUrl);
  }
  return applyReplacements(input, replacements);
}

/** Parse CSS strings/comments/functions so only url() and quoted @import URL contents move. */
export function rewriteCssText(
  css: string,
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): string {
  const replacements: Replacement[] = [];
  let position = 0;

  while (position < css.length) {
    if (css.startsWith("/*", position)) {
      position = skipComment(css, position);
      continue;
    }
    const char = css[position]!;
    // As in the class .after\:content-\[\'\'\], whose quotes begin no string.
    if (char === "\\") {
      position = skipCssEscape(css, position);
      continue;
    }
    if (char === "'" || char === '"') {
      position = skipQuoted(css, position, char);
      continue;
    }

    if (char === "@" && identifierBoundary(css, position - 1)) {
      const nameEnd = readIdentifier(css, position + 1);
      if (css.slice(position + 1, nameEnd).toLowerCase() === "import") {
        let target = skipCssSpaceAndComments(css, nameEnd);
        const quote = css[target];
        if (quote === "'" || quote === '"') {
          const end = skipQuoted(css, target, quote);
          if (end <= css.length && css[end - 1] === quote) {
            addCssUrlReplacement(css, target + 1, end - 1, replacements, rewrite, baseUrl);
          }
          position = end;
          continue;
        }
      }
    }

    if (isIdentifierStart(char) && identifierBoundary(css, position - 1)) {
      const nameEnd = readIdentifier(css, position);
      const fnName = css.slice(position, nameEnd).toLowerCase();
      if (fnName === "url" && css[nameEnd] === "(") {
        const end = parseUrlFunction(css, nameEnd, replacements, rewrite, baseUrl);
        if (end !== null) {
          position = end;
          continue;
        }
      }
      if ((fnName === "image-set" || fnName === "-webkit-image-set") && css[nameEnd] === "(") {
        position = parseImageSetFunction(css, nameEnd, replacements, rewrite, baseUrl);
        continue;
      }
      position = nameEnd;
      continue;
    }
    position += 1;
  }
  return portableMaskClip(portableSupports(applyReplacements(css, replacements)));
}

function parseImageSetFunction(
  css: string,
  openParen: number,
  replacements: Replacement[],
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): number {
  let position = openParen + 1;
  let depth = 0;
  let atOptionStart = true;
  while (position < css.length) {
    if (css.startsWith("/*", position)) {
      position = skipComment(css, position);
      continue;
    }
    const ch = css[position]!;
    if (isCssWhitespace(ch)) {
      position += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuoted(css, position, ch);
      if (depth === 0 && atOptionStart && end <= css.length && css[end - 1] === ch) {
        addCssUrlReplacement(css, position + 1, end - 1, replacements, rewrite, baseUrl);
      }
      atOptionStart = false;
      position = end;
      continue;
    }
    if (depth === 0 && ch === ",") {
      atOptionStart = true;
      position += 1;
      continue;
    }
    if (isIdentifierStart(ch) && identifierBoundary(css, position - 1)) {
      const nameEnd = readIdentifier(css, position);
      const fn = css.slice(position, nameEnd).toLowerCase();
      if (fn === "url" && css[nameEnd] === "(") {
        const end = parseUrlFunction(css, nameEnd, replacements, rewrite, baseUrl);
        if (end !== null) {
          atOptionStart = false;
          position = end;
          continue;
        }
      }
      if ((fn === "image-set" || fn === "-webkit-image-set") && css[nameEnd] === "(") {
        atOptionStart = false;
        position = parseImageSetFunction(css, nameEnd, replacements, rewrite, baseUrl);
        continue;
      }
      atOptionStart = false;
      position = nameEnd;
      continue;
    }
    atOptionStart = false;
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) return position + 1;
      depth -= 1;
    }
    position += 1;
  }
  return position;
}

function parseUrlFunction(
  css: string,
  openParen: number,
  replacements: Replacement[],
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): number | null {
  let contentStart = openParen + 1;
  while (contentStart < css.length && isCssWhitespace(css[contentStart]!)) contentStart += 1;
  const quote = css[contentStart];

  if (quote === "'" || quote === '"') {
    const quotedEnd = skipQuoted(css, contentStart, quote);
    if (quotedEnd > css.length || css[quotedEnd - 1] !== quote) return null;
    const closeParen = skipCssSpaceAndComments(css, quotedEnd);
    if (css[closeParen] !== ")") return null;
    addCssUrlReplacement(css, contentStart + 1, quotedEnd - 1, replacements, rewrite, baseUrl);
    return closeParen + 1;
  }

  let position = contentStart;
  let depth = 0;
  while (position < css.length) {
    if (css.startsWith("/*", position)) {
      position = skipComment(css, position);
      continue;
    }
    if (css[position] === "\\") {
      position = skipCssEscape(css, position);
      continue;
    }
    if (css[position] === "(") depth += 1;
    else if (css[position] === ")") {
      if (depth === 0) {
        let contentEnd = position;
        while (contentEnd > contentStart && isCssWhitespace(css[contentEnd - 1]!)) contentEnd -= 1;
        addCssUrlReplacement(css, contentStart, contentEnd, replacements, rewrite, baseUrl);
        return position + 1;
      }
      depth -= 1;
    }
    position += 1;
  }
  return null;
}

function addCssUrlReplacement(
  source: string,
  start: number,
  end: number,
  replacements: Replacement[],
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): void {
  const decoded = decodeCssEscapes(source.slice(start, end));
  addResolvedReplacement(decoded, start, end, replacements, rewrite, baseUrl);
}

function addUrlReplacement(
  source: string,
  start: number,
  end: number,
  replacements: Replacement[],
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): void {
  addResolvedReplacement(source.slice(start, end), start, end, replacements, rewrite, baseUrl);
}

function addResolvedReplacement(
  candidate: string,
  start: number,
  end: number,
  replacements: Replacement[],
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): void {
  if (candidate === "" || candidate.startsWith("#") || /^data:/i.test(candidate)) return;
  const url = absoluteUrl(candidate, baseUrl);
  if (url === null) return;
  // An extension's page shows files of its own; to any other page they say which extensions there are.
  if (!/^(https?|blob):/i.test(url) && !(isExtensionUrl(url) && isExtensionUrl(baseUrl))) return;
  replacements.push({ start, end, value: rewrite(url) });
}

/** One URL attribute, with the white space around it kept. */
export function rewriteUrl(
  input: string,
  rewrite: (absoluteUrl: string) => string,
  baseUrl?: string,
): string {
  const start = input.length - input.trimStart().length;
  const end = input.trimEnd().length;
  const replacements: Replacement[] = [];
  addUrlReplacement(input, start, end, replacements, rewrite, baseUrl);
  return applyReplacements(input, replacements);
}

const isExtensionUrl = (url: string | undefined): boolean =>
  url !== undefined && url.startsWith("chrome-extension:");

/** What only the page itself can open: an object of its own, or a file of its extension. */
export const isInBrowser = (url: string): boolean => url.startsWith("blob:") || isExtensionUrl(url);

export function absoluteUrl(value: string, baseUrl?: string): string | null {
  try {
    return baseUrl === undefined ? new URL(value).href : new URL(value, baseUrl).href;
  } catch {
    return null;
  }
}

function applyReplacements(source: string, replacements: Replacement[]): string {
  if (replacements.length === 0) return source;
  let output = "";
  let position = 0;
  for (const replacement of replacements) {
    output += source.slice(position, replacement.start) + replacement.value;
    position = replacement.end;
  }
  return output + source.slice(position);
}

function skipQuoted(source: string, start: number, quote: string): number {
  let position = start + 1;
  while (position < source.length) {
    if (source[position] === "\\") {
      position = skipCssEscape(source, position);
    } else if (source[position] === quote) {
      return position + 1;
    } else {
      position += 1;
    }
  }
  return source.length + 1;
}

function skipCssEscape(source: string, slash: number): number {
  let position = slash + 1;
  if (position >= source.length) return position;
  if (source[position] === "\r" && source[position + 1] === "\n") return position + 2;
  if (source[position] === "\n" || source[position] === "\r" || source[position] === "\f") {
    return position + 1;
  }
  if (/[0-9A-Fa-f]/.test(source[position]!)) {
    let digits = 0;
    while (position < source.length && digits < 6 && /[0-9A-Fa-f]/.test(source[position]!)) {
      position += 1;
      digits += 1;
    }
    if (position < source.length && isCssWhitespace(source[position]!)) position += 1;
    return position;
  }
  return position + 1;
}

function decodeCssEscapes(value: string): string {
  let output = "";
  for (let position = 0; position < value.length; position += 1) {
    if (value[position] !== "\\") {
      output += value[position];
      continue;
    }
    const next = position + 1;
    if (next >= value.length) continue;
    if (value[next] === "\r" && value[next + 1] === "\n") {
      position += 2;
      continue;
    }
    if (value[next] === "\n" || value[next] === "\r" || value[next] === "\f") {
      position += 1;
      continue;
    }
    if (/[0-9A-Fa-f]/.test(value[next]!)) {
      let end = next;
      while (end < value.length && end - next < 6 && /[0-9A-Fa-f]/.test(value[end]!)) end += 1;
      const codePoint = Number.parseInt(value.slice(next, end), 16);
      output += String.fromCodePoint(codePoint === 0 || codePoint > 0x10ffff ? 0xfffd : codePoint);
      if (end < value.length && isCssWhitespace(value[end]!)) end += 1;
      position = end - 1;
      continue;
    }
    output += value[next];
    position = next;
  }
  return output;
}

function skipComment(source: string, start: number): number {
  const end = source.indexOf("*/", start + 2);
  return end < 0 ? source.length : end + 2;
}

function skipCssSpaceAndComments(source: string, start: number): number {
  let position = start;
  while (position < source.length) {
    if (isCssWhitespace(source[position]!)) position += 1;
    else if (source.startsWith("/*", position)) position = skipComment(source, position);
    else break;
  }
  return position;
}

function readIdentifier(source: string, start: number): number {
  let end = start;
  while (end < source.length && IDENT_CHAR.test(source[end]!)) end += 1;
  return end;
}

function identifierBoundary(source: string, position: number): boolean {
  return position < 0 || !IDENT_CHAR.test(source[position]!);
}

function isIdentifierStart(char: string): boolean {
  return /[A-Za-z_-]/.test(char);
}

function isCssWhitespace(char: string): boolean {
  return CSS_WHITESPACE.test(char);
}

/**
 * Chromium serializes `-webkit-mask-clip` as unprefixed `mask-clip`, but WebKit only accepts
 * `text` under the prefix. Claude's shimmer paints a text-coloured rectangle clipped by it, so
 * without the prefix Safari shows that rectangle as a solid dark bar.
 */
export function portableMaskClip(css: string): string {
  return css.replace(
    /(?<![-\w])mask-clip\s*:\s*text/gi,
    "-webkit-mask-clip: text; mask-clip: text",
  );
}

/**
 * The remote page is laid out by Chromium, but the mirror is painted by the viewer's browser.
 * Rules guarded by Chromium-only `@supports` tests must still style the elements Chromium created
 * because of them: Claude's sidebar shimmer inserts a text "clone" only when
 * `(-webkit-mask-clip:text) and (-webkit-app-region:drag)` holds, and in Safari the clone then
 * rendered as a bare dark bar. Dropping the `-webkit-app-region` clause keeps the remaining,
 * portable condition.
 */
export function portableSupports(css: string): string {
  if (!/-webkit-app-region/i.test(css)) return css;
  return css.replace(/@supports([^{;]*)\{/gi, (rule, prelude: string) => {
    const clause = String.raw`\(\s*-webkit-app-region\s*:\s*[\w-]+\s*\)`;
    const portable = prelude
      .replace(new RegExp(String.raw`\s+and\s+` + clause, "gi"), "")
      .replace(new RegExp(clause + String.raw`\s+and\s+`, "gi"), "");
    return portable === prelude ? rule : `@supports${portable}{`;
  });
}
