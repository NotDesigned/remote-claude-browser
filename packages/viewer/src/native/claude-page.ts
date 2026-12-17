/**
 * Reads a claude.ai page from its replay into what the native phone view shows. Only the parts the
 * view knows are read, by claude.ai's own test ids; a page without them is not one the view takes
 * over. Everything returned is an element of the replay, so a tap on it can go to the remote page.
 */

export type ClaudePageKind = "code" | "chat";

export interface TranscriptRow {
  /** Stable across updates while the row shows the same entry. */
  key: string;
  kind: "user" | "assistant" | "other";
  element: Element;
}

export interface ClaudePage {
  kind: ClaudePageKind;
  rows: TranscriptRow[];
  /** The transcript's scroll container in the replay. */
  scroller: HTMLElement | null;
  composer: HTMLElement;
  /** The composer's text as the page has it, paragraphs on their own lines. */
  composerText: string;
  send: Element | null;
  stop: Element | null;
  /** A turn is running. */
  working: boolean;
  /** What the page announces about the running turn, if anything. */
  status: string;
  /**
   * A menu, list box or dialog is open on the page: the view gives way to the page itself, whose
   * controls the view does not draw.
   */
  blocked: boolean;
}

interface PageShape {
  kind: ClaudePageKind;
  path: RegExp;
  composer: string;
  rows: string;
  scroller: string;
  send: string;
  stop: string;
  working: string;
}

const SHAPES: readonly PageShape[] = [
  {
    kind: "code",
    path: /^\/code\/[^/]+/,
    composer: '[data-testid="code-prompt-input"]',
    rows: '[data-testid="transcript-row"]',
    scroller: '[data-testid="pane-scroller"]',
    send: '[data-testid="code-prompt-send-cell"] button',
    stop: '[data-testid="code-prompt-stop"]',
    working: '[data-testid="code-working-line"]',
  },
];

/** Which page a URL is, when the view can take it over. */
export function claudePageKind(url: string | undefined): ClaudePageKind | null {
  if (url === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "claude.ai") return null;
  return SHAPES.find((shape) => shape.path.test(parsed.pathname))?.kind ?? null;
}

/** Laid out and not hidden by the page's styles. */
export function shown(element: Element): boolean {
  const check = (element as Element & { checkVisibility?(options?: object): boolean })
    .checkVisibility;
  if (typeof check === "function" && !check.call(element, { visibilityProperty: true }))
    return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

const BLOCKING = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Paragraph text of a contenteditable as a person would retype it. */
export function editorText(editor: Element): string {
  const blocks = [...editor.children].filter((child) => child.tagName !== "BR");
  if (blocks.length === 0) return (editor.textContent ?? "").trim();
  return blocks
    .map((block) => block.textContent ?? "")
    .join("\n")
    .replace(/\n+$/, "");
}

export function readClaudePage(doc: Document, kind: ClaudePageKind): ClaudePage | null {
  const shape = SHAPES.find((candidate) => candidate.kind === kind);
  if (shape === undefined) return null;
  const composer = doc.querySelector<HTMLElement>(shape.composer);
  const scroller = doc.querySelector<HTMLElement>(shape.scroller);
  if (composer === null || scroller === null) return null;
  const rows: TranscriptRow[] = [];
  for (const element of scroller.querySelectorAll(shape.rows)) {
    const entry = element.querySelector("[data-entry-key]");
    const key =
      entry?.getAttribute("data-entry-key") ??
      element.getAttribute("data-index") ??
      String(rows.length);
    const kind = element.querySelector('[data-testid="user-message"]')
      ? "user"
      : element.querySelector('[data-testid="assistant-message"]')
        ? "assistant"
        : "other";
    rows.push({ key, kind, element });
  }
  rows.sort((a, b) => index(a.element) - index(b.element));
  const send = [...doc.querySelectorAll(shape.send)].find(shown) ?? null;
  const stop = [...doc.querySelectorAll(shape.stop)].find(shown) ?? null;
  const line = doc.querySelector(shape.working);
  const working = line?.getAttribute("data-turn-working") === "true" || stop !== null;
  const status = working
    ? (line?.querySelector('[role="status"]')?.textContent ?? "").trim().slice(0, 200)
    : "";
  const blocked = [...doc.querySelectorAll(BLOCKING)].some(shown);
  return {
    kind,
    rows,
    scroller,
    composer,
    composerText: editorText(composer),
    send,
    stop,
    working,
    status,
    blocked,
  };
}

function index(element: Element): number {
  const value = Number(element.getAttribute("data-index"));
  return Number.isFinite(value) ? value : 0;
}
