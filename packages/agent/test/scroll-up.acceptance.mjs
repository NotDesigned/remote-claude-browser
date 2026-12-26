/**
 * After a scroll up by the person, the wheel that announced it may still take the page a step
 * further, and the agent puts it back, whatever else moves as the page scrolls. A list that measures
 * the rows above anew, and keeps what is read in place by moving as far as they have shrunk, is left
 * to do so, also while an answer grows below.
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
/** What each adds to that page. */
const drifts = (px) => `<style>
    @keyframes drift { from { translate: 0 ${px}px } to { translate: 0 ${-px}px } }
    #list div { animation: drift linear both; animation-timeline: view() }
  </style>`;
/** Rows have their height once they come near: the list moves as far, and nothing in sight does. */
const measures = (px) => `<script>
    list.onscroll = () => {
      for (const row of [...list.children].reverse()) {
        const { bottom } = row.getBoundingClientRect();
        if (row.style.height || bottom > list.getBoundingClientRect().top) continue;
        if (bottom < -300) return;
        row.style.height = "${px}px";
        list.scrollTop += ${px - 100};
      }
    };
  </script>`;
const GROWS = `<script>
    setInterval(() => (list.lastChild.style.height = list.lastChild.offsetHeight + 7 + "px"), 20);
  </script>`;
const PAGES = {
  "rows as they are": "",
  "rows that drift along": drifts(60),
  "rows that drift against it": drifts(-60),
  "rows that drift, and more below": drifts(60) + GROWS,
  "a row that stays in the middle": `<style>
      #list :nth-child(40) { position: sticky; top: 200px }
    </style>`,
  "rows that turn out smaller": measures(60),
  "rows that turn out smaller, and more below": measures(60) + GROWS,
  "rows that turn out larger": measures(130),
};

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  /** The list opened at its end, scrolled up to 8,000 in steps as the gateway does it. */
  const open = async (added = "") => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
      window.__mirror_chunks = [];
      window.__mirror_emit = (payload) => window.__mirror_chunks.push(payload);
    });
    await page.evaluateOnNewDocument(AGENT_BUNDLE);
    await page.goto(`data:text/html,${encodeURIComponent(PAGE + added)}`, { waitUntil: "load" });
    await page.evaluate(async () => {
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const list = document.querySelector("#list");
      list.scrollTop = list.scrollHeight;
      await wait(100);
      for (let nodeId = 1; ; nodeId++)
        if (window.__mirror_node(nodeId) === list) window.id = nodeId;
        else if (nodeId > 100) break;
      /** Scrolls it, and keeps in mind which row is read there. */
      window.scrollTo = (y) => {
        for (const cmd of ["wheelpoint", "scroll"])
          window.__mirror_cmd({ cmd, reqId: 1, nodeId: window.id, x: 0, y });
        window.reading = [...list.children].findLast((row) => window.place(row) < 400);
        window.before = window.place(window.reading);
      };
      /** Where a row is by the layout, whatever it drifts. */
      window.place = (row) => row.offsetTop - list.offsetTop - list.scrollTop;
      for (const y of [9_000, 8_500, 8_000]) {
        window.scrollTo(y);
        await wait(30);
      }
    });
    return page;
  };
  const moved = async (page) => {
    await new Promise((done) => setTimeout(done, 300));
    return page.evaluate(() => window.place(window.reading) - window.before);
  };

  for (const [name, added] of Object.entries(PAGES)) {
    const page = await open(added);
    await page.mouse.move(100, 250);
    const strays = [];
    for (let step = 0; step < 4; step += 1) {
      await page.mouse.wheel({ deltaY: -100 });
      await page.evaluate(() => window.scrollTo(document.querySelector("#list").scrollTop - 100));
      strays.push(await moved(page));
    }
    assert.deepEqual(strays, [0, 0, 0, 0], `the wheel's own step stays with ${name}`);
    await page.close();
  }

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
