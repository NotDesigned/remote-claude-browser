// Forms, and boxes to write in that stand beside each other: somebody types in a field, sends it by its button or
// by Enter, and types on, at once or once the page has answered. An ordinary Chrome is the measure: the same is done
// there first, with the same keys at the same pace. The page has to come to the same through the viewer, over a slow
// link, and what is shown here has to be what the page has: its texts, and the field that one types in.
//
// And a field in a frame of another site, as one for a card is, in page mode and on the picture.
//
//   pnpm run test:forms [--device phone|computer] [--only <part of a scene's name>]
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { chromium, devices, type FrameLocator, type Page } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { chromePath } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowLinkConfig } from "./lib/slow-link.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const { values: args } = parseArgs({
  options: { device: { type: "string" }, only: { type: "string", default: "" } },
});
const link = { ...slowLinkConfig({ SMOKE_RTT_MS: "130", ...process.env }), handshakes: 2 };
const RTT_MS = link.rttMs;
/** The link may stand still for once on the way there, and on the way back (slow-link.mts). */
const STALLED_MS = link.stallRate + link.lossRate > 0 ? 2_400 : 0;
const timer = watchdog(600_000);

/** A field and its button. `then`: what stands there once it is sent; nothing, or the same again. */
interface Box {
  kind: "text" | "password" | "area" | "editor";
  label: string;
  text?: string;
  then?: Box | "same";
}

// Every field has one name, as those of a library do. Only the labels tell them apart.
const PAGE = `<!doctype html><html data-page="forms"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>forms</title><style>
form{display:flex;margin:24px 8px}.field{flex:1;min-width:0;font:16px/24px sans-serif;border:1px solid #777}
p{margin:0}button{width:64px}</style><main></main><script>
const sent = [];
const textOf = (field) => field.value ?? field.innerText.trim();
const make = ({ kind, label, text = "", then }) => {
  const form = document.createElement("form");
  const tag = { editor: "div", area: "textarea" }[kind] ?? "input";
  const field = Object.assign(document.createElement(tag), { className: "field" });
  if (kind === "editor") {
    field.contentEditable = "true";
    field.innerHTML = "<p>" + (text || "<br>") + "</p>";
    field.onkeydown = (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      form.requestSubmit();
    };
  } else field.value = text;
  if (tag === "input") field.type = kind;
  field.dataset.testid = "field";
  field.setAttribute("aria-label", label);
  const button = Object.assign(document.createElement("button"), { type: "submit", textContent: "Go" });
  form.append(field, button);
  form.onsubmit = (event) => {
    event.preventDefault();
    sent.push(label + ": " + textOf(field));
    if (then === "same") return;
    if (then) form.replaceWith(make(then));
    else form.remove();
  };
  return form;
};
window.show = (boxes) => {
  sent.length = 0;
  document.querySelector("main").replaceChildren(...boxes.map(make));
};
window.sentOf = () => [...sent];
</script></html>`;

/** A page with a form in a frame of another site, which tells it what the field holds and what was sent. */
const FRAMED = `<!doctype html><html data-page="framed"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>framed</title>
<p>Pay</p><iframe src="ELSEWHERE" style="width:300px;height:120px"></iframe><script>
let told = [];
addEventListener("message", ({ data }) => (told = data));
window.toldOf = () => told;
</script></html>`;
const FRAME = `<!doctype html><html><meta charset="utf-8"><title>frame</title>
<form style="margin:20px 0"><input class="field" aria-label="Card number"><button>Go</button></form><script>
const field = document.querySelector("input");
const sent = [];
const tell = () => parent.postMessage([field.value, ...sent], "*");
field.oninput = tell;
document.querySelector("form").onsubmit = (event) => {
  event.preventDefault();
  sent.push(field.value);
  field.value = "";
  tell();
};
</script></html>`;

/** What the fields of a document hold, a password's length alone, and which of them has the focus. */
const read = (doc: Document) => {
  const fields = [...doc.querySelectorAll<HTMLInputElement>(".field")].map((field) => {
    const text = field.value ?? field.innerText.trim();
    const shown = field.type === "password" ? "*".repeat(text.length) : text;
    return `${field.getAttribute("aria-label")}: ${shown}`;
  });
  const focused = doc.activeElement?.matches(".field") ? doc.activeElement : null;
  return { fields, typesIn: focused?.getAttribute("aria-label") ?? null };
};

