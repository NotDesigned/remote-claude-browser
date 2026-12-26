/**
 * Cut and copy by key, in a page the person sees as a picture: the browser's own clipboard stays
 * out of it, and the page and the person's clipboard are left as the browser would leave them.
 */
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
      <textarea id="field">one two three</textarea>
      <input id="email" type="email" value="a@b.example">
      <textarea id="coupon" style="text-transform: uppercase">one Two three</textarea>
      <input id="secret" type="password" value="one two three">
      <div id="plain" contenteditable>one two three</div>
      <div id="editor" contenteditable>one two three</div>
      <script>
        // As ProseMirror does.
        document.querySelector("#editor").addEventListener("cut", (event) => {
          event.clipboardData.setData("text/plain", getSelection().toString());
          event.preventDefault();
          getSelection().getRangeAt(0).deleteContents();
        });
      </script>`)}`,
  );
  const session = await page.createCDPSession();
  /** What is in the element after the key, and what went to the person's clipboard. */
  const press = async (key, id, start, end) => {
    await page.evaluate(
      (id, start, end) => {
        window.__mirror_chunks = [];
        const element = document.getElementById(id);
        element.focus();
        if (id === "email") element.select();
        else if ("selectionStart" in element) element.setSelectionRange(start, end);
        else getSelection().setBaseAndExtent(element.firstChild, start, element.firstChild, end);
      },
      id,
      start,
      end,
    );
    // As the gateway sends a key (input/relay.ts).
    const code = { key, code: `Key${key.toUpperCase()}`, modifiers: 2 };
    code.windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
    await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...code });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...code });
    const [content, chunks] = await page.evaluate((id) => {
      const element = document.getElementById(id);
      return [element.value ?? element.textContent, window.__mirror_chunks];
    }, id);
    const clips = decodeChunks(chunks).flatMap(({ kind, text }) => (kind === "clip" ? [text] : []));
    // The browser keeps two spaces in a row by making one of them another kind.
    return [content.replaceAll("\u00a0", " "), ...clips];
  };

  for (const id of ["field", "plain", "editor"]) {
    assert.deepEqual(await press("c", id, 4, 7), ["one two three", "two"], `copy in ${id}`);
    assert.deepEqual(await press("x", id, 4, 7), ["one  three", "two"], `cut in ${id}`);
    for (const key of ["x", "c"])
      assert.deepEqual(await press(key, id, 3, 3), ["one  three"], `${key} on nothing in ${id}`);
  }
  assert.deepEqual(await press("c", "coupon", 4, 7), ["one Two three", "Two"], "copy of capitals");
  assert.deepEqual(await press("x", "coupon", 4, 7), ["one  three", "Two"], "cut of capitals");
  for (const key of ["x", "c"])
    assert.deepEqual(await press(key, "secret", 4, 7), ["one two three"], `${key} in a password`);
  assert.deepEqual(
    await press("x", "email"),
    ["", "a@b.example"],
    "cut in a field without a range",
  );
  console.log("Clipboard acceptance: cut and copy take what is selected, once, and nothing else.");
} finally {
  await browser.close();
}
