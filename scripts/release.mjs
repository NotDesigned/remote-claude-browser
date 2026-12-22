#!/usr/bin/env node
// pnpm release <x.y.z>: from an up-to-date main, commits the release on the branch release-<x.y.z>:
// every package.json's version, the changelog's date and links. Merge it as a pull request, then
// tag the merge commit; the Images workflow does the rest (CONTRIBUTING.md).
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { release } from "./lib/changelog.mjs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const run = (command, ...args) => execFileSync(command, args, { stdio: "inherit" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const stop = (message) => {
  console.error(`release: ${message}`);
  process.exit(1);
};

const version = process.argv[2];
if (!version) stop("usage: pnpm release <x.y.z>");
if (git("status", "--porcelain")) stop("the working tree has changes");
run("git", "fetch", "--quiet", "--tags", "origin", "main");
if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) stop("HEAD is not origin/main");
if (git("tag", "--list", `v${version}`)) stop(`v${version} exists`);

let changelog;
try {
  const today = new Date().toISOString().slice(0, 10);
  changelog = release(readFileSync("CHANGELOG.md", "utf8"), version, today);
} catch (error) {
  stop(error.message);
}
const manifests = ["package.json", ...globSync("packages/*/package.json")];
git("switch", "--quiet", "--create", `release-${version}`);
writeFileSync("CHANGELOG.md", changelog);
for (const file of manifests)
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(/^( {2}"version": )".*"/m, `$1"${version}"`),
  );
run("node", "scripts/check-repo.mjs");
run("node", "scripts/docs-check.mjs");
run("git", "commit", "--quiet", "--message", `Release ${version}`, "CHANGELOG.md", ...manifests);
console.log(`Committed on release-${version}. Once it is merged and pulled:
  git tag v${version} && git push origin v${version}`);
