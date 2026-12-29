/** The light/dark choice: this page's preference, the system's, and Claude's Appearance setting. */
import { useEffect, useRef, useState } from "preact/hooks";
import type { ThemePreference } from "@mirror/protocol";
import { apiRequest } from "../api";
import { viewStorage } from "./view-storage";

const THEME_CHECK_MS = 3_000;
const DEVICE_DARK = "(prefers-color-scheme: dark)";

export interface Theme {
  preference: ThemePreference;
  setPreference(preference: ThemePreference): void;
  /** What the page shows now. */
  theme: "light" | "dark";
}

/**
 * Tells whether the device is dark, now and whenever that changes. Not in the background: iOS draws a page in
 * both schemes there, for its app switcher, and stops it in between. What it is then, one asks on coming back.
 */
export function followDevice(
  query: Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">,
  page: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">,
  tell: (dark: boolean) => void,
): () => void {
  const look = () => {
    if (!page.hidden) tell(query.matches);
  };
  query.addEventListener("change", look);
  page.addEventListener("visibilitychange", look);
  return () => {
    query.removeEventListener("change", look);
    page.removeEventListener("visibilitychange", look);
  };
}

/**
 * `sid` is the ready session the choice is kept in step with, or null while there is none. This
 * page's choice goes first, and is repeated until a Claude page has taken it. Only then can a
 * change made under Settings come back.
 */
export function useTheme(sid: string | null): Theme {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    const stored = viewStorage().getItem("mirror.theme");
    return stored === "light" || stored === "dark" ? stored : "auto";
  });
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.(DEVICE_DARK).matches ?? false,
  );
  const theme: "light" | "dark" =
    preference === "auto" ? (systemDark ? "dark" : "light") : preference;

  useEffect(() => {
    const query = window.matchMedia?.(DEVICE_DARK);
    return query && followDevice(query, document, setSystemDark);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    viewStorage().setItem("mirror.theme", preference);
  }, [theme, preference]);

  const themeKey = `${preference}:${systemDark}`;
  const syncedThemeRef = useRef<string | null>(null);
  useEffect(() => {
    if (sid === null) return;
    let active = true;
    const send = async () => {
      // Until it answers nobody knows which of the two it has: one who goes back to the last is to say so again.
      syncedThemeRef.current = null;
      const { applied } = await apiRequest("POST /s/:sid/theme", {
        params: { sid },
        body: { theme: preference, systemDark },
      });
      if (active && applied) syncedThemeRef.current = themeKey;
    };
    const sync = async () => {
      if (document.hidden) return;
      // On coming back the device's word may be late, and then comes without an event.
      const isDark = window.matchMedia?.(DEVICE_DARK).matches ?? false;
      if (isDark !== systemDark) return setSystemDark(isDark);
      if (syncedThemeRef.current !== themeKey) {
        await send();
        return;
      }
      const { theme: remote } = await apiRequest("GET /s/:sid/theme", { params: { sid } });
      if (!active) return;
      // The gateway has restarted and does not know this client's choice.
      if (remote === null) {
        syncedThemeRef.current = null;
        await send();
        return;
      }
      if (remote === preference) return;
      syncedThemeRef.current = `${remote}:${systemDark}`;
      setPreference(remote);
    };
    void sync().catch(() => {});
    const timer = setInterval(() => void sync().catch(() => {}), THEME_CHECK_MS);
    // A phone coming back should not show the old mode for up to a whole check.
    const onVisible = () => void sync().catch(() => {});
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sid, themeKey]);

  return { preference, setPreference, theme };
}
