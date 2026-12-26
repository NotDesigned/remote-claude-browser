/**
 * Where the page has a press go (press-point.ts): on what was pressed, and on no other control that
 * lies there in the page but did not in the viewer's copy.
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
const { createAgentBundle } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const HTML = `<!doctype html><style>
  body { margin: 0 } body > * { position: absolute; left: 0; width: 200px }
  #tall { top: 0; height: 4000px; width: 400px } #over { top: 300px; height: 100px; background: #eee }
  #covered { top: 310px; height: 40px } #card { top: 100px; height: 80px; cursor: pointer }
  #inner { margin-top: 30px; width: 100%; height: 22px } #agree { top: 200px; height: 20px } #veil { top: 220px; height: 40px }
  #under { top: 220px; height: 40px } #row { top: 420px; height: 40px }
  #plain { top: 465px; height: 35px } #pointed { height: 100%; cursor: pointer }
  #thin { top: 502px; height: 10px; overflow: hidden } #clock { top: 513px; height: 30px }
</style><div id="tall"></div><button id="covered">Covered</button><div id="card"><button id="inner">Inner</button></div>
<label id="agree"><input type="checkbox" id="box"><span id="says">Agree</span></label>
<button id="under">Under</button><div id="veil"></div><div id="row"><button id="edit" style="width:100%;height:100%">Edit</button></div>
<div id="plain"><div id="pointed">Row</div></div><div id="thin">thin</div>
<div id="clock"><button style="width:100%;height:100%">Cancel (4s)</button></div><div id="over"><textarea id="field" style="width:100%;height:100%"></textarea></div>`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 400, height: 600 });
  await page.evaluateOnNewDocument(() => {
    window.__mirror_chunks = [];
    window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
  });
  await page.evaluateOnNewDocument(createAgentBundle({}));
  await page.goto(`data:text/html,${encodeURIComponent(HTML)}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.__mirror_node?.(1) != null);
  let reqId = 1000;
  /** The place, in the page's pixels, for a press at `y` of what `selector` finds. */
  const place = async (selector, y, more = {}) => {
    reqId += 1;
    await page.evaluate(
      (query, at, id, rest) => {
        const element = document.querySelector(query);
        const rect = element.getBoundingClientRect();
        let nodeId = 1;
        while (window.__mirror_node(nodeId) !== element) nodeId += 1;
        const press = { rx: 0.25, ry: (at - rect.top) / rect.height, ...rest };
        window.__mirror_cmd({ cmd: "rect", reqId: id, nodeId, press });
      },
      selector,
      y,
      reqId,
      more,
    );
    const chunks = decodeChunks(await page.evaluate(() => window.__mirror_chunks));
    const answer = chunks.find((message) => message.kind === "cmdres" && message.reqId === reqId);
    assert(answer?.ok, `${selector}: ${JSON.stringify(answer)}`);
    const { press, y: top, h } = answer.data;
    return press === null ? null : Math.round(top + press.ry * h);
  };

  assert.equal(await place("#tall", 500), 500, "nothing else is there");
  const beside = await place("#tall", 330);
  assert(beside > 276 && beside < 284, `between two controls, clear of both, not at ${beside}`);
  const clear = await place("#tall", 462, { clear: true });
  assert(clear >= 559 && clear < 566, `a finger's reach away from every control, not at ${clear}`);
  assert.equal(await place("#tall", 462), 462, "a mouse presses where it points");
  assert.equal(await place("#covered", 320), null, "a button with a field over it is not pressed");
  assert.equal(await place("#inner", 140), 140, "a button in a card that can be pressed itself");
  assert.equal(await place("#card", 140), 140, "one in the card, which the viewer does not tell");
  assert.equal(await place("#says", 210), 210, "a box and its label are one");
  assert.equal(await place("#under", 240), 240, "what cannot be pressed itself hides nothing");
  assert.equal(await place("#row", 440, { name: "Edit" }), 440, "the control made anew in it");
  assert.equal(await place("#row", 440, { name: "Delete" }), null, "another control in its place");
  assert.equal(await place("#row", 440, { name: "" }), null, "a control where there was none");
  assert.equal(await place("#clock", 520, { name: "Cancel (0s)" }), 520, "its clock has gone on");
  assert.equal(await place("#plain", 480, { name: "" }), 480, "one that only its cursor tells of");
  assert.equal(await place("#thin", 507, { clear: true }), 507, "a thin row between two buttons");
  console.log(JSON.stringify({ ok: true }));
} finally {
  await browser.close();
}
