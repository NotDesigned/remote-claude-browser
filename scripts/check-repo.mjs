#!/usr/bin/env node
// What must agree across the repository: versions, the changelog, the notices, what CI runs, who may
// hold the Docker socket, and where tests open windows. Documentation has its own check (docs-check.mjs), imports theirs
// (eslint.config.mjs, knip.json).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changelogProblems, released } from "./lib/changelog.mjs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const problems = [];
const read = (file) => readFileSync(file, "utf8");
/** Without YAML and shell comments. */
const uncommented = (file) => read(file).replace(/(^|\s)#.*$/gm, "$1");
const manifest = JSON.parse(read("package.json"));
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file && existsSync(file));

// ------------------------------------------------------------------ versions
const changelog = read("CHANGELOG.md");
problems.push(...changelogProblems(changelog).map((problem) => `CHANGELOG.md: ${problem}`));
for (const file of files.filter((file) => /^(packages\/[^/]+\/)?package\.json$/.test(file))) {
  const { version } = JSON.parse(read(file));
  if (version !== released(changelog))
    problems.push(`${file}: version ${version}, but CHANGELOG.md is at ${released(changelog)}`);
}

const node = read(".nvmrc").trim();
if (read(".node-version").trim() !== node) problems.push(".node-version differs from .nvmrc");
if (!manifest.engines.node.startsWith(`>=${node} `))
  problems.push(`package.json: engines.node does not start at .nvmrc's ${node}`);
if (manifest.packageManager !== `pnpm@${manifest.engines.pnpm}`)
  problems.push("package.json: packageManager and engines.pnpm differ");
for (const file of files.filter((file) => /(^|\/)Dockerfile/.test(file)))
  for (const [, version] of read(file).matchAll(/^FROM node:([\d.]+)/gm))
    if (version !== node) problems.push(`${file}: Node ${version}, but .nvmrc says ${node}`);

// The notices name the versions of the programs the images carry.
const notices = read("THIRD_PARTY_NOTICES.md");
for (const [file, version] of [
  ["deploy/fetch-mihomo.mjs", /MIHOMO_VERSION = "([^"]+)"/],
  ["deploy/fetch-cpa-panel.mjs", /CPA_PANEL_VERSION = "([^"]+)"/],
  ["scripts/setup-fingerprint.sh", /aliasmode-chromium-([\d.]+)-/],
]) {
  const pinned = version.exec(read(file))?.[1];
  if (!pinned || !notices.includes(pinned))
    problems.push(`THIRD_PARTY_NOTICES.md: does not name ${pinned}, which ${file} pins`);
}

// ------------------------------------------------------------------ what CI runs
/** Checks CI does not run, and why. */
const NOT_IN_CI = {
  "check:fingerprint": "asks live fingerprinting sites, through a running server's exit",
  "check:host": "inspects the deployer's own host",
  "sim:check": "compares every frame with what version 0.19.4 showed: a busy machine is late",
  gallery: "takes pictures for a person to look at",
  "test:profiles-webkit": "needs Playwright's WebKit; test:profiles-ui covers the same in Chrome",
  "test:remote": "drives a deployed server, while nobody uses it",
};
{
  // The workflow, and the package scripts and shell scripts it leads to.
  let reached = uncommented(".github/workflows/ci.yml");
  const followed = new Set();
  const names = Object.keys(manifest.scripts);
  const runs = (name) => new RegExp(`pnpm (run )?${name}(?![\\w:-])`).test(reached);
  for (let size = -1; size !== followed.size;) {
    size = followed.size;
    for (const name of names)
      if (!followed.has(name) && runs(name)) {
        followed.add(name);
        reached += `\n${manifest.scripts[name]}`;
      }
    for (const [file] of reached.matchAll(/scripts\/[\w-]+\.sh/g))
      if (!followed.has(file)) {
        followed.add(file);
        reached += `\n${uncommented(file)}`;
      }
  }
  const globs = [...reached.matchAll(/[\w./-]*\*[\w./*-]*/g)].map(
    ([glob]) => new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`),
  );
  // The script itself, not each file it runs, is what NOT_IN_CI names.
  const excluded = names.filter((name) => NOT_IN_CI[name]).map((name) => manifest.scripts[name]);
  const ran = (file) =>
    excluded.some((command) => command.includes(file)) ||
    // pnpm -F @mirror/gateway runs in that package's folder.
    reached.includes(file.replace("packages/gateway/", "")) ||
    globs.some((glob) => glob.test(file));

  const checks = [
    ...names.filter((name) =>
      /^(test|smoke|check|probe|lint|gallery|build|typecheck|audit)|:check$/.test(name),
    ),
    // packages/*/src/**/*.test.ts are vitest's, which finds them by itself.
    ...files.filter(
      (file) =>
        /^(scripts|deploy|examples)\/.*(smoke\.|acceptance|\.test\.)/.test(file) ||
        /^packages\/.*(\.accept\.|acceptance|\/accept\/)/.test(file),
    ),
  ];
  for (const check of checks) {
    const covered = names.includes(check) ? followed.has(check) : ran(check);
    if (!covered && !NOT_IN_CI[check])
      problems.push(`${check}: CI never runs it; add it to ci.yml, or to NOT_IN_CI with a reason`);
    if (covered && NOT_IN_CI[check]) problems.push(`${check}: CI runs it; drop it from NOT_IN_CI`);
  }
  for (const name of Object.keys(NOT_IN_CI))
    if (!checks.includes(name)) problems.push(`NOT_IN_CI: ${name} does not exist`);
}

// ------------------------------------------------------------------ the Docker socket
// Holding it is root on the host: only cpa-broker, which takes no Docker parameters, does.
for (const file of files.filter((file) => /(^|\/)compose[^/]*\.ya?ml$/.test(file)))
  for (const service of uncommented(file).split(/^(?= {2}\S)/m))
    if (service.includes("docker.sock") && !service.startsWith("  cpa-broker:"))
      problems.push(`${file}: only cpa-broker may mount the Docker socket`);

// ------------------------------------------------------------------ nobody's desktop
// A test's windows open on a display of its own (own-display.test-util.ts), never on the one it was started from.
const OWN_DISPLAY = "packages/gateway/src/browser/own-display.test-util.ts";
/** These run in a container, on a display that they start there. */
const IN_CONTAINER = ["scripts/browser-filesystem-smoke.mjs", "scripts/profile-egress-smoke.mjs"];
for (const file of files.filter(
  (file) =>
    /^(scripts\/.*\.(ts|mts|mjs)|packages\/(.*\.accept\.ts|[^/]+\/test\/.*))$/.test(file) &&
    ![...IN_CONTAINER, "scripts/check-repo.mjs"].includes(file),
)) {
  const source = read(file);
  if (/\benv\.DISPLAY\b|"Xvfb"/.test(source))
    problems.push(`${file}: a test takes its display from ${OWN_DISPLAY}`);
  if (
    /headless: (?!true)|headful: true|CHROME_HEADFUL: "1"/.test(source) &&
    !source.includes("ownDisplay(")
  )
    problems.push(`${file}: opens a window without ownDisplay(), on the desktop of who runs it`);
}

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\ncheck:repo: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(
  "check:repo: versions, changelog, notices, CI coverage, the Docker socket and test displays OK",
);
