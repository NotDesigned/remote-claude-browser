// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { followDevice } from "./use-theme";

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
  let seen = () => {};
  const page = {
    documentElement: { dataset },
    hidden: false,
    addEventListener: (type: string, listen: () => void) => {
      expect(type).toBe("visibilitychange");
      seen = listen;
    },
  };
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
    document: page,
  });
  return {
    dataset,
    setSystem: (matches: boolean) => ((system.matches = matches), changed()),
    setHidden: (hidden: boolean) => ((page.hidden = hidden), seen()),
  };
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

  it("stays as it is in the background, and is right again on coming back", () => {
    const phone = run("auto", true);
    phone.setHidden(true);
    // For the app switcher's picture; that it is over the page may never hear.
    phone.setSystem(false);
    expect(phone.dataset.theme).toBe("dark");
    phone.setHidden(false);
    expect(phone.dataset.theme).toBe("light");
  });

  it("is the same on the sign-in page", () => {
    expect(themeScript("../../../gateway/src/auth/gate-page.ts")).toBe(workbench);
  });
});

describe("the device's colours", () => {
  it("are not taken from what iOS does with a page in the background", () => {
    const listeners = new Set<() => void>();
    const target = {
      addEventListener: (_type: string, listen: () => void) => void listeners.add(listen),
      removeEventListener: (_type: string, listen: () => void) => void listeners.delete(listen),
    };
    const query = { matches: true, ...target };
    const page = { hidden: false, ...target };
    const told: boolean[] = [];
    const all = () => [...listeners].forEach((listen) => listen());
    const stop = followDevice(query as never, page as never, (dark) => told.push(dark));
    page.hidden = true;
    query.matches = false;
    all();
    expect(told).toEqual([]);
    // Back, and dark again without a word of it.
    query.matches = true;
    page.hidden = false;
    all();
    expect(told).toEqual([true]);
    // It has become light meanwhile: that is seen on coming back as well.
    page.hidden = true;
    query.matches = false;
    all();
    page.hidden = false;
    all();
    expect(told.at(-1)).toBe(false);
    stop();
    expect(listeners.size).toBe(0);
  });
});
