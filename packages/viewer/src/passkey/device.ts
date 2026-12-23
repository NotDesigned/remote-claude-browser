/**
 * The person's own passkeys, used from this page for the site that asks in the remote browser:
 * WebAuthn's extension for remote desktops, `remoteDesktopClientOverride`. Chrome and Edge take it
 * only from the origins that a policy of the computer names.
 */
import type { PasskeyAnswer, PasskeyAsk } from "@mirror/protocol";

const POLICY = "WebAuthenticationRemoteDesktopAllowedOrigins";
/** Earlier ones take the policy only in a browser that a company's account manages. */
const POLICY_SINCE = 161;
/** Where each reads its policies: on Windows a registry key, on Linux a directory. */
const BROWSERS: Record<string, { windows: string; linux: string }> = {
  "Google Chrome": { windows: "Google\\Chrome", linux: "/etc/opt/chrome" },
  "Microsoft Edge": { windows: "Microsoft\\Edge", linux: "/etc/opt/edge" },
};

/** What this browser says about itself; Chromium only, so lib.dom does not have it. */
export interface BrowserBrand {
  platform: string;
  brands: { brand: string; version: string }[];
}

/** How to let `origin` use this computer's passkeys; null where no command does it. */
export function howToAllow(
  origin: string,
  agent = (navigator as { userAgentData?: BrowserBrand }).userAgentData,
): { hint: string; command: string } | null {
  const own = agent?.brands.find(({ brand }) => brand in BROWSERS);
  if (own === undefined || Number(own.version) < POLICY_SINCE) return null;
  const { windows, linux } = BROWSERS[own.brand]!;
  // Chrome ignores the policy on a Windows computer of nobody's domain. A Mac takes it only from
  // a management profile, never from `defaults write`.
  if (agent!.platform === "Windows")
    return {
      hint: "只有公司或学校管理的 Windows 电脑能允许：在管理员终端里运行一次，再重启浏览器。",
      command: `reg add HKLM\\SOFTWARE\\Policies\\${windows}\\${POLICY} /v 1 /t REG_SZ /d "${origin}" /f`,
    };
  if (agent!.platform === "Linux")
    return {
      hint: "在终端里运行一次，再重启浏览器。",
      command: `sudo mkdir -p ${linux}/policies/managed && echo '{"${POLICY}":["${origin}"]}' | sudo tee ${linux}/policies/managed/remote-claude-browser.json`,
    };
  return null;
}

/** An answer, or why this browser gives none: the workbench may not ask it, or the person did not. */
export type DeviceResult = PasskeyAnswer | "refused" | "canceled";

/**
 * Asks this browser for what the site wants; null where it would not sign for another site. Without
 * the policy Chrome drops the extension from the options. Called all the same, it would ask the
 * site's server from this computer, past the profile's exit, whether this page may do so.
 */
export function deviceRequest({
  kind,
  options,
}: Pick<PasskeyAsk, "kind" | "options">): ((signal: AbortSignal) => Promise<DeviceResult>) | null {
  let ask: (signal: AbortSignal) => Promise<Credential | null>;
  try {
    const json = JSON.parse(options);
    if (kind === "create") {
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(json);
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
