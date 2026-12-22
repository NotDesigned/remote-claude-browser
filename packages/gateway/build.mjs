import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build, transformSync } from "esbuild";

const banner = {
  js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);',
};

/** Puts the files that gate-page.ts reads with inline("…") in the bundle. */
const inlineFiles = {
  name: "inline-files",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]gate-page\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replace(/\binline\("(.+?)"\)/g, (_call, file) => {
        const text = readFileSync(join(dirname(path), file), "utf8");
        const small = file.endsWith(".css") && transformSync(text, { loader: "css", minify: true });
        return JSON.stringify(small ? small.code : text);
      }),
    }));
  },
};

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner,
  outfile: "dist/main.mjs",
  sourcemap: false,
  external: ["@fastify/static", "fastify", "puppeteer-core", "undici", "ws"],
  plugins: [inlineFiles],
  logLevel: "warning",
});

console.log("@mirror/gateway: built dist/main.mjs");

await build({
  entryPoints: ["../../deploy/profile-broker.mjs"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner,
  outfile: "dist/profile-broker.mjs",
  external: ["undici"],
  logLevel: "warning",
});
