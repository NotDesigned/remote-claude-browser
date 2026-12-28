/**
 * What picture mode is told of a page's text fields (src/text-fields.ts): those one types in, where
 * they are in sight, and lie on top. The viewer cuts a hole in the picture for each, and one that is
 * covered or somewhere else would show its own copy there.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath } from "./harness.mjs";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const { default: puppeteer } = createRequire(resolve(workspace, "packages/gateway/package.json"))(
  "puppeteer-core",
);
const { TEXT_FIELDS_FUNCTION } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const tab = await browser.newPage();
  await tab.setViewport({ width: 800, height: 600 });
  const fieldsOf = async (body) => {
    const html = `<!doctype html><style>*{box-sizing:border-box;margin:0}body{height:600px;position:relative}
      .at{position:absolute;width:200px;height:30px}</style>${body}`;
    await tab.goto(`data:text/html,${encodeURIComponent(html)}`);
    const { answer, ms } = await tab.evaluate(`(${TEXT_FIELDS_FUNCTION})()`);
    assert(ms >= 0);
    return answer.map(({ x, y, w, h }) => [x, y, w, h]);
  };

  assert.deepEqual(
    await fieldsOf(`
      <input class="at" style="top:10px" />
      <input class="at" style="top:50px" type="password" />
      <textarea class="at" style="top:90px"></textarea>
      <div class="at" style="top:130px" contenteditable="true"><p>a <b contenteditable="true">b</b></p></div>
      <input class="at" style="top:170px" type="number" /><input class="at" style="top:210px" readonly />
      <textarea class="at" style="top:250px" disabled></textarea>
      <div class="at" style="top:290px" contenteditable="false">c</div>
      <input class="at" style="top:330px;visibility:hidden" />
      <input class="at" style="top:370px;width:4px" />`),
    [
      [0, 10, 200, 30],
      [0, 50, 200, 30],
      [0, 90, 200, 30],
      [0, 130, 200, 30],
    ],
  );

  // A long text in a box that scrolls: what of it is in sight. Beyond the window, nothing is.
  assert.deepEqual(
    await fieldsOf(`
      <div class="at" style="top:100px;height:120px;overflow-y:auto">
        <div contenteditable="true" style="height:900px">text</div></div>
      <input class="at" style="top:580px" /><input class="at" style="top:700px" />`),
    [
      [0, 100, 200, 120],
      [0, 580, 200, 20],
    ],
  );

  // A menu over all of one, a dialog over a corner of another, and a label that lets presses through.
  assert.deepEqual(
    await fieldsOf(`
      <input class="at" style="top:10px" /><div class="at" style="top:5px;height:40px"></div>
      <input class="at" style="top:100px" /><div class="at" style="top:120px;left:150px"></div>
      <input class="at" style="top:200px" />
      <label class="at" style="top:200px;pointer-events:none">Name</label>`),
    [[0, 200, 200, 30]],
  );

  // Round corners are not something else. A letter to a box, as in a code or a date: the page goes on
  // to the next one by itself, before it is known here.
  assert.deepEqual(
    await fieldsOf(`
      <input class="at" style="top:10px;height:50px;border-radius:14px" />
      <input class="at" style="top:70px;border-radius:15px" />
      <input class="at" style="top:110px" maxlength="1" />
      <input class="at" style="top:150px;width:40px;height:44px" />
      <div class="at" style="top:200px;width:40px;height:44px" contenteditable="true"></div>`),
    [
      [0, 10, 200, 50],
      [0, 70, 200, 30],
      [0, 200, 40, 44],
    ],
  );
  console.log("text fields: PASS");
} finally {
  await browser.close();
}
