/**
 * A page waits for the person who drives it: the gateway shows them what it asks (`page-ask`), and
 * they answer on a card in the workbench (`page-answer`).
 */
import type { SavedPasskey } from "./passkey";

/**
 * What the page asks, by `kind`. Every text in it is the site's.
 * - passkey-create: a new passkey for the account `name`, which the profile can keep if `savable`
 * - passkey-get: one there is, of which the profile has `saved`
 * - alert, confirm, prompt: a dialog of its own; `value` is what the prompt's field begins with, and
 *   `again` says that it is one of several in a row
 * - beforeunload: whether to leave it, as it says that something is not saved
 */
export type PageAsk = {
  /** Who asks: the host of the page, or of the frame in it; empty where there is none. */
  host: string;
  /** It is a frame without an address of its own, in a page of this host. */
  embedded?: true;
  /** Until it is answered the page stands still: nothing in it changes, and it takes no input. */
  stopped?: true;
} & (
  | { kind: "passkey-create"; name: string; savable: boolean }
  | { kind: "passkey-get"; saved: Pick<SavedPasskey, "id" | "name">[] }
  | { kind: "alert" | "confirm"; message: string; again?: true }
  | { kind: "prompt"; message: string; value: string; again?: true }
  | { kind: "beforeunload" }
);

/**
 * false declines: no to a `confirm`, nothing to a `prompt`, and the page is not left. true keeps the
 * new passkey, and says yes to the others; a text is the saved passkey's id, or answers the prompt.
 */
export type PageAnswer = boolean | string;
