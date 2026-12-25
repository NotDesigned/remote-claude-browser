import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const read = (name) => readFile(new URL(name, import.meta.url), "utf8");

test("the browser opens no window of its own over a page", async () => {
  const policies = JSON.parse(await read("./browser-policies.json"));
  // "Save password?" and its leak warning are Chromium's own windows, which the picture shows and
  // input cannot reach. Saved site logins are cookies, which these leave alone.
  assert.equal(policies.PasswordManagerEnabled, false);
  assert.equal(policies.PasswordLeakDetectionEnabled, false);
  assert.equal(policies.AutofillAddressEnabled, false);
  assert.equal(policies.AutofillCreditCardEnabled, false);
  assert.equal(policies.TranslateEnabled, false);
  // Its red lines would show in picture mode, and its dictionary comes from outside.
  assert.equal(policies.SpellcheckEnabled, false);
  // Its preview opens where nobody sees it, and the page stands still until somebody closes it.
  assert.equal(policies.PrintingEnabled, false);
  assert.equal(policies.DefaultNotificationsSetting, 2);
  assert.equal(policies.DefaultBrowserSettingEnabled, false);
  assert.equal(policies.BrowserSignin, 0);
});

test("a browser gets the Claude extension from the store, and only when its profile asks", async () => {
  const policies = JSON.parse(await read("./claude-extension-policies.json"));
  const gateway = await read("../packages/gateway/src/browser/claude-extension.ts");
  const [, id] = /CLAUDE_EXTENSION_ID = "([a-p]{32})"/.exec(gateway);
  assert.deepEqual(policies.ExtensionSettings, {
    [id]: {
      installation_mode: "force_installed",
      update_url: "https://clients2.google.com/service/update2/crx",
    },
  });
  // Without it Chromium keeps the gateway out of the pages of an extension that a policy installed.
  assert.equal(policies.DeveloperToolsAvailability, 1);
  assert.match(await read("./Dockerfile.server"), /deploy\/claude-extension-policies\.json/);
  assert.match(
    await read("./browser-filesystem.sh"),
    /if \[ -n "\$\{MIRROR_BROWSER_CLAUDE_EXTENSION:-\}" \]; then[^]*?claude-extension-policies\.json[^]*?\nfi\n/,
  );
});

test("Chromium's own settings are out of reach where an extension could open them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "browser-policies-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managed = join(root, "etc/chromium/policies/managed");
  await mkdir(managed, { recursive: true });
  const [lines] = /^blocked=[^]*?workspace\.json"$/m.exec(await read("./browser-filesystem.sh"));
  const policies = async (env) => {
    execFileSync("/bin/sh", ["-euc", lines], { env: { root, ...env } });
    return JSON.parse(await readFile(join(managed, "workspace.json"), "utf8"));
  };
  const usual = {
    URLBlocklist: ["file://*", "filesystem:*", "javascript:*"],
    URLAllowlist: ["about:blank"],
  };
  assert.deepEqual(await policies({}), usual);
  assert.deepEqual(await policies({ MIRROR_BROWSER_CLAUDE_EXTENSION: "1" }), {
    ...usual,
    URLBlocklist: [...usual.URLBlocklist, "chrome://extensions", "chrome://settings"],
  });
});

test("every browser gets the policies, isolated or not", async () => {
  const dockerfile = await read("./Dockerfile.server");
  assert.match(dockerfile, /deploy\/browser-policies\.json/);
  assert.match(dockerfile, /\/etc\/chromium\/policies\/managed\/remote-browser\.json/);
  const filesystem = await read("./browser-filesystem.sh");
  assert.match(
    filesystem,
    /cp "\$\(dirname "\$0"\)\/browser-policies\.json" "\$root\/etc\/chromium\/policies\/managed\/remote-browser\.json"/,
  );
});
