import type { FieldState } from "./hybrid-plan";

/** Passwords remain masked in the recording, including after a site's show-password toggle. */
const passwordFields = new WeakSet<Element>();

export function isPasswordField(element: Element): element is HTMLInputElement {
  if (element.tagName.toLowerCase() !== "input") return false;
  const input = element as HTMLInputElement;
  if (input.type === "password" || input.getAttribute("data-rr-is-password") !== null)
    passwordFields.add(input);
  return passwordFields.has(input);
}

/**
 * A password's text before and after an edit with each masked character told apart (they all look
 * alike: the two selections say which were edited), so that what changed can be read from the two
 * texts as in any other field; `unknown` when the edit brought back characters only the page knows.
 */
export function unmaskedEdit(before: FieldState, after: FieldState) {
  const start = (at: FieldState) => Math.min(at.anchor, at.head);
  const end = (at: FieldState) => Math.max(at.anchor, at.head);
  const was = before.text;
  const now = after.text;
  let prefix = 0;
  while (prefix < Math.min(start(before), start(after)) && was[prefix] === now[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < Math.min(was.length - end(before), now.length - end(after)) &&
    was[was.length - suffix - 1] === now[now.length - suffix - 1]
  )
    suffix++;
  const typed = now.slice(prefix, now.length - suffix);
  const apart = was.replace(/\*/g, (_, at: number) => String.fromCharCode(0xe000 + at));
  return {
    before: apart,
    after: apart.slice(0, prefix) + typed + apart.slice(was.length - suffix),
    unknown: typed.includes("*"),
  };
}
