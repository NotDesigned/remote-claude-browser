// The Chrome the smokes drive. CHROME_PATH first (CI sets /usr/bin/google-chrome), then
// CLAUDE_TEST_CHROME, then a system Chrome that exists, then Playwright's bundled Chromium. An
// empty variable counts as unset. Plain JavaScript so both .mjs and .mts smokes can import it.
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const SYSTEM_CHROMES = ["/opt/claude-test-chrome/chrome", "/usr/bin/google-chrome"];

/** @returns {string} */
export function chromePath(env = process.env) {
  return (
    env.CHROME_PATH ||
    env.CLAUDE_TEST_CHROME ||
    SYSTEM_CHROMES.find((path) => existsSync(path)) ||
    chromium.executablePath()
  );
}
