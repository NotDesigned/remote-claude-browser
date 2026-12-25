import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("setup-fingerprint.sh", import.meta.url));
const onlyThere = { skip: process.arch !== "x64" && "the script supports x64 only" };

/** Installs an archive into a new directory, with these stand-ins for programs. */
async function setup(t, programs = {}) {
  const directory = await mkdtemp(join(tmpdir(), "setup-fingerprint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "bin"));
  for (const [name, body] of Object.entries(programs)) {
    await writeFile(join(directory, "bin", name), `#!/bin/sh\n${body}\n`);
    await chmod(join(directory, "bin", name), 0o755);
  }
  await writeFile(join(directory, "archive"), "not the browser");
  return {
    installed: () => readdir(join(directory, "engines")).catch(() => []),
    install: () =>
      promisify(execFile)("bash", [script, `${directory}/engines/new`, `${directory}/archive`], {
        env: { ...process.env, PATH: `${directory}/bin:${process.env.PATH}` },
      }),
  };
}

test("an archive that is not the pinned release is refused with a reason", onlyThere, async (t) => {
  const { install, installed } = await setup(t);
  await assert.rejects(install(), (error) => {
    assert.match(error.stderr, /archive is not the pinned release/);
    return true;
  });
  assert.deepEqual(await installed(), []);
});

test("a new engine appears whole, by a rename beside its place", onlyThere, async (t) => {
  const { install, installed } = await setup(t, {
    sha256sum: "",
    tar: 'while [ "$1" != --directory ]; do shift; done; cp /bin/sh "$2/chrome"; echo GPL > "$2/LICENSE"',
    // From anywhere else, such as a /tmp on another disk, a move is a copy that can stop half way.
    mv: 'case $1 in "$(dirname "$2")"/*) exec /bin/mv "$@" ;; esac; mkdir "$2"; exit 1',
  });
  await install();
  assert.deepEqual(await installed(), ["new"]);
});
