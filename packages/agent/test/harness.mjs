/** What the agent's browser acceptances share: where Chrome is, and how the binding's chunks decode. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access } from "node:fs/promises";

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/opt/claude-test-chrome/chrome",
];

/**
 * CHROME_PATH, then CLAUDE_TEST_CHROME, as the smokes take them (scripts/lib/chrome.mjs), then the
 * usual places.
 */
export async function chromePath() {
  for (const candidate of [
    process.env.CHROME_PATH,
    process.env.CLAUDE_TEST_CHROME,
    ...CHROME_CANDIDATES,
  ]) {
    if (!candidate) continue;
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next well-known executable.
    }
  }
  throw new Error("Chrome not found; set CHROME_PATH to run the agent's browser acceptances");
}

/**
 * The agent messages in `chunks`, the binding's `M2|docId|msgId|index|total|slice` frames
 * (@mirror/protocol encodeChunks). A message is complete once each of its slices has arrived: the
 * slices are counted, since `every` on a sparse array skips the ones still missing. An index out of
 * range or seen twice, a total that changes, a message whose docId is not its frame's, and a message
 * left incomplete all fail.
 */
export function decodeChunks(chunks) {
  const partials = new Map();
  const messages = [];
  for (const chunk of chunks) {
    const match = /^M2\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|/.exec(chunk);
    assert(match, `invalid binding frame: ${chunk.slice(0, 40)}`);
    const [, docId, msgId, indexText, totalText] = match;
    const index = Number(indexText);
    const total = Number(totalText);
    const key = `${docId}:${msgId}`;
    assert(total > 0 && index < total, `chunk ${index} of ${total} is out of range (${key})`);
    let partial = partials.get(key);
    if (partial === undefined) {
      partial = { slices: new Array(total), received: 0 };
      partials.set(key, partial);
    }
    assert.equal(partial.slices.length, total, `chunk total changed within one message (${key})`);
    assert(!(index in partial.slices), `chunk ${index} arrived twice (${key})`);
    partial.slices[index] = chunk.slice(match[0].length);
    partial.received += 1;
    if (partial.received < total) continue;
    partials.delete(key);
    const message = JSON.parse(partial.slices.join(""));
    if (message.docId !== undefined)
      assert.equal(message.docId, Number(docId), "frame docId differs from message docId");
    messages.push(message);
  }
  assert.equal(partials.size, 0, "acceptance read ended with incomplete chunks");
  return messages;
}