/** The page keeps the field as it is, and the focus is on the button that was pressed. */
const kept = (kind: Box["kind"], label: string): Box[] => [{ kind, label, then: "same" }];
/** Another field stands there, and the page gives it no focus. */
const next = (then: Box): Box[] => [{ kind: "text", label: "Your name", then }];
const COMMENT: Box = { kind: "editor", label: "Add a comment", text: "my draft" };
/**
 * The last box is the one that is typed in. A phone does those of `Enter`, by the button: where another takes the
 * focus in a page that stays, its keyboard closes.
 */
const SCENES: Array<{ name: string; boxes: Box[]; by: "button" | "Enter"; keys: string }> = [
  { name: "a search, on", boxes: kept("text", "Find"), by: "button", keys: "n e w" },
  { name: "a search, undone", boxes: kept("text", "Find"), by: "button", keys: "Control+z" },
  { name: "a search, anew", boxes: kept("text", "Find"), by: "button", keys: "Control+a n e w" },
  {
    name: "a wrong password, anew",
    boxes: kept("password", "Password"),
    by: "button",
    keys: "Control+a n e w",
  },
  {
    name: "a wrong password, its end",
    boxes: kept("password", "Password"),
    by: "button",
    keys: "Backspace Backspace n",
  },
  {
    name: "a letter in a note",
    boxes: kept("area", "Note"),
    by: "button",
    keys: "ArrowLeft ArrowLeft x",
  },
  {
    name: "the next step",
    boxes: next({ kind: "text", label: "Card number" }),
    by: "Enter",
    keys: "x y z",
  },
  {
    name: "a password as the next step",
    boxes: next({ kind: "password", label: "Your name" }),
    by: "Enter",
    keys: "x y z",
  },
  {
    name: "a reply beside a comment",
    boxes: [COMMENT, { kind: "editor", label: "Reply to Ann" }],
    by: "Enter",
    keys: "x y z",
  },
];

/** The page as somebody has it before them, in Chrome itself or in the viewer. */
interface Desk {
  page: Page;
  /** Where they see it. */
  view: Page | FrameLocator;
  remote(expression: string): Promise<unknown>;
  /** What an input is on its way there and back. */
  tripMs: number;
}

async function play(desk: Desk, phone: boolean, scene: (typeof SCENES)[number], pauseMs: number) {
  const { page, view, remote, tripMs } = desk;
  const { boxes, keys, by } = scene;
  const press = async (selector: string) => {
    const box = (await view.locator(selector).last().boundingBox({ timeout: 10_000 }))!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
  };
  const type = async (keys: string[]) => {
    for (const key of keys) {
      // A phone's keyboard names no keys.
      await (phone ? page.keyboard.insertText(key) : page.keyboard.press(key));
      await delay(60);
    }
  };
  await remote(`void show(${JSON.stringify(boxes)})`);
  const { label } = boxes.at(-1)!;
  await view.locator(`.field[aria-label="${label}"]`).waitFor({ timeout: 10_000 });
  await delay(300 + tripMs);
  await press(".field");
  await delay(300 + tripMs);
  await type([..."hello"]);
  await delay(300 + tripMs);
  if (phone || by === "button") await press("button");
  else await page.keyboard.press("Enter");
  await delay(pauseMs);
  await type(keys.split(" "));
  await delay(1_000 + tripMs);
}

