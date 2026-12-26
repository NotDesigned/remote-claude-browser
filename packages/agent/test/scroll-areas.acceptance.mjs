/**
 * What picture mode is told of a page that scrolls (src/scroll-areas.ts): the box of what scrolls,
 * and of what stays over it. A header or composer that is missed is drawn moving with the text.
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
const { SCROLL_AREAS_FUNCTION } = await import(resolve(workspace, "packages/agent/dist/index.js"));

const rows = (count) => `<p style="margin:0;height:30px">line</p>`.repeat(count);
const page = (body, css = "") =>
  `data:text/html,${encodeURIComponent(
    `<!doctype html><style>*{box-sizing:border-box}html,body{margin:0;height:100%}
     ::-webkit-scrollbar{width:10px}${css}</style>${body}`,
  )}`;

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
  // A scrollbar takes its part of the width, as in the browser that is shown.
  ignoreDefaultArgs: ["--hide-scrollbars"],
});
try {
  const tab = await browser.newPage();
  await tab.setViewport({ width: 800, height: 600 });
  const areasOf = async (url, before) => {
    await tab.goto(url, { waitUntil: "load" });
    if (before) await tab.evaluate(before);
    const started = await tab.evaluate(() => performance.now());
    const { answer: areas } = await tab.evaluate(`(${SCROLL_AREAS_FUNCTION})()`);
    return { areas, ms: (await tab.evaluate(() => performance.now())) - started };
  };

  // A conversation as claude.ai lays it out: header beside the scroller, composer stuck to its end.
  const chat = await areasOf(
    page(
      `<div style="position:relative;height:100%">
         <div style="position:absolute;inset:0;pointer-events:none;z-index:2">
           <header style="height:48px;margin-right:10px;pointer-events:auto;background:#eee"></header>
         </div>
         <div id="s" style="position:absolute;inset:0;overflow-y:auto">
           <pre style="overflow-x:auto;width:300px;margin:0">${"wide ".repeat(100)}</pre>
           ${rows(100)}
           <div style="position:sticky;bottom:0;height:110px;background:#ccc">
             <button style="position:absolute;left:380px;top:-40px;width:36px;height:36px">v</button>
             <button style="position:absolute;left:70px;top:-40px;width:40px;opacity:0">copy</button>
           </div>
         </div>
       </div>`,
    ),
    () => (document.getElementById("s").scrollTop = 900),
  );
  assert.equal(chat.areas.length, 1, JSON.stringify(chat.areas));
  const [thread] = chat.areas;
  assert.deepEqual(
    { x: thread.x, y: thread.y, w: thread.w, h: thread.h, top: thread.top },
    { x: 0, y: 0, w: 790, h: 600, top: 900 },
  );
  assert(thread.max > 2_000, `max ${thread.max}`);
  assert.deepEqual(thread.still, [
    { x: 0, y: 0, w: 790, h: 48 },
    { x: 0, y: 490, w: 790, h: 110, inside: true },
    // Over the composer, and a part of it that sticks out. One that cannot be seen is left out.
    { x: 380, y: 450, w: 36, h: 36, inside: true },
  ]);

  // Small things between the points that are asked about: one over the page, one that a composer in
  // the scroller holds out, one in the text that goes with it, and one that lets presses through.
  const round = (style) =>
    `<button style="position:absolute;width:36px;height:36px;padding:0;${style}">v</button>`;
  const small = await areasOf(
    page(
      `<div style="position:relative;height:100%">
         <div style="height:100%;overflow-y:auto">
           <div style="position:relative">${round("left:300px;top:1200px")}</div>
           ${rows(100)}
           <div style="position:sticky;bottom:0;height:110px;background:#ccc">
             <div>${round("left:180px;top:-46px")}</div>
           </div>
         </div>
         ${round("right:220px;top:280px")}
         ${round("right:120px;top:280px;pointer-events:none")}
       </div>`,
    ),
    () => (document.querySelector("[style*=overflow-y]").scrollTop = 900),
  );
  assert.deepEqual(
    small.areas[0].still.map(({ x, y, w, h, inside }) => [x, y, w, h, inside]),
    [
      [0, 490, 790, 110, true],
      [180, 444, 36, 36, true],
      [544, 280, 36, 36, undefined],
    ],
  );

  // The page itself scrolls, with a fixed bar and a sidebar that scrolls by itself.
  const site = await areasOf(
    page(
      `<nav style="position:fixed;top:0;left:0;right:0;height:60px;background:#ddd"></nav>
       <aside style="position:fixed;left:0;top:60px;bottom:0;width:200px;overflow-y:auto">${rows(60)}</aside>
       <main style="margin-left:200px">${rows(100)}
         <h2 style="position:sticky;top:60px;margin:0;height:40px">not there yet</h2>${rows(100)}</main>`,
    ),
  );
  assert.equal(site.areas.length, 2, JSON.stringify(site.areas));
  assert.deepEqual(
    site.areas.map(({ x, y, w, h }) => [x, y, w, h]),
    [
      [0, 60, 190, 540],
      [0, 0, 790, 600],
    ],
  );
  assert.deepEqual(site.areas[0].still, []);
  // A wheel over what is fixed scrolls the page. The heading in its flow goes with it until it sticks.
  assert.deepEqual(
    site.areas[1].still.map(({ x, y, w, h, inside }) => [x, y, w, h, inside]),
    [
      [0, 0, 790, 60, true],
      [0, 60, 200, 540, true],
    ],
  );
  const stuck = await tab.evaluate((source) => {
    document.scrollingElement.scrollTop = 3_500;
    return new Function(`return (${source})()`)().answer[1].still.length;
  }, SCROLL_AREAS_FUNCTION);
  assert.equal(stuck, 3, "a heading that sticks stays");

  // Another document inside: what a wheel does there is its own business.
  const framed = await areasOf(
    page(
      `<iframe srcdoc="x" style="border:5px solid;display:block;width:300px;height:200px"></iframe>${rows(100)}`,
    ),
  );
  const { blind, ...frame } = framed.areas[0];
  assert.deepEqual(frame, { x: 0, y: 0, w: 300, h: 200, top: 0, max: 0, still: [] });
  assert.deepEqual([blind.x, blind.y], [5, 5]);
  assert(blind.hit[0] < 300 && blind.hit[1] < 200, JSON.stringify(blind));
  assert.equal(framed.areas.length, 2);

  // A header on its way back in, with nothing of it in sight yet: where it will be is taken already.
  for (const [property, hidden] of [
    ["transform", "translateY(-100%)"],
    ["translate", "0 -100%"],
  ]) {
    await tab.goto(
      page(
        `<nav style="position:fixed;top:0;left:0;right:0;height:60px;background:#ddd;${property}:${hidden};transition:${property} 100s"></nav>${rows(100)}`,
      ),
    );
    const nav = async () => (await tab.evaluate(`(${SCROLL_AREAS_FUNCTION})()`)).answer[0].still;
    assert.deepEqual(await nav(), []);
    await tab.evaluate((property) => {
      document.querySelector("nav").style[property] = "none";
    }, property);
    assert.deepEqual(await nav(), [{ x: 0, y: 0, w: 790, h: 60, inside: true }], property);
  }

  // Hundreds of strips over the text: the viewer would go round each of them in every frame.
  const strips = Array.from(
    { length: 280 },
    (_, at) => `<b style="position:fixed;left:0;right:0;height:1px;top:${at}px"></b>`,
  );
  const hostile = await areasOf(page(strips.join("") + rows(100)));
  assert.deepEqual(
    hostile.areas.map(({ still, blind }) => [still.length, blind !== undefined]),
    [[0, true]],
  );

  // Nothing that scrolls.
  assert.deepEqual((await areasOf(page(rows(5)))).areas, []);

  // A long conversation costs no more than what is in view.
  const long = await areasOf(
    page(
      `<div style="height:100%;overflow-y:auto">${rows(20_000)}<div style="position:sticky;bottom:0;height:90px">c</div></div>`,
    ),
  );
  assert.equal(long.areas[0].still.length, 1);
  // On a page that takes long to say what lies on top beside its text, one look asks little of it. What
  // the person reads in is known at once with its header and composer, the rest within a few looks, and
  // nothing that was known is forgotten.
  await tab.goto(
    page(
      `<div style="position:relative;height:100%;display:flex">
         <aside style="width:190px;overflow-y:auto"><div>${rows(60)}</div></aside>
         <div style="flex:1;position:relative"><div id="s" style="position:absolute;inset:0;overflow-y:auto">
           <div style="position:sticky;top:0;height:50px;background:#eee">header</div>
           <div style="width:300px;margin:0 auto">${rows(100)}</div>
           <div style="position:sticky;bottom:0;height:90px;background:#ccc">composer</div>
         </div>
         <div style="float:left;margin-top:52px;width:90px;height:24px;position:relative">tool</div></div>
       </div>`,
    ),
  );
  const looks = await tab.evaluate((source) => {
    const ask = Document.prototype.elementFromPoint;
    let asked = 0;
    Document.prototype.elementFromPoint = function (x, y) {
      const hit = ask.call(this, x, y);
      if (hit?.matches("p, p *, [style*=sticky]")) return hit;
      asked++;
      for (const end = performance.now() + 8; performance.now() < end;);
      return hit;
    };
    return Array.from({ length: 16 }, () => {
      asked = 0;
      const { answer: areas } = new Function(`return (${source})()`)();
      const thread = areas.find(({ x }) => x === 190);
      return { asked, known: areas.every(({ blind }) => !blind), still: thread?.still.length };
    });
  }, SCROLL_AREAS_FUNCTION);
  assert(
    looks.every(({ asked, known, still }) => asked <= 7 && known && still >= 2),
    JSON.stringify(looks),
  );
  const complete = looks.findIndex(({ still }) => still === 3);
  assert(
    complete >= 0 && looks.slice(complete).every(({ still }) => still === 3),
    JSON.stringify(looks),
  );

  // While the page scrolls it is only asked what has come over the text since, wherever that scrolls, and
  // what is no longer there.
  const quick = await tab.evaluate((source) => {
    const ask = new Function(`return (${source})`)();
    const main = document.getElementById("s").parentElement;
    const aside = document.querySelector("aside");
    const over = () => ask(true).answer.map(({ x, still }) => [x, still.length]);
    const put = (style) => {
      const box = document.createElement("div");
      box.style.cssText = `position:absolute;background:#f0f;${style}`;
      main.append(box);
      return box;
    };
    const said = { before: over() };
    const button = put("right:250px;bottom:130px;width:36px;height:36px");
    const header = put("left:0;right:0;top:50px;height:20px");
    document.getElementById("s").scrollTop = 300;
    said.come = over();
    button.remove();
    header.remove();
    said.gone = over();
    aside.scrollTop = 40;
    put("left:-190px;width:190px;top:0;height:30px");
    said.beside = over();
    return said;
  }, SCROLL_AREAS_FUNCTION);
  assert.deepEqual(quick, {
    before: [
      [0, 0],
      [190, 3],
    ],
    come: [
      [0, 0],
      [190, 5],
    ],
    gone: [
      [0, 0],
      [190, 3],
    ],
    beside: [
      [0, 1],
      [190, 3],
    ],
  });
  console.log(JSON.stringify({ ok: true, longMs: Math.round(long.ms) }));
} finally {
  await browser.close();
}
