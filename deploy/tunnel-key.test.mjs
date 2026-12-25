// What the entry host's key can do on the server, asked of a real sshd with the line that
// docs/deployment.md tells an operator to install.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const SSHD = "/usr/sbin/sshd";
const exec = promisify(execFile);

/** The port of a loopback server that answers with this text. */
async function answering(t, text) {
  const server = createServer((socket) => socket.end(text)).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  return server.address().port;
}

test(
  "the documented tunnel key forwards to the gateway's port and can do nothing else",
  // Run by root, sshd wants a user and a directory of its own; by anybody else, it admits that person.
  { skip: existsSync(SSHD) && process.getuid() !== 0 ? false : "needs sshd and an ordinary user" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "tunnel-key-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = (name) => join(directory, name);
    for (const name of ["host", "id"])
      await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path(name)]);
    const gateway = await answering(t, "gateway");
    const other = await answering(t, "other");

    const docs = await readFile(new URL("../docs/deployment.md", import.meta.url), "utf8");
    const [, options] = /^(restrict\S*) ssh-ed25519 AAAA/m.exec(docs);
    assert.match(options, /"127\.0\.0\.1:3010"/);
    await writeFile(
      path("authorized_keys"),
      `${options.replace(":3010", `:${gateway}`)} ${await readFile(path("id.pub"), "utf8")}`,
    );
    await writeFile(
      path("config"),
      `HostKey ${path("host")}\nAuthorizedKeysFile ${path("authorized_keys")}\nStrictModes no\n`,
    );
    const ssh = (...args) =>
      exec(
        "ssh",
        [
          ...["-F", "none", "-i", path("id"), "-o", "BatchMode=yes"],
          ...["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"],
          ...["-o", "ExitOnForwardFailure=yes"],
          // One sshd for this connection, on its pipe: no port to find and no daemon to stop.
          ...["-o", `ProxyCommand=${SSHD} -i -f ${path("config")}`],
          ...[`${userInfo().username}@server`, ...args],
        ],
        { timeout: 10_000 },
      );
    const refused = (message) => (error) => {
      assert.equal(error.killed, false, "refused, not left waiting");
      assert.equal(error.stdout, "");
      assert.match(error.stderr, message);
      return true;
    };

    assert.equal((await ssh("-W", `127.0.0.1:${gateway}`)).stdout, "gateway");
    await assert.rejects(ssh("-W", `127.0.0.1:${other}`), refused(/administratively prohibited/));
    await assert.rejects(ssh("echo", "a command ran"), (error) => {
      assert.doesNotMatch(error.stdout, /a command ran/);
      return true;
    });
    await assert.rejects(
      ssh("-N", "-R", `127.0.0.1:0:127.0.0.1:${gateway}`),
      refused(/remote port forwarding failed/),
    );
  },
);
