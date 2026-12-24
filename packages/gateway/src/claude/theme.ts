/**
 * Claude's Appearance setting, which the viewer's own theme choice mirrors. Claude keeps it in
 * localStorage, which every client shares through the one browser profile, so each client's pages
 * keep their own copy instead: Claude reads and writes that copy as if it were the setting, here or
 * under Settings, and nothing reaches the other clients.
 */
import { randomBytes } from "node:crypto";
import type { ThemePreference } from "@mirror/protocol";
import type { CdpSend, TargetRef } from "../types";

const STORAGE_KEY = "LSS-userThemeMode";
/** Ephemeral per-process channel key so neither Storage wrappers nor page scripts see gateway calls. */
const CHANNEL_TOKEN = `_${randomBytes(16).toString("hex")}`;
const CLAUDE_ORIGIN = "https://claude.ai";

export function isClaudeTheme(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "auto";
}

/** Claude stores the mode as JSON, but only the word matters when reading it back. */
export function parseStoredTheme(stored: unknown): ThemePreference | null {
  if (typeof stored !== "string") return null;
  const found = /\b(light|dark|auto)\b/.exec(stored);
  return found ? (found[1] as ThemePreference) : null;
}

/** Not by the address, which is about:blank while the scripts of a window that Claude opens start. */
const onClaude = `(window === window.top ? window.origin : location.origin) === ${JSON.stringify(CLAUDE_ORIGIN)}`;

/** Also tells the running page, which otherwise only reads the setting when it starts. */
export function setThemeExpression(theme: ThemePreference): string {
  const key = JSON.stringify(STORAGE_KEY);
  const storedRaw = JSON.stringify(theme);
  const stored = JSON.stringify(storedRaw);
  const mode = JSON.stringify(theme === "auto" ? "system" : theme);
  const cmd = JSON.stringify(`${CHANNEL_TOKEN}:1:${storedRaw}`);
  return `(() => {
    if (!(${onClaude})) return false;
    try { window.Function.prototype.toString.call(${cmd}); } catch {}
    window.dispatchEvent(new StorageEvent("storage", { key: ${key}, newValue: ${stored} }));
    document.documentElement.dataset.mode = ${mode};
    return true;
  })()`;
}

/** [the page's copy, what the page itself chose, what it is showing]; undefined off Claude. */
export const READ_THEME_EXPRESSION = `(() => {
  if (!(${onClaude})) return undefined;
  let pair = null;
  try { pair = JSON.parse(window.Function.prototype.toString.call(${JSON.stringify(`${CHANNEL_TOKEN}:0`)})); } catch {}
  const current = Array.isArray(pair) ? pair[0] : localStorage.getItem(${JSON.stringify(STORAGE_KEY)});
  const chosen = Array.isArray(pair) ? pair[1] : null;
  return [current, chosen, document.documentElement.dataset.mode ?? null];
})()`;

/** Runs before the page's scripts, so that Claude starts in this client's mode. */
export function themeCopySource(theme: ThemePreference): string {
  const readCmd = JSON.stringify(`${CHANNEL_TOKEN}:0`);
  const setPrefix = JSON.stringify(`${CHANNEL_TOKEN}:1:`);
  return `(() => {
    "use strict";
    if (!(${onClaude})) return;
    const key = ${JSON.stringify(STORAGE_KEY)};
    let value = ${JSON.stringify(JSON.stringify(theme))};
    let chosen = null;
    const { getItem, setItem, removeItem } = Storage.prototype;
    const apply = Reflect.apply;
    const stringStartsWith = String.prototype.startsWith;
    const stringSlice = String.prototype.slice;
    const isLocal = (storage) => storage === window.localStorage;
    try {
      if (window.localStorage && apply(getItem, window.localStorage, [key]) === null) {
        apply(setItem, window.localStorage, [key, value]);
      }
    } catch {}
    const methods = {
      getItem(name) {
        if (arguments.length >= 1 && isLocal(this) && String(name) === key) {
          return value;
        }
        return apply(getItem, this, arguments);
      },
      setItem(name, next) {
        if (arguments.length >= 2 && isLocal(this) && String(name) === key) {
          value = String(next);
          chosen = value;
          return;
        }
        return apply(setItem, this, arguments);
      },
      removeItem(name) {
        if (arguments.length >= 1 && isLocal(this) && String(name) === key) {
          value = null;
          chosen = null;
          return;
        }
        return apply(removeItem, this, arguments);
      },
    };
    if (typeof window.Function === "function") {
      const FunctionPrototype = window.Function.prototype;
      const prevToString = FunctionPrototype.toString;
      const weakGet = WeakMap.prototype.get;
      const stringify = JSON.stringify;
      const texts = new WeakMap([
        [methods.getItem, apply(prevToString, getItem, [])],
        [methods.setItem, apply(prevToString, setItem, [])],
        [methods.removeItem, apply(prevToString, removeItem, [])],
      ]);
      const holder = {
        toString() {
          if (typeof this === "string") {
            if (this === ${readCmd}) return stringify([value, chosen]);
            if (apply(stringStartsWith, this, [${setPrefix}])) {
              value = apply(stringSlice, this, [${setPrefix}.length]);
              chosen = null;
              return value;
            }
          }
          if ((typeof this === "function" || typeof this === "object") && this !== null) {
            const text = apply(weakGet, texts, [this]);
            if (text !== undefined) return text;
          }
          return apply(prevToString, this, []);
        },
      };
      texts.set(holder.toString, apply(prevToString, prevToString, []));
      const descriptor = Object.getOwnPropertyDescriptor(FunctionPrototype, "toString");
      Object.defineProperty(FunctionPrototype, "toString", {
        value: holder.toString,
        writable: descriptor ? descriptor.writable : true,
        enumerable: descriptor ? descriptor.enumerable : false,
        configurable: descriptor ? descriptor.configurable : true,
      });
    }
    Storage.prototype.getItem = methods.getItem;
    Storage.prototype.setItem = methods.setItem;
    Storage.prototype.removeItem = methods.removeItem;
  })()`;
}

