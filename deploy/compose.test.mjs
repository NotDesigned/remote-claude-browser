// What Compose, its examples and the scripts in the image must agree on.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { MIHOMO_ROUTING_MARK } from "../packages/gateway/src/egress/mihomo.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

for (const directory of ["", "client/"])
  test(`${directory}.env.example lists every variable Compose reads, and repeats no other default`, () => {
    /** Name to default; undefined for a variable that must be set. */
    const defaults = new Map();
    for (const file of readdirSync(new URL(directory || ".", root)))
      if (/^compose.*\.yml$/.test(file))
        for (const [, name, kind, value] of read(directory + file)
          .replace(/^\s*#.*$/gm, "")
          .matchAll(/\$\{([A-Z_]+)(:[-?])?([^}]*)\}/g)) {
          assert.ok(kind, `${file}: ${name} needs a default (:-) or a message (:?)`);
          const fallback = kind === ":-" ? value : undefined;
          if (defaults.has(name))
            assert.equal(
              fallback,
              defaults.get(name),
              `${file}: ${name} has another default elsewhere`,
            );
          defaults.set(name, fallback);
        }
    const examples = new Map(
      [...read(`${directory}.env.example`).matchAll(/^(# )?([A-Z_]+)=(.*)$/gm)]
        .filter(([, , name]) => name !== "COMPOSE_FILE") // Compose reads this one by itself.
        .map(([, comment, name, value]) => [name, { set: !comment, value }]),
    );
    assert.deepEqual([...examples.keys()].sort(), [...defaults.keys()].sort());
    for (const [name, { set, value }] of examples) {
      const fallback = defaults.get(name);
      // A required variable or an image has an example; its default could not be one.
      if (fallback === undefined || name.endsWith("_IMAGE")) continue;
      assert.equal(value, fallback, `${name} shows the default`);
      // Copied into .env, it would keep today's default when a later version changes it.
      if (set) assert.equal(value, "", `${name} must be commented out`);
    }
  });

test("profile-network.sh routes the traffic that Mihomo marks", () => {
  const [, mark] = /rule add priority 99 fwmark (\S+) lookup main/.exec(
    read("deploy/profile-network.sh"),
  );
  assert.equal(Number(mark), MIHOMO_ROUTING_MARK);
});

test("a profile's exit and the server's own firewall refuse the same private networks", () => {
  const networks = (path) =>
    [...read(path).matchAll(/for network in ([^;]+);/g)]
      .map(([, list]) => list.replaceAll("\\\n", " ").trim().split(/\s+/).sort().join(" "))
      .sort();
  const server = networks("deploy/server-egress.sh");
  assert.equal(server.length, 2, "one list for IPv4 and one for IPv6");
  assert.deepEqual(networks("deploy/profile-network.sh"), server);
});
