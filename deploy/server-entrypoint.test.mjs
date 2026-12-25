// How a stop goes through the server container. The entrypoint is the real one, with its paths moved
// into a directory; what it starts, and the programs that need root, are stand-ins that note when
// they end.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

/** Listens on a socket when it has a path; ends `closing` ms after SIGTERM, on its second one at once. */
const service = (name, closing, socket = "") => `
const { appendFileSync } = require("node:fs");
const note = (what) => appendFileSync(__dirname + "/log", what + "\\n");
require("node:net").createServer().listen(${JSON.stringify(socket)} || 0, () => note("${name} runs"));
process.once("SIGTERM", () => setTimeout(() => { note("${name} ends"); process.exit(0); }, ${closing}));
`;

test("a stop closes the browsers before their displays, and the network last", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "entrypoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ["bin", "app/dist", "data", "tmp/.X11-unix"])
    await mkdir(join(directory, name), { recursive: true });
  const write = async (name, source) => {
    await writeFile(join(directory, name), source);
    await chmod(join(directory, name), 0o755);
  };
  const log = async () => (await readFile(join(directory, "log"), "utf8")).trim().split("\n");

  await write("gateway.js", service("gateway", 300));
  await write("display.js", service("display", 0, join(directory, "tmp/.X11-unix/X99")));
  await write("runtime.js", service("runtime", 0, join(directory, "runtime.sock")));
  await write("app/dist/main.mjs", `import "../../gateway.js";`);
  await write("app/dist/profile-broker.mjs", `import "../../runtime.js";`);
  for (const [name, source] of Object.entries({
    id: '[ "$2" = browser ] || [ -n "${AS_BROWSER:-}" ] && echo 10001 || echo 0',
    setpriv: 'while [ "${1#--}" != "$1" ]; do shift; done; AS_BROWSER=1 exec "$@"',
    chown: "",
    // Only the display is left of the browser user's processes once the gateway has ended.
    Xvfb: `echo $$ > ${directory}/display.pid; exec node ${directory}/display.js`,
    pkill: `kill "$1" "$(cat ${directory}/display.pid)"`,
    pgrep: `kill -0 "$(cat ${directory}/display.pid)" 2>/dev/null`,
    "egress-tunnel.sh": "",
    "server-egress.sh": "",
  }))
    await write(`bin/${name}`, `#!/bin/sh\n${source}\n`);
  await write("bin/timezone.mjs", `console.log("Etc/UTC");`);
  const places = {
    "/opt/remote-browser": `${directory}/bin`,
    "/run/remote-browser": directory,
    "/app/": `${directory}/app/`,
    "/data": `${directory}/data`,
    "/tmp/": `${directory}/tmp/`,
  };
  await write(
    "bin/server-entrypoint.sh",
    (await read("server-entrypoint.sh")).replace(
      new RegExp(Object.keys(places).join("|"), "g"),
      (path) => places[path],
    ),
  );

  // As Docker's init does, in a process group of its own.
  const entrypoint = spawn(join(directory, "bin/server-entrypoint.sh"), {
    cwd: join(directory, "app"),
    env: {
      PATH: `${directory}/bin:${process.env.PATH}`,
      HOME: join(directory, "home"),
      CHROME_USER_DATA_DIR: join(directory, "data/profile"),
      DISPLAY: ":99",
      MIRROR_PROFILE_EGRESS: "1",
    },
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = once(entrypoint, "exit");
  t.after(() => {
    try {
      process.kill(-entrypoint.pid, "SIGKILL");
    } catch {}
  });
  const deadline = Date.now() + 10_000;
  while (!(await log().catch(() => [])).includes("gateway runs")) {
    assert.ok(Date.now() < deadline, "the gateway starts");
    await new Promise((done) => setTimeout(done, 20));
  }

  // Docker's init signals its child, or with this variable the child's whole process group.
  const toGroup = /^\s+TINI_KILL_PROCESS_GROUP:/m.test(await read("../compose.yml"));
  process.kill(toGroup ? -entrypoint.pid : entrypoint.pid, "SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual((await log()).slice(-3), ["gateway ends", "display ends", "runtime ends"]);
});
