import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const bootstrap = fileURLToPath(new URL("bootstrap.sh", import.meta.url));

/** Runs the script in an empty directory with stand-ins for docker and curl, which gets an answer only from `reachable`. */
async function run(t, settings = {}, published = "127.0.0.1:3010", reachable = published) {
  const directory = await mkdtemp(join(tmpdir(), "bootstrap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  await mkdir(bin);
  const program = async (name, body) => {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  };
  await program("docker", `case "$*" in *port*) echo "${published}" ;; esac`);
  await program(
    "curl",
    `case "$*" in *"http://${reachable}/healthz"*) echo '{"ok":true,"browser":true}' ;; *) exit 7 ;; esac`,
  );
  const start = () =>
    promisify(execFile)("bash", [bootstrap], {
      cwd: directory,
      timeout: 5000,
      env: { PATH: `${bin}:${process.env.PATH}`, ...settings },
    });
  const { stdout } = await start();
  const env = await readFile(join(directory, ".env"), "utf8");
  return { directory, start, stdout, env };
}

test("a first start writes an .env that opens browser profiles and that only its owner reads", async (t) => {
  const { directory, start, stdout, env } = await run(t);
  assert.match(env, /^COMPOSE_FILE=compose\.yml:compose\.runtime\.yml$/m);
  assert.match(env, /^MIRROR_AUTH_SECRET=[0-9a-f]{64}$/m);
  assert.match(env, /^MIRROR_PUBLIC_ORIGIN=http:\/\/127\.0\.0\.1:3010$/m);
  const [, password] = /^MIRROR_ACCESS_PASSWORD=(\S{32})$/m.exec(env);
  assert.match(stdout, new RegExp(`Password: ${password}`));
  assert.equal((await stat(join(directory, ".env"))).mode & 0o777, 0o600);
  await start();
  assert.equal(await readFile(join(directory, ".env"), "utf8"), env, "a later start keeps it");
});

test("settings given in the environment are kept in .env", async (t) => {
  const { env } = await run(t, { SERVER_PORT: "4010", COMPOSE_FILE: "compose.yml" });
  assert.match(env, /^SERVER_PORT=4010$/m);
  assert.match(env, /^COMPOSE_FILE=compose\.yml$/m);
  assert.match(env, /^MIRROR_PUBLIC_ORIGIN=http:\/\/127\.0\.0\.1:4010$/m);
  assert.doesNotMatch(env, /^SERVER_BIND=/m);
});

test("the server is asked where it is published, on loopback when that is everywhere", async (t) => {
  for (const [published, reachable] of [
    ["10.0.0.5:3010", "10.0.0.5:3010"],
    ["0.0.0.0:3010", "127.0.0.1:3010"],
    ["[::]:3010", "127.0.0.1:3010"],
    ["[::1]:3010", "[::1]:3010"],
  ]) {
    const { stdout } = await run(t, {}, published, reachable);
    assert.ok(stdout.includes(`ready at http://${reachable}\n`), published);
  }
});
