// CHANGELOG.md as data: what check-repo.mjs verifies, and what release.mjs and the Images workflow
// make of it.
const REPO = "https://github.com/NotDesigned/remote-claude-browser";
const UNRELEASED = "未发布";
const SECTIONS = ["新增", "变更", "移除", "升级步骤"];
const NOTHING = "无";

/** Newest first; `sections` keeps every `###` heading with its text. */
function entries(text) {
  return text
    .split(/^(?=## )/m)
    .slice(1)
    .map((part) => {
      const [heading, ...rest] = part.split("\n");
      const [, name, date] = /^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/.exec(heading) ?? [];
      const body = rest.join("\n").replace(/^\[[^\]]+\]: .*$/gm, "");
      const sections = body
        .split(/^### /m)
        .slice(1)
        .map((section) => {
          const end = section.indexOf("\n");
          return [section.slice(0, end), section.slice(end).trim()];
        });
      return { heading, name, date, sections };
    });
}

/** The version of the newest dated entry. */
export const released = (text) => entries(text).find((entry) => entry.date)?.name;

const compare = (from, to) => `${REPO}/compare/${from}...${to}`;

function newer(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  const at = x.findIndex((part, index) => part !== y[index]);
  return at >= 0 && x[at] > y[at];
}

export function changelogProblems(text) {
  const problems = [];
  const all = entries(text);
  if (all[0]?.name !== UNRELEASED) problems.push(`the first entry must be [${UNRELEASED}]`);
  for (const { heading, name, date, sections } of all) {
    if (name !== UNRELEASED && !(date && /^\d+\.\d+\.\d+$/.test(name)))
      problems.push(`"${heading}" is not "## [x.y.z] - YYYY-MM-DD"`);
    if (sections.map(([title]) => title).join() !== SECTIONS.join())
      problems.push(`${heading}: the sections must be ${SECTIONS.join(" / ")}`);
    for (const [title, body] of sections)
      if (!body) problems.push(`${heading}: 「${title}」 is empty; write 「${NOTHING}」`);
  }

  const links = [...text.matchAll(/^\[([^\]]+)\]: (.*)$/gm)].map((match) => match.slice(1));
  const names = all.map(({ name }) => name);
  if (links.map(([name]) => name).join() !== names.join())
    problems.push("the links at the end must name every entry, in the same order");
  const tag = (name) => (name === UNRELEASED ? "HEAD" : `v${name}`);
  for (const [index, [name, url]] of links.entries()) {
    const older = names[index + 1];
    // The fork's first release and the upstream one have nothing here to compare with.
    const wanted =
      index < names.length - 2 ? compare(tag(older), tag(name)) : `/releases/tag/${tag(name)}`;
    if (!url.endsWith(wanted)) problems.push(`the link of [${name}] must be ${wanted}`);
    if (index > 0 && older && !newer(name, older))
      problems.push(`[${name}] stands above [${older}]`);
  }
  return problems;
}

/** The changelog with everything under 未发布 released as `version` on `date`. */
export function release(text, version, date) {
  const [unreleased] = entries(text);
  const previous = released(text);
  if (!/^\d+\.\d+\.\d+$/.test(version) || !newer(version, previous))
    throw new Error(`${version} is not a version after ${previous}`);
  if (unreleased.sections.every(([, body]) => body === NOTHING))
    throw new Error(`CHANGELOG.md has nothing under [${UNRELEASED}]`);
  const empty = SECTIONS.map((title) => `### ${title}\n\n${NOTHING}\n\n`).join("");
  return text
    .replace(
      `## [${UNRELEASED}]\n\n`,
      () => `## [${UNRELEASED}]\n\n${empty}## [${version}] - ${date}\n\n`,
    )
    .replace(
      /^\[未发布\]: .*$/m,
      () =>
        `[${UNRELEASED}]: ${compare(`v${version}`, "HEAD")}\n[${version}]: ${compare(`v${previous}`, `v${version}`)}`,
    );
}

/** The GitHub release's text: the entry's sections that say something, then the images. */
export function releaseNotes(text, version, images) {
  const entry = entries(text).find(({ name }) => name === version);
  if (!entry) throw new Error(`CHANGELOG.md has no [${version}]`);
  const file = (path) => `${REPO}/blob/v${version}/${path}`;
  // A release page has no docs/ beside it.
  const absolute = (body) =>
    body.replace(/\]\((?!#|[a-z][\w+.-]*:)([^)\s]+)\)/gi, (_, path) => `](${file(path)})`);
  return [
    ...entry.sections
      .filter(([, body]) => body !== NOTHING)
      .map(([title, body]) => `## ${title}\n\n${absolute(body)}`),
    `## 预构建镜像\n\n${images.map((image) => `- \`${image}:v${version}\``).join("\n")}`,
    `[升级方法](${file("docs/deployment.md#升级")}) · [更新记录](${file("CHANGELOG.md")})\n`,
  ].join("\n\n");
}
