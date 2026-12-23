/**
 * Passkeys: a site in the remote browser asks for one (WebAuthn), and the person answers with one
 * that the gateway keeps for the browser profile.
 */

/** A passkey kept for a browser profile, as its owner sees it. The key stays in the gateway. */
export interface SavedPasskey {
  id: string;
  /** The RP ID, such as `claude.ai`. */
  site: string;
  /** The account, as the site calls it: short, and fit to stand in the workbench's own text. */
  name: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

/**
 * What the site at `host` asks: a new passkey for the account `name`, which the profile can keep if
 * `savable`, or one there is, of which the profile has `saved`.
 */
export type PasskeyAsk = { id: string; host: string } & (
  | { kind: "create"; name: string; savable: boolean }
  | { kind: "get"; saved: Pick<SavedPasskey, "id" | "name">[] }
);

/** true keeps the new passkey, an id signs in with that one of `saved`, and false declines. */
export type PasskeyAnswer = boolean | string;