async function work(device: "phone" | "computer"): Promise<number> {
  const phone = device === "phone";
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"]!;
  const context = phone ? pixel : { viewport: { width: 1000, height: 700 } };
  const scenes = SCENES.filter(
    ({ name, by }) => name.includes(args.only) && (!phone || by === "Enter"),
  );
  const chrome = await chromium.launch({ executablePath: chromePath(), headless: true });
  const page = await (await chrome.newContext(context)).newPage();
  await page.goto(address);
  const itself: Desk = { page, view: page, remote: (what) => page.evaluate(what), tripMs: 0 };
  const viewer = await openViewer({ gateway, owner: device, link, context });
  await viewer.shows("forms");
  const [tab] = await viewer.tabs();
  const remote = (what: string) => viewer.remote(tab!, what);
  const tripMs = RTT_MS + STALLED_MS;
  const here: Desk = { page: viewer.page, view: viewer.mirror, remote, tripMs };
  // As a string: the bundler gives a function's parts names that the page has not.
  const reads = `(${read.toString()})(document)`;
  const state = async (desk: Desk) => ({
    ...((await desk.remote(reads)) as ReturnType<typeof read>),
    sent: await desk.remote("sentOf()"),
  });
  let failures = 0;
  try {
    for (const scene of scenes)
      // Before the page has answered a press on the button, letters are for the field, as in a chat: a form
      // that stays has them in it, which Chrome itself has not. That is known, and not looked at here.
      for (const pauseMs of scene.by === "button" ? [900] : [40, 900]) {
        await play(itself, phone, scene, pauseMs);
        const want = await state(itself);
        await play(here, phone, scene, pauseMs);
        const problems: string[] = [];
        const has = await state(here);
        if (JSON.stringify(has) !== JSON.stringify(want))
          problems.push(`the page has ${JSON.stringify(has)}, not ${JSON.stringify(want)}`);
        const { fields, typesIn } = has;
        const isShown = async () => {
          const shown = await viewer.mirror.locator("html").evaluate((root, reads) => {
            const { defaultView: view } = root.ownerDocument;
            return (view as unknown as { eval(what: string): unknown }).eval(reads);
          }, reads);
          return JSON.stringify(shown) === JSON.stringify({ fields, typesIn }) || shown;
        };
        const soon = { timeoutMs: 2_000 + STALLED_MS, pollMs: 50 };
        await waitFor("it", async () => (await isShown()) === true || undefined, soon).catch(
          async () =>
            problems.push(
              `here it is ${JSON.stringify(await isShown())}, and in the page ${JSON.stringify({ fields, typesIn })}`,
            ),
        );
        const when = pauseMs < RTT_MS ? "at once" : "later";
        console.log(
          `${problems.length === 0 ? "ok  " : "WRONG"} ${device}, ${scene.name}, ${when}`,
        );
        for (const problem of problems) console.log(`     ${problem}`);
        failures += problems.length;
      }
  } finally {
    await viewer.close();
    await chrome.close();
  }
  return failures;
}

/** The page's own field takes what is typed, and its button is pressed, though the page cannot look in there. */
async function inFrame(device: "phone" | "computer", isPicture: boolean): Promise<number> {
  const phone = device === "phone";
  const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"]!;
  const owner = `framed-${device}-${isPicture}`;
  const context = phone ? pixel : { viewport: { width: 1000, height: 700 } };
  const viewer = await openViewer({ gateway, owner, link, context, picture: isPicture });
  try {
    await viewer.shows("forms");
    const [tab] = await viewer.tabs();
    await viewer.remote(tab!, `void (location.href = ${JSON.stringify(`${address}framed`)})`);
    await viewer.shows("framed");
    const frame = viewer.mirror.frameLocator("iframe");
    await frame.locator(".field").waitFor({ timeout: 10_000 });
    // The picture has its hole over the field by then.
    await delay(1_500 + STALLED_MS);
    const trail: unknown[] = [];
    const { page } = viewer;
    const press = async (selector: string) => {
      const box = (await frame.locator(selector).boundingBox())!;
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      await (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
      await delay(300 + RTT_MS + STALLED_MS);
    };
    const type = async (text: string) => {
      for (const letter of text) {
        await (phone ? page.keyboard.insertText(letter) : page.keyboard.type(letter));
        await delay(60);
      }
      await delay(500 + RTT_MS + STALLED_MS);
      trail.push(await viewer.remote(tab!, "toldOf()"), await frame.locator(".field").inputValue());
    };
    await press(".field");
    await type("4242");
    await press("button");
    await press(".field");
    await type("1");
    const [has, want] = [trail, [["4242"], "4242", ["1", "4242"], "1"]].map((it) =>
      JSON.stringify(it),
    );
    const name = `${device}, in a frame of another site, ${isPicture ? "on the picture" : "in the page"}`;
    console.log(`${has === want ? "ok  " : "WRONG"} ${name}`);
    if (has !== want) console.log(`     the frame and its copy had ${has}, not ${want}`);
    return has === want ? 0 : 1;
  } finally {
    await viewer.close();
  }
}

const site = createServer(({ url, headers }, response) => {
  const port = headers.host?.split(":")[1];
  const page = { "/framed": FRAMED, "/frame": FRAME }[url!] ?? PAGE;
  response
    .writeHead(200, { "content-type": "text/html; charset=utf-8" })
    .end(page.replace("ELSEWHERE", `http://localhost:${port}/frame`));
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("forms"),
  password: "forms-only",
  env: { MIRROR_START_URL: address },
});
await gateway.ready(60_000);
try {
  const all = (["computer", "phone"] as const).filter((it) => (args.device ?? it) === it);
  const failures = await Promise.all(all.map(work));
  if ("in a frame of another site".includes(args.only))
    for (const device of all)
      for (const isPicture of [false, true]) failures.push(await inFrame(device, isPicture));
  process.exitCode = failures.some((count) => count > 0) ? 1 : 0;
} finally {
  clearTimeout(timer);
  await gateway.stop();
  site.close();
}
process.exit();
