#!/usr/bin/env node
// Prints the GitHub release's text for the version in package.json: its changelog entry and the
// images the Images workflow publishes, which runs this once they are up.
import { readFileSync } from "node:fs";
import { releaseNotes } from "./lib/changelog.mjs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const images = [...read(".github/workflows/images.yml").matchAll(/- name: (\S+)\n\s+context:/g)];
process.stdout.write(
  releaseNotes(
    read("CHANGELOG.md"),
    JSON.parse(read("package.json")).version,
    images.map(([, name]) => `ghcr.io/notdesigned/remote-claude-browser-${name}`),
  ),
);
