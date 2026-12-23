/**
 * A page waits for the person who drives it: the gateway shows them what it asks (`page-ask`), and
 * they answer on a card in the workbench (`page-answer`).
 */
import type { SavedPasskey } from "./passkey";

/**
 * What the page asks, by `kind`:
 * - passkey-create: a new passkey for the account `name`, which the profile can keep if `savable`
 * - passkey-get: one there is, of which the profile has `saved`
 */
export type PageAsk = {
  /** Who asks: the host of the page, or of the frame in it. */
  host: string;
} & (
  | { kind: "passkey-create"; name: string; savable: boolean }
  | { kind: "passkey-get"; saved: Pick<SavedPasskey, "id" | "name">[] }
);

/**
 * false declines. true keeps the new passkey, and an id signs in with that one of `saved`.
 */
export type PageAnswer = boolean | string;
