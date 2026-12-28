// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

/**
 * rrweb gives a replay the size of its first Meta a task after it was made. The live mirror builds
 * the page at once, so a new size of the page may be there first, and was undone by the older one:
 * a phone kept the page as wide as a desktop has it. patches/@rrweb__replay@2.1.1.patch.
 */
const dist = dirname(createRequire(import.meta.url).resolve("@rrweb/replay"));
const FIRST_SIZE =
  /const \{ width, height \} = firstMeta\.data;\n\s*setTimeout\(.*[\s\S]*?\}, 0\);/;

it.each(["replay.js", "replay.cjs"])("keeps the size a page has by now in %s", (file) => {
  const source = readFileSync(join(dist, file), "utf8").match(FIRST_SIZE)?.[0];
  expect(source).toBeDefined();
  const sizes = (built: boolean) => {
    const emitted: unknown[] = [];
    const replayer = {
      firstFullSnapshot: false,
      emitter: { emit: (_event: string, size: unknown) => emitted.push(size) },
    };
    const later: (() => void)[] = [];
    new Function("firstMeta", "ReplayerEvents", "setTimeout", source!).call(
      replayer,
      { data: { width: 2560, height: 1457 } },
      { Resize: "resize" },
      (task: () => void) => later.push(task),
    );
    replayer.firstFullSnapshot = built;
    for (const task of later) task();
    return emitted;
  };
  expect(sizes(true)).toEqual([]);
  expect(sizes(false)).toEqual([{ width: 2560, height: 1457 }]);
});
