import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("fingerprint-fonts.sh", import.meta.url));
const exec = promisify(execFile);

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), "fingerprint-fonts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("imported fonts are readable by the browsers' user, whatever the umask and their own mode", async (t) => {
  const directory = await temporary(t);
  const fonts = join(directory, "imported");
  await mkdir(join(directory, "source"));
  await writeFile(join(directory, "source/arial.ttf"), "font", { mode: 0o600 });
  await exec(
    "sh",
    ["-c", 'umask 077; exec sh "$@"', "sh", script, "import", "windows", join(directory, "source")],
    { env: { ...process.env, FINGERPRINT_FONTS_DIR: fonts } },
  );
  const mode = async (path) => ((await stat(join(fonts, path))).mode & 0o007).toString(8);
  assert.deepEqual(await Promise.all(["", "windows", "windows/arial.ttf"].map(mode)), [
    "5",
    "5",
    "4",
  ]);
});

test("the check counts the fonts the browsers' user can read, not root's", async (t) => {
  const directory = await temporary(t);
  await writeFile(
    join(directory, "docker"),
    `#!/bin/sh
case "$*" in *"--user browser"*) exit 0 ;; esac
printf '/usr/local/share/fonts/fingerprint/windows/arial.ttf\\tArial\\n'
`,
  );
  await chmod(join(directory, "docker"), 0o755);
  const checked = exec("sh", [script, "check"], {
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
  });
  await assert.rejects(checked, (error) => {
    assert.match(error.stdout, /^windows: 0 of 97 families$/m);
    return true;
  });
});
