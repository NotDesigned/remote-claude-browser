/**
 * The person's own passkeys, used from this page for the site that asks in the remote browser:
 * WebAuthn's extension for remote desktops, `remoteDesktopClientOverride`. Chrome and Edge take it
 * only from the origins that a policy of the computer names.
 */
import type { PasskeyAnswer, PasskeyAsk } from "@mirror/protocol";

const POLICY = "WebAuthenticationRemoteDesktopAllowedOrigins";
/** Earlier ones take the policy only in a browser that a company's account manages. */
const POLICY_SINCE = 161;
/** Where each reads its policies on Linux. */
const POLICIES: Record<string, string> = {
  "Google Chrome": "/etc/opt/chrome/policies/managed",
  "Microsoft Edge": "/etc/opt/edge/policies/managed",
};

/** What this browser says about itself; Chromium only, so lib.dom does not have it. */
export interface BrowserBrand {
  platform: string;
  brands: { brand: string; version: string }[];
}

type Asked = Pick<PasskeyAsk, "kind" | "origin" | "options">;

/**
 * Whether the site asks for its own passkeys. For those of another site (WebAuthn's related origins)
 * Chrome asks that site's server from this computer, past the profile's exit.
 */
function asksForItsOwn({ origin, options }: Asked): boolean {
  const { rp, rpId = rp?.id } = JSON.parse(options) as { rp?: { id: string }; rpId?: string };
  const { hostname } = new URL(origin);
  return hostname === rpId || hostname.endsWith(`.${rpId}`);
}

/**
 * The command that lets the workbench answer with this computer's passkeys; null where none does:
 * Windows and macOS take the policy only from a company that manages the computer.
 */
export function howToAllow(
  ask: Asked,
  workbench = window.location.origin,
  agent = (navigator as { userAgentData?: BrowserBrand }).userAgentData,
): string | null {
  const own = agent?.brands.find(({ brand }) => brand in POLICIES);
  if (agent?.platform !== "Linux" || own === undefined || Number(own.version) < POLICY_SINCE)
    return null;
  if (!asksForItsOwn(ask)) return null;
  const directory = POLICIES[own.brand]!;
  return `sudo mkdir -p ${directory} && echo '{"${POLICY}":["${workbench}"]}' | sudo tee ${directory}/remote-claude-browser.json`;
}

/** An answer, or why this browser gives none: the workbench may not ask it, or the person did not. */
export type DeviceResult = PasskeyAnswer | "refused" | "canceled";

/**
 * Asks this browser for what the site wants; null where it would not sign for that site. Without
 * the policy Chrome drops the extension from the options. Called all the same, it would ask the
 * site's server from this computer, past the profile's exit, whether this page may do so.
 */
export function deviceRequest(
  asked: Asked,
): ((signal: AbortSignal) => Promise<DeviceResult>) | null {
  let ask: (signal: AbortSignal) => Promise<Credential | null>;
  try {
    if (!asksForItsOwn(asked)) return null;
    const json = JSON.parse(asked.options);
    if (asked.kind === "create") {
      // A certificate would name the maker of the person's authenticator.
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON({
        ...json,
        attestation: "none",
      });
      if (!("remoteDesktopClientOverride" in publicKey.extensions!)) return null;
      ask = (signal) => navigator.credentials.create({ publicKey, signal });
    } else {
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(json);
      if (!("remoteDesktopClientOverride" in publicKey.extensions!)) return null;
      ask = (signal) => navigator.credentials.get({ publicKey, signal });
    }
  } catch {
    // No WebAuthn in this browser, or none that reads JSON.
    return null;
  }
  return async (signal) => {
    try {
      return { by: "device", response: JSON.stringify(await ask(signal)) };
    } catch (error) {
      const { name, message } = error as DOMException;
      if (name === "InvalidStateError") return { error: name };
      if (name !== "NotAllowedError") throw error;
      // The same name for a policy that leaves this page out and for a person who closed the dialog.
      return message.includes("remoteDesktopClientOverride") ? "refused" : "canceled";
    }
  };
}
