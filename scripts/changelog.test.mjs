import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogProblems, release, released, releaseNotes } from "./lib/changelog.mjs";

const URL = "https://github.com/NotDesigned/remote-claude-browser";
const entry = (title, added = "无") =>
  `## ${title}\n\n### 新增\n\n${added}\n\n### 变更\n\n无\n\n### 移除\n\n无\n\n### 升级步骤\n\n无\n\n`;
const changelog = `# 更新记录

${entry("[未发布]", "- 新功能。")}${entry("[0.2.1] - 2026-02-01")}${entry("[0.2.0] - 2026-01-02")}${entry("[0.1.0] - 2026-01-01")}[未发布]: ${URL}/compare/v0.2.1...HEAD
[0.2.1]: ${URL}/compare/v0.2.0...v0.2.1
[0.2.0]: ${URL}/releases/tag/v0.2.0
[0.1.0]: https://github.com/mystxcal/remote-browser/releases/tag/v0.1.0
`;

test("a well-formed changelog has no problems", () => {
  assert.deepEqual(changelogProblems(changelog), []);
});

for (const [name, from, to, problem] of [
  ["a missing section", "### 移除\n\n无\n\n", "", /sections must be/],
  ["an empty section", "- 新功能。", "", /「新增」 is empty/],
  ["an undated entry", "[0.2.1] - 2026-02-01", "[0.2.1]", /is not "## \[x\.y\.z\]/],
  ["a stale compare link", "v0.2.1...HEAD", "v0.2.0...HEAD", /link of \[未发布\]/],
  ["a missing link", /^\[0\.2\.1\]: .*\n/m, "", /must name every entry/],
  ["entries out of order", /0\.2\.1/g, "0.1.9", /\[0\.1\.9\] stands above \[0\.2\.0\]/],
  ["no unreleased entry", /## \[未发布\][^]*?(?=## )/, "", /first entry/],
])
  test(`${name} is a problem`, () => {
    assert.match(changelogProblems(changelog.replace(from, to)).join("\n"), problem);
  });

test("a release dates the unreleased entry, opens an empty one and moves the links", () => {
  const next = release(changelog, "0.3.0", "2026-03-01");
  assert.deepEqual(changelogProblems(next), []);
  assert.equal(released(next), "0.3.0");
  assert.ok(next.includes(entry("[未发布]") + entry("[0.3.0] - 2026-03-01", "- 新功能。")));
  assert.ok(
    next.includes(
      `[未发布]: ${URL}/compare/v0.3.0...HEAD\n[0.3.0]: ${URL}/compare/v0.2.1...v0.3.0\n`,
    ),
  );
  assert.throws(() => release(next, "0.3.1", "2026-03-02"), /nothing under/);
  assert.throws(() => release(changelog, "0.2.1", "2026-03-01"), /not a version after 0\.2\.1/);
  assert.throws(() => release(changelog, "v0.3.0", "2026-03-01"), /not a version/);
});

test("the release notes hold what changed and the images, not the empty sections", () => {
  const notes = releaseNotes(release(changelog, "0.3.0", "2026-03-01"), "0.3.0", [
    "ghcr.io/x/server",
  ]);
  assert.match(
    notes,
    /^## 新增\n\n- 新功能。\n\n## 预构建镜像\n\n- `ghcr\.io\/x\/server:v0\.3\.0`\n/,
  );
  assert.doesNotMatch(notes, /变更|移除/);
});

test("the release notes link into the repository at that version", () => {
  const links = "- 见[升级](docs/deployment.md#升级)、[说明](https://example.com/a)。";
  const notes = releaseNotes(
    release(changelog.replace("- 新功能。", links), "0.3.0", "2026-03-01"),
    "0.3.0",
    [],
  );
  assert.ok(
    notes.includes(
      `- 见[升级](${URL}/blob/v0.3.0/docs/deployment.md#升级)、[说明](https://example.com/a)。`,
    ),
  );
});
