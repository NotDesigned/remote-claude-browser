/**
 * The style rules rrweb inserts into every replay document (its insertStyleRules), again after each
 * FullSnapshot, and the cursor overlay's own enforcement. Each rule says why it is there.
 */

import { PRESSED_ATTRIBUTE } from "./input/press-mark";

/**
 * rrweb's cursor is useful replay chrome, but it must never become an input surface. The
 * insertStyleRules copy is installed in every rebuilt replay document; the inline enforcement
 * covers rrweb 2.1.1's cursor element, which is a sibling layered over the replay iframe.
 */
const REPLAY_CURSOR_OVERLAY_SELECTOR =
  '.replayer-mouse, .replayer-mouse-tail, [class^="replayer-mouse-"], [class*=" replayer-mouse-"]';

export const REPLAY_CURSOR_PASSTHROUGH_RULE = `html ${REPLAY_CURSOR_OVERLAY_SELECTOR.replaceAll(", ", ", html ")} { pointer-events: none !important; }`;

export function enforceReplayCursorPassthrough(iframe: HTMLIFrameElement): void {
  const wrapper = iframe.parentElement;
  if (wrapper === null) return;
  for (const overlay of wrapper.querySelectorAll<HTMLElement>(REPLAY_CURSOR_OVERLAY_SELECTOR)) {
    overlay.style.setProperty("pointer-events", "none", "important");
  }
}

/**
 * The replay's copy of a text field takes focus while the person types in it, and the browser's
 * own focus ring there is no part of the page. Forced colors keep it: there it may be the only sign
 * of focus.
 */
const REPLAY_TEXT_FOCUS_RULE = `
  @media (forced-colors: none) {
    :is(textarea, [contenteditable]:not([contenteditable="false"]),
        input:not([type]), input:is([type="text"], [type="search"], [type="email"],
        [type="tel"], [type="url"], [type="password"], [type="number"])):focus {
      outline: none !important;
    }
  }
`;

/**
 * What was pressed here has the focus here, too, such as a pane that scrolls, and with a key pressed
 * after it the browser draws its own ring around it, in the colour of the person's system. The page's
 * browser has its own focus and draws none. Any rule of the page's outweighs this one.
 */
const REPLAY_FOCUS_RING_RULE =
  "@media (forced-colors: none) { :where(:focus-visible) { outline: none; } }";

/**
 * Claude paints some image thumbnails on a canvas and keeps the same image in a transparent <img>
 * beside it. Canvas pixels are not mirrored, so the replay shows that <img> instead of a blank box.
 * insertRule accepts @supports on any browser, so one without :has() only skips hiding the canvas.
 */
export const REPLAY_THUMBNAIL_RULES = [
  "canvas[data-cds-tile-picture] ~ img { opacity: 1 !important; }",
  "@supports selector(:has(a)) { canvas[data-cds-tile-picture]:has(~ img[src]) { visibility: hidden !important; } }",
];

/**
 * Claude places its slash command menu with CSS anchor positioning, on a span it wraps around the
 * typed command. That span is inside the editor, whose remote changes the replay holds back while
 * the person types into its local copy, so the menu finds no anchor and falls to the page's left
 * edge. The focused editor stands in, and the span takes over once it arrives: of two elements with
 * one anchor name, the browser uses the later one.
 */
const REPLAY_ANCHOR_RULES = [
  ".ProseMirror:focus, .ProseMirror-focused { anchor-name: --slash-command-menu; }",
];

/**
 * claude.ai hides the browser's caret in its editors (`[data-text-editor] { caret-color:
 * transparent }`) and draws its own, a `[data-caret]` element its scripts move and blink. The
 * replay runs no page script: its copy of that element is the page's caret, where the page's caret
 * is, a round trip late, and all but invisible (opacity 0.001) whenever the page's editor is not
 * focused or the blink is off. So a click into the replay's editor showed no caret at all, or one
 * somewhere else. The replay's editor is edited here: the browser's own caret is shown, and the
 * page's copy is hidden.
 */
export const REPLAY_CARET_RULES = [
  "[data-text-editor], [data-text-editor] * { caret-color: auto !important; }",
  "[data-caret] { display: none !important; }",
];

/**
 * An editor says which words stand in its empty line (tiptap's Placeholder), and the page takes them
 * away once it has some text: a round trip after that is typed here, or as long as an IME composes it.
 * A line with text has lost the break that keeps an empty one open.
 */
const REPLAY_PLACEHOLDER_RULE =
  "@supports selector(:has(a)) { [contenteditable] [data-placeholder]:not(:empty, :has(br))::before { content: none !important; } }";

/** A control pressed here, until the page has dealt with it (input/press-mark.ts): on any colour. */
const REPLAY_PRESSED_RULE = `[${PRESSED_ATTRIBUTE}] { box-shadow: inset 0 0 0 100vmax rgb(128 128 128 / 20%) !important; }`;

/** Every rule, in the order the replay document gets them. */
export const REPLAY_STYLE_RULES: readonly string[] = [
  REPLAY_CURSOR_PASSTHROUGH_RULE,
  REPLAY_TEXT_FOCUS_RULE,
  REPLAY_FOCUS_RING_RULE,
  ...REPLAY_THUMBNAIL_RULES,
  ...REPLAY_ANCHOR_RULES,
  ...REPLAY_CARET_RULES,
  REPLAY_PLACEHOLDER_RULE,
  REPLAY_PRESSED_RULE,
];
