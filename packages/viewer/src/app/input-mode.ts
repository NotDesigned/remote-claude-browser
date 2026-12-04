/** Which way a tab types in page mode: single-writer, hybrid or the legacy way. */
const INPUT_MODE_KEY = "mirror.input-mode";

export type InputMode = "legacy" | "proxy" | "hybrid";

const isMode = (value: string | null): value is InputMode =>
  value === "legacy" || value === "proxy" || value === "hybrid";

/**
 * The tab's own choice, kept for the tab's session: `?input=legacy` types the legacy way even where
 * the gateway offers more, `?input=hybrid` asks for hybrid input and `?input=proxy` for
 * single-writer input. A choice only opts out or picks among what the gateway offers
 * (resolveInputMode): none turns on a mode the gateway does not offer, so a tab that once asked for
 * one does not stay in it after the gateway turned it off. `?input=auto` forgets the choice.
 */
export function inputModeOverride(
  search: string,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): InputMode | null {
  const raw = new URLSearchParams(search).get("input");
  const asked = isMode(raw) ? raw : null;
  try {
    if (asked !== null) storage?.setItem(INPUT_MODE_KEY, asked);
    else if (raw === "auto") storage?.removeItem(INPUT_MODE_KEY);
    const stored = storage?.getItem(INPUT_MODE_KEY) ?? null;
    if (stored !== null && !isMode(stored)) storage?.removeItem(INPUT_MODE_KEY);
    return asked ?? (isMode(stored) ? stored : null);
  } catch {
    // No storage: the address alone decides.
    return asked;
  }
}

/**
 * The mode a tab types in: its own choice where the gateway offers it, else the gateway's default
 * (hybrid with `hybriddef1`, single-writer with `proxyin1`, else legacy). Legacy is always offered.
 */
export function resolveInputMode(
  override: InputMode | null,
  offered: { proxy: boolean; hybrid: boolean; hybridDefault: boolean },
): InputMode {
  if (override === "legacy") return "legacy";
  if (override === "hybrid" && offered.hybrid) return "hybrid";
  if (override === "proxy" && offered.proxy) return "proxy";
  if (offered.hybrid && offered.hybridDefault) return "hybrid";
  if (offered.proxy) return "proxy";
  return "legacy";
}
