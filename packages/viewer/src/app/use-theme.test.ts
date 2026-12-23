// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

/** The script by which a page has its theme before its first paint. */
function themeScript(file: string): string {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  return /\(function \(\) \{\s*var system[\s\S]*?\}\)\(\);/.exec(source)![0].replace(/\s+/g, " ");
}
const workbench = themeScript("../../index.html");

/** What the script makes of a stored choice, and how the page hears of the system's change. */
function run(stored: string | null | Error, dark: boolean) {
  const system = {
    matches: dark,
    addEventListener: (_type: string, listen: () => void) => (changed = listen),
  };
  const dataset: { theme?: string } = {};
  let changed = () => {};
  runInNewContext(workbench, {
    matchMedia: (query: string) => {
      expect(query).toBe("(prefers-color-scheme: dark)");
      return system;
    },
    localStorage: {
      getItem(key: string) {
        if (stored instanceof Error) throw stored;
        return key === "mirror.theme" ? stored : null;
      },
    },
    document: { documentElement: { dataset } },
  });
  return { dataset, setSystem: (matches: boolean) => ((system.matches = matches), changed()) };
}

describe("the theme before the scripts arrive", () => {
  it("is the stored choice, else the system's", () => {
    for (const system of [false, true]) {
      expect(run("dark", system).dataset.theme).toBe("dark");
      expect(run("light", system).dataset.theme).toBe("light");
      for (const none of ["auto", null, new Error("storage is blocked")])
        expect(run(none, system).dataset.theme).toBe(system ? "dark" : "light");
    }
  });

  it("follows the system while nothing else was chosen", () => {
    const following = run("auto", false);
    following.setSystem(true);
    expect(following.dataset.theme).toBe("dark");
    const chosen = run("light", false);
    chosen.setSystem(true);
    expect(chosen.dataset.theme).toBe("light");
  });

  it("is the same on the sign-in page", () => {
    expect(themeScript("../../../gateway/src/auth/gate-page.ts")).toBe(workbench);
  });
});
