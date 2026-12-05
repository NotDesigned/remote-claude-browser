/** Password masking acceptance: the real agent wire stream never exposes a typed password. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath, decodeChunks } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const plaintext = "P3-secret-CorrectHorse-7842";
const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(AGENT_BUNDLE);
  await page.goto(
    `data:text/html,${encodeURIComponent(`<!doctype html>
      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password">`)}`,
    { waitUntil: "load" },
  );
  await page.waitForFunction(() => window.__mirror_chunks.join("").includes('"kind":"rrweb"'));
  await page.evaluate(() => {
    window.__mirror_chunks = [];
  });

  await page.type("#password", plaintext);
  await page.waitForFunction(() => window.__mirror_chunks.join("").includes('"source":5'));
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));

  assert.equal(await page.$eval("#password", (input) => input.value), plaintext);
  const chunks = await page.evaluate(() => [...window.__mirror_chunks]);
  const wire = chunks.join("");
  assert(!wire.includes(plaintext), "agent wire stream contains the plaintext password");

  const passwordValues = decodeChunks(chunks)
    .filter((message) => message.kind === "rrweb")
    .map((message) => message.e)
    .filter((event) => event.type === 3 && event.data.source === 5)
    .map((event) => event.data.text)
    .filter((value) => typeof value === "string");
  assert(passwordValues.length > 0, "typing emitted no rrweb input events");
  assert(
    passwordValues.every((value) => value.length > 0 && /^[*\u2022\u25cf]+$/u.test(value)),
    `password input events were not fully masked: ${JSON.stringify(passwordValues)}`,
  );
  assert.equal(passwordValues.at(-1).length, plaintext.length);

  console.log(
    `Password masking acceptance: ${passwordValues.length} password input events contained only mask characters`,
  );
} finally {
  await browser.close();
}
