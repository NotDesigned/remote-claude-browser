#!/usr/bin/env node
// What must agree across the repository: versions, the changelog, the notices, what CI runs, and who
// may hold the Docker socket. Documentation has its own check (docs-check.mjs), imports theirs
// (eslint.config.mjs, knip.json).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changelogProblems, released } from "./lib/changelog.mjs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const problems = [];
const read = (file) => readFileSync(file, "utf8");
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
  gallery: "takes pictures for a person to look at",
  "test:profiles-webkit": "needs Playwright's WebKit; test:profiles-ui covers the same in Chrome",
  "test:remote": "drives a deployed server, while nobody uses it",
  "packages/gateway/src/browser/nav.accept.ts": "fails on main",
  "packages/gateway/src/input/relay.accept.ts": "fails on main",
  "packages/viewer/accept/p0-viewer.mjs": "fails on main",
  "scripts/input-latency-smoke.mts": "fails on main: retyping a text the page has cleared",
};
{
  // The workflow, and the package scripts and shell scripts it leads to.
  let reached = read(".github/workflows/ci.yml");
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
        reached += `\n${read(file)}`;
      }
  }
  const globs = [...reached.matchAll(/[\w./-]*\*[\w./*-]*/g)].map(
    ([glob]) => new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`),
  );
  // The script itself, not each file it runs, is what NOT_IN_CI names.
  const excluded = names.filter((name) => NOT_IN_CI[name]).map((name) => manifest.scripts[name]);
  const ran = (file) =>
    excluded.some((command) => command.includes(file)) ||
    reached.includes(file.replace("packages/gateway/src/", "").replace(/\.accept\.ts$/, "")) ||
    globs.some((glob) => glob.test(file));

  const checks = [
    ...names.filter((name) => /^(test|smoke|check|probe|lint|gallery)|:check$/.test(name)),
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
  for (const service of read(file).split(/^(?= {2}\S)/m))
    if (service.includes("docker.sock:") && !service.startsWith("  cpa-broker:"))
      problems.push(`${file}: only cpa-broker may mount the Docker socket`);

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\ncheck:repo: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log("check:repo: versions, changelog, notices, CI coverage and the Docker socket OK");