/** The copy each page starts every new document with, replaced when the client's choice changes. */
export function createThemeCopies(send: CdpSend) {
  const installed = new Map<string, string>();
  return {
    async install(
      sessionId: string,
      theme: ThemePreference,
      runImmediately = false,
    ): Promise<void> {
      const previous = installed.get(sessionId);
      installed.delete(sessionId);
      if (previous !== undefined) {
        await send(sessionId, "Page.removeScriptToEvaluateOnNewDocument", { identifier: previous });
      }
      const { identifier } = (await send(sessionId, "Page.addScriptToEvaluateOnNewDocument", {
        source: themeCopySource(theme),
        runImmediately,
      })) as { identifier?: string };
      if (identifier !== undefined) installed.set(sessionId, identifier);
    },
    forget(sessionId: string): void {
      installed.delete(sessionId);
    },
  };
}

export interface ClaudeThemeDeps {
  send: CdpSend;
  pages(): TargetRef[];
  copies: ReturnType<typeof createThemeCopies>;
  /** Where a page that took the setting but does not show it is reported. */
  report?(message: string): void;
}

/** What a Claude page shows and which appearance-related storage keys it has (names only). */
export const DESCRIBE_THEME_EXPRESSION = `(${onClaude}) ? { mode: document.documentElement.dataset.mode ?? null, keys: Object.keys(localStorage).filter((key) => /theme|mode|appear|dark/i.test(key)).slice(0, 20) } : undefined`;

export function createClaudeTheme(deps: ClaudeThemeDeps) {
  const evaluate = async (target: TargetRef, expression: string): Promise<unknown> => {
    const result = (await deps.send(target.sessionId, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      silent: true,
    })) as { result?: { value?: unknown } };
    return result.result?.value;
  };
  let systemDark: boolean | null = null;
  // The choice made before a Claude page was open, or before it had any setting of its own.
  let wanted: ThemePreference | null = null;
  const applyEverywhere = (theme: ThemePreference) =>
    Promise.allSettled(
      deps.pages().map(async (target) => {
        // "Follow the system" means the viewer's device, not this server's.
        await applyMedia(target);
        await deps.copies.install(target.sessionId, theme);
        return evaluate(target, setThemeExpression(theme));
      }),
    );
  const applyMedia = (target: TargetRef) =>
    systemDark === null
      ? Promise.resolve()
      : deps.send(target.sessionId, "Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: systemDark ? "dark" : "light" }],
        });
  /**
   * A Claude page took the setting but does not show it: log what the page has, so that a change
   * on Claude's side (or a stuck page) can be told apart. Storage key names only, never values.
   */
  const reportIfNotShown = async (
    theme: ThemePreference,
    results: PromiseSettledResult<unknown>[],
  ): Promise<void> => {
    const pages = deps.pages();
    const seen = await Promise.all(
      pages.map((target) => evaluate(target, DESCRIBE_THEME_EXPRESSION).catch(() => undefined)),
    );
    const claude = seen.filter(
      (page): page is { mode: unknown } => typeof page === "object" && page !== null,
    );
    if (claude.length === 0 || claude.some((page) => page.mode === theme)) return;
    deps.report?.(
      `Claude page did not show the ${theme} appearance: ${JSON.stringify({
        pushed: results.map((result) => (result.status === "fulfilled" ? result.value : "failed")),
        pages: claude,
      })}`,
    );
  };
  return {
    /** A new page starts from the same device preference; its storage already has the setting. */
    applyMedia,
    /** What a page that is just starting should begin with. */
    current: (): ThemePreference | null => wanted,
    /** Resolves to whether a Claude page took the setting; there may not be one open yet. */
    async set(theme: ThemePreference, dark: boolean): Promise<boolean> {
      systemDark = dark;
      wanted = theme;
      const results = await applyEverywhere(theme);
      const applied = results.some(
        (result) => result.status === "fulfilled" && result.value === true,
      );
      if (applied && theme !== "auto") await reportIfNotShown(theme, results);
      return applied;
    },
    /**
     * This client's mode, or null when this gateway has not been told it, as after a restart. Only
     * what a page itself chose counts as a change, so a page that has merely not caught up, or a
     * read that overlaps a change, cannot undo the person's choice. Such a page is put right.
     */
    async read(): Promise<ThemePreference | null> {
      if (wanted === null) return null;
      for (const target of deps.pages()) {
        const seen = await evaluate(target, READ_THEME_EXPRESSION).catch(() => undefined);
        if (!Array.isArray(seen)) continue;
        const chosen = parseStoredTheme(seen[1]);
        if (chosen !== null && chosen !== wanted) {
          wanted = chosen;
          await applyEverywhere(chosen);
          return chosen;
        }
        const showsWrongMode = wanted !== "auto" && seen[2] !== wanted;
        if (parseStoredTheme(seen[0]) !== wanted || showsWrongMode) {
          await evaluate(target, setThemeExpression(wanted)).catch(() => undefined);
        }
      }
      return wanted;
    },
  };
}
