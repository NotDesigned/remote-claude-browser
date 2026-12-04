// What the smokes leave behind: screenshots and results under artifacts/ in the working
// directory, which .gitignore keeps out of the repository. The helpers only create the directory;
// a file's mode is its caller's (results that can hold logs are written owner-only).
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";

const DIRECTORY = "artifacts";

/** artifacts/<name>, with the directory created. For screenshots and other writers. */
export function artifactPath(name) {
  mkdirSync(DIRECTORY, { recursive: true });
  return `${DIRECTORY}/${name}`;
}

/** Writes artifacts/<name>; options pass through to writeFile (such as { mode: 0o600 }). */
export function writeArtifact(name, data, options) {
  return writeFile(artifactPath(name), data, options);
}
