/**
 * After a scroll up by the person, the wheel that announced it may still take the page a step
 * further, and the agent puts it back. A list that measures the rows above anew, and keeps what is
 * read in place by moving as far as they have shrunk, is left to do so, also while an answer grows
 * below.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromePath } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "../../..");
const gatewayRequire = createRequire(resolve(workspace, "packages/gateway/package.json"));
const { default: puppeteer } = gatewayRequire("puppeteer-core");
const { AGENT_BUNDLE } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const PAGE = `<!doctype html><style>
    #list { height: 500px; overflow: auto; overflow-anchor: none }
    #list div { height: 100px }
  </style><div id="list">${Array.from({ length: 100 }, (_, at) => `<div>row ${at}</div>`).join("")}</div>`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  /** The list opened at its end, scrolled up to 8,000 in steps as the gateway does it. */
  const open = async () => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
      window.__mirror_chunks = [];
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    });
    await page.evaluateOnNewDocument(AGENT_BUNDLE);
    await page.goto(`data:text/html,${encodeURIComponent(PAGE)}`, { waitUntil: "load" });
    await page.evaluate(async () => {
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const list = document.querySelector("#list");
      list.scrollTop = list.scrollHeight;
      await wait(100);
      for (let nodeId = 1; ; nodeId++)
        if (window.__mirror_node(nodeId) === list) window.id = nodeId;
        else if (nodeId > 100) break;
      for (const y of [9_000, 8_500, 8_000]) {
        for (const cmd of ["wheelpoint", "scroll"])
          window.__mirror_cmd({ cmd, reqId: 1, nodeId: window.id, x: 0, y });
        await wait(30);
      }
      /** Where the row that is read is, in the page's window. */
      window.reading = document.elementFromPoint(100, 250);
      window.place = () => Math.round(window.reading.getBoundingClientRect().top);
      window.before = window.place();
    });
    return page;
  };
  const moved = async (page) => {
    await new Promise((done) => setTimeout(done, 400));
    return page.evaluate(() => window.place() - window.before);
  };

  const wheeled = await open();
  await wheeled.mouse.move(100, 250);
  await wheeled.mouse.wheel({ deltaY: -60 });
  assert.equal(await moved(wheeled), 0, "the wheel's own step stays");

  for (const grows of [0, 35]) {
    const measured = await open();
    await measured.evaluate((grows) => {
      const list = document.querySelector("#list");
      list.children[3].style.height = "40px";
      list.lastElementChild.style.height = `${100 + grows}px`;
      list.scrollTop -= 60;
    }, grows);
    assert.equal(await moved(measured), 0, `what is read moves, with ${grows} px more below`);
  }
  console.log(
    "Scroll up acceptance: the wheel's step is undone, and the page's own correction kept.",
  );
} finally {
  await browser.close();
}
