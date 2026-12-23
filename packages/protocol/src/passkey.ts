/**
 * Passkeys: a site in the remote browser asks for one (WebAuthn), and the person answers with
 * their own device or with a passkey the gateway keeps for the browser profile.
 *
 * `options` and `response` are WebAuthn's own JSON, passed on as they are. `options` is the
 * request as Chrome hands it to a remote desktop's extension (chrome.webAuthenticationProxy):
 * PublicKeyCredential.parse{Creation,Request}OptionsFromJSON takes it, and its
 * `extensions.remoteDesktopClientOverride` names the asking site. `response` is what the
 * credential's toJSON() gives.
 */

/** The longest `options` and `response`, in characters. */
export const PASSKEY_MAX_JSON = 64 * 1024;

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

/** GET /api/accounts/:id/passkeys. DELETE /api/accounts/:id/passkeys/:passkey answers 204. */
export interface SavedPasskeys {
  passkeys: SavedPasskey[];
}

/**
 * What a site asks: a new passkey for the account `name`, which the profile could keep if `savable`,
 * or one there is, of which the profile has `saved`.
 */
export type PasskeyAsk = { id: string; origin: string; options: string } & (
  | { kind: "create"; name: string; savable: boolean }
  | { kind: "get"; saved: Pick<SavedPasskey, "id" | "name">[] }
);

/**
 * Why a site gets no passkey, as the DOMException it sees: the person declined, or their device
 * already has a passkey of this account.
 */
export type PasskeyError = "NotAllowedError" | "InvalidStateError";

/** `credential` is one of the ask's `saved`; to create there is none. */
export type PasskeyAnswer =
  | { by: "device"; response: string }
  | { by: "profile"; credential?: string }
  | { error: PasskeyError };

/** Untrusted input: an answer of the right shape and size, or null. Chrome reads the response. */
export function readPasskeyAnswer(value: unknown): PasskeyAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const { by, response, credential, error } = value as Record<string, unknown>;
  if (by === "device")
    return typeof response === "string" && response.length <= PASSKEY_MAX_JSON
      ? { by, response }
      : null;
  if (by === "profile")
    return credential === undefined || typeof credential === "string" ? { by, credential } : null;
  return by === undefined && (error === "NotAllowedError" || error === "InvalidStateError")
    ? { error }
    : null;
}
