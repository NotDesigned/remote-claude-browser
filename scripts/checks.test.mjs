// What `pnpm check` is there to catch, tried on a copy of the repository.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const repository = fileURLToPath(new URL("..", import.meta.url));
const copy = mkdtempSync(join(tmpdir(), "checks-test-"));
after(() => rmSync(copy, { recursive: true, force: true }));

/** @type {(cwd: string, ...args: string[]) => string} */
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
for (const file of git(
  repository,
  ...["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
).split("\0"))
  if (file && existsSync(join(repository, file)))
    cpSync(join(repository, file), join(copy, file), { recursive: true });
git(copy, "init", "-q");
git(copy, "add", "--all", "--force");

/**
 * What a check reports once `edit` has changed `file`; a file that does not exist starts empty.
 * @param {string} check
 * @param {string} file
 * @param {(text: string) => string} edit
 */
function report(check, file, edit) {
  const path = join(copy, file);
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const changed = edit(before ?? "");
  assert.notEqual(changed, before, "the edit found its place");
  writeFileSync(path, changed);
  try {
    return spawnSync(process.execPath, [check], { cwd: copy, encoding: "utf8" }).stderr;
  } finally {
    if (before === undefined) rmSync(path);
    else writeFileSync(path, before);
  }
}

for (const [form, mount] of [
  ["short", "- /var/run/docker.sock:/var/run/docker.sock"],
  ["quoted", '- "/var/run/docker.sock":/var/run/docker.sock'],
  ["variable", "- ${DOCKER_SOCKET:-/var/run/docker.sock}:/var/run/docker.sock"],
  ["long", "- type: bind\n        source: /var/run/docker.sock\n        target: /docker"],
])
  test(`only cpa-broker mounts the Docker socket, in the ${form} form too`, () => {
    const problems = report("scripts/check-repo.mjs", "compose.yml", (text) =>
      text.replace("\n    volumes:\n", (volumes) => `${volumes}      ${mount}\n`),
    );
    assert.match(problems, /^compose\.yml: only cpa-broker may mount the Docker socket$/m);
  });

for (const [name, find, replacement, problem] of [
  [
    "a commented-out step",
    /^( *)(run: pnpm run test:two-client)$/m,
    "$1# $2",
    /^test:two-client: CI never runs it/m,
  ],
  [
    "a test named in a trailing comment",
    "run: pnpm run test:live-tree-accept",
    'run: "true" # pnpm run test:live-tree-accept',
    /^test:live-tree-accept: CI never runs it/m,
  ],
  ["a missing type check", "- run: pnpm run typecheck\n", "\n", /^typecheck: CI never runs it/m],
  ["a missing audit", "- run: pnpm run audit:prod\n", "\n", /^audit:prod: CI never runs it/m],
])
  test(`${name} does not count as run by CI`, () => {
    const problems = report("scripts/check-repo.mjs", ".github/workflows/ci.yml", (text) =>
      text.replace(find, replacement),
    );
    assert.match(problems, problem);
  });

for (const file of ["hub/view.accept.ts", "launch.accept.ts"])
  test(`running hub/viewport and browser/launch does not cover ${file}`, () => {
    const path = `packages/gateway/src/${file}`;
    const problems = report("scripts/check-repo.mjs", path, () => "export {};\n");
    assert.match(problems, new RegExp(`^${path}: CI never runs it`, "m"));
  });

for (const [file, text, name] of [
  ["docs/deployment.md", "把 `MIRROR_NOPE` 设为 `1`。", "MIRROR_NOPE"],
  ["docs/troubleshooting.md", "```bash\nSERVER_NOPE=1 docker compose up -d\n```", "SERVER_NOPE"],
  ["docs/admin.md", "见 `MIRROR_NOPE_*`。", "MIRROR_NOPE_*"],
])
  test(`${file} cannot name ${name}, which does not exist`, () => {
    const problems = report("scripts/docs-check.mjs", file, (before) => `${before}\n${text}\n`);
    assert.equal(problems.split("\n")[0], `${file}: no variable ${name} in docs/configuration.md`);
  });

test("a version whose notes cannot be written gets no GitHub release", () => {
  const [, step] = /Publish the GitHub release\n[^]*?run: \|\n([^]*?)(?=\n {0,6}\S|$)/.exec(
    readFileSync(join(copy, ".github/workflows/images.yml"), "utf8"),
  );
  // There is no release yet; `create` reads its notes and says so.
  const gh = 'gh() { [[ $2 == create ]] && cat "${@: -1}" && echo created; }';
  const publish = () =>
    spawnSync("bash", ["-e", "-c", `${gh}\n${step}`], {
      cwd: copy,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF_NAME: "v0.0.0", RUNNER_TEMP: copy },
    });
  assert.match(publish().stdout, /^## [^]*\ncreated\n$/);

  const changelog = join(copy, "CHANGELOG.md");
  const text = readFileSync(changelog, "utf8");
  writeFileSync(changelog, text.replaceAll("## [", "## "));
  const { status, stdout } = publish();
  writeFileSync(changelog, text);
  assert.notEqual(status, 0);
  assert.equal(stdout, "");
});

const eslint = new ESLint({
  cwd: repository,
  ruleFilter: ({ ruleId }) => ruleId.startsWith("no-restricted"),
  overrideConfig: { languageOptions: { parserOptions: { project: null } } },
});
for (const [path, code, message] of [
  ["viewer/src/accounts.ts", 'import { x } from "../../gateway/src/x";', /on the wire/],
  ["viewer/src/accounts.ts", 'export * from "@mirror/gateway";', /on the wire/],
  ["viewer/src/accounts.ts", 'void import("../../gateway/src/x");', /on the wire/],
  ["viewer/src/accounts.ts", 'type X = typeof import("../../gateway/src/x");', /on the wire/],
  ["gateway/src/periodic.ts", 'void import("../../viewer/src/x");', /on the wire/],
  ["gateway/src/periodic.ts", 'void import("@mirror/protocol");'],
  ["agent/src/index.ts", 'type X = import("../../gateway/src/x").X;', /protocol only/],
  ["protocol/src/index.ts", 'void import("@mirror/agent");', /builds on protocol/],
  ["gateway/src/periodic.ts", 'send("Runtime.enable");', /Pages can detect/],
  ["gateway/src/periodic.ts", 'import { env } from "node:process";', /global process/],
  ["gateway/src/periodic.ts", 'import { env } from "process";', /global process/],
])
  test(`${message ? "refused" : "allowed"} in ${path}: ${code}`, async () => {
    const [{ messages }] = await eslint.lintText(code, {
      filePath: join(repository, "packages", path),
    });
    if (message) assert.match(messages[0]?.message ?? "nothing", message);
    else assert.deepEqual(messages, []);
  });
