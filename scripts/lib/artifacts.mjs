// What the smokes leave behind: screenshots and results under artifacts/ in the working
// directory, which .gitignore keeps out of the repository.
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";

const DIRECTORY = "artifacts";

/** Writes artifacts/<name>. A result that can hold logs is written owner-only: { mode: 0o600 }. */
export function writeArtifact(name, data, options) {
  mkdirSync(DIRECTORY, { recursive: true });
  return writeFile(`${DIRECTORY}/${name}`, data, options);
}

/** Takes a picture of a page or an element, artifacts/<name>, with every animation at its end. */
export function screenshot(target, name) {
  return target.screenshot({ path: `${DIRECTORY}/${name}`, animations: "disabled" });
}
