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

/** A passkey the gateway keeps: its credential id, 32 bytes in base64url. */
export const PASSKEY_ID = /^[A-Za-z0-9_-]{43}$/;

/** A passkey kept for a browser profile, as its owner sees it. The key stays in the gateway. */
export interface SavedPasskey {
  id: string;
  /** The RP ID, such as `claude.ai`. */
  site: string;
  /** The account, as the site named it. */
  name: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

/** GET /api/accounts/:id/passkeys. DELETE /api/accounts/:id/passkeys/:passkey answers 204. */
export interface SavedPasskeys {
  passkeys: SavedPasskey[];
}

/** What a site asks. `saved`: the profile's passkeys it would accept. */
export type PasskeyAsk = { id: string; origin: string; options: string } & (
  { kind: "create" } | { kind: "get"; saved: Pick<SavedPasskey, "id" | "name">[] }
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

/** Untrusted input: a well-formed, bounded answer, or null. Chrome checks a response's fields. */
export function readPasskeyAnswer(value: unknown): PasskeyAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const { by, response, credential, error } = value as Record<string, unknown>;
  if (by === "device") return isJsonObject(response) ? { by, response } : null;
  if (by === "profile") {
    if (credential === undefined) return { by };
    return typeof credential === "string" && PASSKEY_ID.test(credential)
      ? { by, credential }
      : null;
  }
  return by === undefined && (error === "NotAllowedError" || error === "InvalidStateError")
    ? { error }
    : null;
}

function isJsonObject(value: unknown): value is string {
  if (typeof value !== "string" || value.length > PASSKEY_MAX_JSON) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
