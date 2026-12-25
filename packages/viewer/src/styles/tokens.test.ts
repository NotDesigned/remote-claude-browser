// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..");
/** The sign-in page wears tokens.css and ui.css too, under a small sheet of its own. */
const GATE_PAGE = join(SRC, "../../gateway/src/auth/gate-page");
const files = [
  ...readdirSync(SRC, { recursive: true, encoding: "utf8" }).map((file) => join(SRC, file)),
  `${GATE_PAGE}.css`,
  `${GATE_PAGE}.ts`,
];
const read = (file: string) => readFileSync(file, "utf8");
const name = (file: string) => relative(SRC, file);

const TOKENS = join(import.meta.dirname, "tokens.css");
const sheets = files
  .filter((file) => file.endsWith(".css"))
  .map((file) => ({ file, css: read(file).replace(/\/\*[\s\S]*?\*\//g, "") }));
const scripts = files
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .map(read);
const tokens = sheets.find(({ file }) => file === TOKENS)!.css;
const shell = sheets.find(({ file }) => file.endsWith("shell.css"))!.css;

/** What each property may say outside tokens.css; `var(--…)` is already taken out of the value. */
const RULES: [RegExp, RegExp, string][] = [
  [/./, /#[\da-f]{3,8}\b|\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(|\b(?:white|black)\b/i, "colour"],
  [/^font-size$/, /\d(?!\d*(?:\.\d+)?em)/, "font size"],
  [/^font$/, /^(?!inherit$)/, "font size"],
  [/^border(?:-\w+)*-radius$/, /[1-9]/, "radius"],
  [/^z-index$/, /\d/, "layer"],
  [/^(?:box|text)-shadow$/, /\d/, "shadow"],
  [/^(?:transition|animation)/, /\d+m?s\b/, "duration"],
  // 1px and 2px are hairlines and optical corrections, not steps of the scale.
  [
    /^(?:margin|padding|gap|row-gap|column-gap)/,
    /\b(?!0|[12]px)\d+(?:\.\d+)?(?:px|r?em)\b/,
    "space",
  ],
];

describe("the style sheets", () => {
  it("take every colour, size, radius, shadow, layer, duration and space from tokens.css", () => {
    const raw = sheets
      .filter(({ file }) => file !== TOKENS)
      .flatMap(({ file, css }) =>
        [...css.matchAll(/(?<=[;{]\s*)([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)].flatMap(
          ([, property, value]) =>
            RULES.filter(
              ([applies, forbidden]) =>
                applies.test(property!) &&
                forbidden.test(value!.replace(/var\(--[\w-]+(?:,[^()]*)?\)/g, "").trim()),
            ).map(([, , what]) => `${name(file)}: ${what} in ${property}: ${value}`),
        ),
      );
    expect(raw).toEqual([]);
  });

  it("are where a component's colours come from", () => {
    // A mail is drawn on its own white page, not on the workbench (mail-view.tsx).
    const raw = files
      .filter((file) => /\.tsx$|gate-page\.ts$/.test(file))
      .filter((file) => !/\.test\.tsx$|mail-view\.tsx$/.test(file))
      .flatMap((file) =>
        [...read(file).matchAll(/["'`](?:#[\da-f]{3,8}|rgba?\([^"'`]*)["'`]/gi)].map(
          ([colour]) => `${name(file)}: ${colour}`,
        ),
      );
    expect(raw).toEqual([]);
  });

  it("use only properties that something sets, and every token", () => {
    const css = sheets.map((sheet) => sheet.css).join("\n");
    const set = new Set([
      ...[...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!),
      ...scripts.flatMap((code) => [...code.matchAll(/"(--[\w-]+)"/g)].map((match) => match[1]!)),
    ]);
    const used = new Set(
      [css, ...scripts].flatMap((text) =>
        [...text.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]!),
      ),
    );
    expect([...used].filter((property) => !set.has(property))).toEqual([]);
    const declared = [...tokens.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!);
    expect(declared.filter((token) => !used.has(token))).toEqual([]);
  });

  it("have no rule for a class or an id that no component has", () => {
    const code = scripts.join("\n");
    const dead = sheets.flatMap(({ file, css }) =>
      [...css.matchAll(/([^{}]+)\{/g)]
        .flatMap(([, selector]) => [...selector!.matchAll(/[.#]([a-zA-Z][\w-]*)/g)])
        .map((match) => match[1]!)
        // rrweb's own elements (styles/mirror.css), and #root of index.html.
        .filter((mark) => !mark.startsWith("replayer-") && mark !== "root")
        .filter((mark) => !new RegExp(`(?<![\\w-])${mark}(?![\\w-])`).test(code))
        .map((mark) => `${name(file)}: ${mark}`),
    );
    expect([...new Set(dead)]).toEqual([]);
  });
});

type Rgb = number[];
const rgb = (hex: string): Rgb =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255);

/** WCAG relative luminance. */
function luminance(colour: Rgb): number {
  const [r, g, b] = colour.map((value) => {
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

const contrast = (a: Rgb, b: Rgb): number => {
  const [dark, light] = [a, b].map(luminance).sort((a, b) => a - b);
  return (light! + 0.05) / (dark! + 0.05);
};

describe.each(["light", "dark"])("the %s theme", (theme) => {
  const colours = Object.fromEntries(
    [...tokens.matchAll(/:root(\[data-theme="dark"\])?\s*\{([^}]*)\}/g)]
      .filter(([, dark]) => !dark || theme === "dark")
      .flatMap(([, , body]) => [...body!.matchAll(/--([\w-]+):\s*(#[\da-f]{6});/g)])
      .map((match) => [match[1]!, match[2]!]),
  );
  // Text, and every surface it is written on.
  const PAIRS: [string, string[]][] = [
    ["ink", ["bg", "surface", "sunken", "chosen", "accent-soft"]],
    ["muted", ["bg", "surface", "sunken", "accent-soft"]],
    ["faint", ["bg", "surface", "sunken"]],
    ["accent-strong", ["bg", "surface"]],
    ["ok", ["bg", "surface", "sunken"]],
    ["bad", ["bg", "surface", "bad-soft"]],
    ["on-accent", ["accent", "accent-strong", "bad"]],
    ["warn-ink", ["warn-bg"]],
  ];
  it.each(PAIRS.flatMap(([text, on]) => on.map((surface) => [text, surface])))(
    "has %s readable on %s",
    (text, surface) => {
      expect(contrast(rgb(colours[text]!), rgb(colours[surface]!))).toBeGreaterThanOrEqual(4.5);
    },
  );

  // A group's title is written on its colour, mixed with the bar's; its line has it as it is.
  it.each(Object.keys(colours).filter((name) => name.startsWith("group-")))(
    "has the title and the line of a %s readable",
    (name) => {
      const share = Number(/--group\) (\d+)%/.exec(shell)![1]) / 100;
      const [group, bar] = [rgb(colours[name]!), rgb(colours.surface!)];
      const under = group.map((value, at) => share * value + (1 - share) * bar[at]!);
      expect(contrast(rgb(colours.ink!), under)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(group, bar)).toBeGreaterThanOrEqual(3);
    },
  );

  // It is the only way back to the bars, and lies over pages of any colour.
  it("leaves the unused ball visible over a page", () => {
    const rest = Number(/--ball-rest:\s*([\d.]+)/.exec(tokens)![1]);
    for (const page of ["#ffffff", colours.bg!, "#000000"].map(rgb)) {
      const seen = (colour: string) =>
        rgb(colour).map((value, at) => rest * value + (1 - rest) * page[at]!);
      expect(contrast(seen(colours.muted!), seen(colours.surface!))).toBeGreaterThanOrEqual(3);
    }
  });
});
