// The rules a reader would otherwise have to remember.
import { fileURLToPath } from "node:url";
import { defineConfig, includeIgnoreFile } from "eslint/config";
import tseslint from "typescript-eslint";

const TESTS = ["**/*.test.*", "**/*.test-util.ts", "**/*.accept.ts", "**/*harness*"];

/**
 * Pages can detect a debugger that enables these CDP domains, so production code never does. A
 * Puppeteer Page enables Runtime by itself.
 */
const DOMAINS = "(Runtime|Debugger|Console|Log)\\.enable|Profiler\\.";
const cdp = [
  `Literal[value=/^(${DOMAINS})/]`,
  `TemplateElement[value.raw=/${DOMAINS}/]`,
  // A command put together from parts: `${domain}.enable`, domain + ".enable".
  "Literal[value=/^\\.enable/]",
  "TemplateElement[value.raw=/^\\.enable/]",
  "CallExpression[callee.property.name='newPage']",
].map((selector) => ({
  selector,
  message: "Pages can detect Runtime, Debugger, Console, Log and Profiler (AGENTS.md).",
}));

/** Packages other than the ones named; protocol is the only one everybody may import. */
const boundary = (packages, message) => ({
  // Every form of import and re-export; no-restricted-imports knows only the static ones.
  selector: `[source.value=/^@mirror\\/(${packages})(\\/|$)|^\\.\\.\\/.*\\b(${packages})\\//]`,
  message,
});
const envImports = ["node:process", "process"].map((name) => ({
  name,
  message: "Use the global process, so the process.env rule sees it.",
}));

export default defineConfig(
  includeIgnoreFile(fileURLToPath(new URL(".gitignore", import.meta.url))),
  {
    files: ["**/*.{ts,tsx,mts,mjs}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: ["packages/*/tsconfig.json", "tsconfig.scripts.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    // An exception is made here, in one place, not by a comment beside the code.
    linterOptions: { noInlineConfig: true },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          allowForKnownSafeCalls: [
            { from: "package", package: "node:test", name: ["test", "describe", "it"] },
          ],
        },
      ],
      // JSX handlers may be async: they report their own failures (viewer/src/async-action.ts).
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
      // `default` settles a switch that handles only some of a union.
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: true },
      ],
    },
  },
  {
    // Local fixture servers: a handler that rejects ends the run, as it should.
    files: ["{scripts,deploy,examples,packages/*/{accept,test}}/**/*.{ts,mts,mjs}"],
    rules: {
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
    },
  },
  {
    // What starts a browser, or a gateway that does.
    files: ["scripts/**/*.{ts,mts}", "packages/gateway/src/**/*{.accept,harness}.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        ...["node:fs", "node:fs/promises"].map((name) => ({
          name,
          importNames: ["mkdtemp", "mkdtempSync"],
          message: "Use ScratchDirectory: a browser still writes while its directory is removed.",
        })),
      ],
    },
  },
  {
    files: ["deploy/**"],
    ignores: TESTS,
    rules: { "no-restricted-syntax": ["error", ...cdp] },
  },
  {
    files: ["packages/{agent,viewer}/src/**"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          property: "createScriptProcessor",
          message:
            "Its two buffers are written over while the page is busy: sound is lost, and heard twice. Use MediaStreamTrackProcessor or a worklet.",
        },
      ],
    },
  },
  {
    files: ["packages/agent/src/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...cdp,
        boundary("gateway|viewer", "The agent runs in the page: protocol only."),
      ],
    },
  },
  {
    files: ["packages/protocol/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...cdp,
        boundary("agent|gateway|viewer", "Every package builds on protocol."),
      ],
    },
  },
  {
    files: ["packages/viewer/src/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        boundary("agent|gateway", "The viewer meets the others on the wire."),
        {
          selector: "Literal[value=/^[ -~]*[a-z] [A-Za-z][ -~]*…$/]",
          message: "What a person reads is Chinese.",
        },
      ],
    },
  },
  {
    files: ["packages/gateway/src/**"],
    ignores: TESTS,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...cdp,
        boundary("viewer", "The gateway meets the viewer on the wire."),
      ],
      "no-restricted-imports": ["error", { paths: envImports }],
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message: "Take the value from gatewaySettings (gateway-settings.ts).",
        },
        { object: "globalThis", property: "process", message: "Use the global process." },
      ],
    },
  },
  {
    // The settings and the parts that own a variable of their own.
    files: [
      "assets/{fetch,limits}.ts",
      "browser/{account-pool,display,engine,inject,launch,pixel-window}.ts",
      "egress/runtime-client.ts",
      "gateway-settings.ts",
      "hub/live-tree/{config,metrics}.ts",
      "input/{acks,relay}.ts",
      "production-guard.ts",
      "px.ts",
      "px-video.ts",
      "routes/profile-routes.ts",
      "serving.ts",
      "session/client-runtime.ts",
    ].map((file) => `packages/gateway/src/${file}`),
    rules: { "no-restricted-properties": "off" },
  },
);
