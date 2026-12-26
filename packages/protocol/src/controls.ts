/** What a press does something to, in the page as in the copy of it that the viewer has. */
export const FIELDS =
  "input,select,textarea,[contenteditable]:not([contenteditable='false']),[role='textbox']";
export const CONTROLS =
  `${FIELDS},a[href],button,summary,label,` +
  "[role='button'],[role='link'],[role='menuitem'],[role='option'],[role='switch'],[role='tab']";

/** Chromium takes a tap for the nearest control this far around it (touch_adjustment.cc). */
export const FINGER_PX = 16;

/** The places around a tap that tell whether a control is within its reach. */
export const AROUND: readonly (readonly [number, number])[] = [
  [0, -FINGER_PX],
  [0, FINGER_PX],
  [-FINGER_PX, 0],
  [FINGER_PX, 0],
  [-FINGER_PX, -FINGER_PX],
  [FINGER_PX, -FINGER_PX],
  [-FINGER_PX, FINGER_PX],
  [FINGER_PX, FINGER_PX],
];

const NAME_LENGTH = 60;

/**
 * What a control is called, the same for the page's own and for the viewer's copy of it: by this the
 * page finds a control again that it has made anew since.
 */
export function controlName(control: {
  readonly localName: string;
  readonly textContent: string | null;
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
}): string {
  const said = control.getAttribute("aria-label") ?? control.getAttribute("title");
  // What was typed into a field is not its name.
  const text = control.matches(FIELDS) ? null : control.textContent;
  // A count or a clock in it goes on.
  const name = (said ?? text ?? "").replace(/\s+/g, " ").replace(/\d+/g, "0").trim();
  return name.slice(0, NAME_LENGTH) || `<${control.localName}>`;
}
