// Typing that races the page's answers, over a slow link: a real gateway, the recorder in its real
// Chromium, and the real viewer in a second one. Each round types into fields it has just made, and
// both the page and the mirror must end up with what the person typed, where they typed it.
//   pnpm test:input-races                              (300 ms round trip, 4 rounds of each)
//   SMOKE_RTT_MS=0 INPUT_RACES_ROUNDS=24 INPUT_RACES_ONLY=click,password pnpm test:input-races
//
// "click": back into the middle of a field typed in before, and typing before the page has answered
// the press. "password": a rebuilt password field, clicked while what was typed into it before the
// rebuild is still on its way, on a page that writes its value into the attribute as React does; no
// mask may be typed. "undo": a password the page filled in, edited in the middle and undone, which
// only the page can do. "next": Tab, and typing before the page's focus is known to have moved on.
// "rebuild": the page is rebuilt in the middle of typing into the next field.
// "tabs": to another tab and straight back, then a click and typing.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { chromePath } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { describeLink, slowLinkConfig, slowProxy } from "./lib/slow-link.mts";
import { delay, watchdog } from "./lib/wait.mts";
if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");

const SCENARIOS = ["click", "password", "undo", "next", "rebuild", "tabs"] as const;
type Scenario = (typeof SCENARIOS)[number];
const only = (process.env.INPUT_RACES_ONLY ?? "").split(",").filter(Boolean);
for (const name of only)
  assert(SCENARIOS.includes(name as Scenario), `INPUT_RACES_ONLY: no scenario is called ${name}`);
const rounds = Number(process.env.INPUT_RACES_ROUNDS ?? 4);
const link = slowLinkConfig({ SMOKE_RTT_MS: "300", ...process.env });
const OWNER = "input-races";
const headers = { "x-mirror-e2e-owner": OWNER };
const timer = watchdog(900_000);

const fixture = createServer((request, response) => {
  const name = new URL(request.url ?? "/", "http://fixture.test").pathname.slice(1);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html data-page="${name}"><meta charset="utf-8"><title>${name}</title><style>
body{margin:20px}.f{display:block;box-sizing:border-box;width:500px;height:34px;margin:12px 0;padding:4px;font:16px monospace;border:1px solid #555}.f p{margin:0}
</style><main></main><script>
// New fields for each round: an input, a textarea, a password and an editor.
const make = { text: () => document.createElement("input"), area: () => document.createElement("textarea"),
  password: () => Object.assign(document.createElement("input"), { type: "password", oninput() { this.setAttribute("value", this.value) } }),
  editor: () => { const e = document.createElement("div"); e.contentEditable = "true"; e.role = "textbox"; e.innerHTML = "<p><br></p>"; return e } };
window.round = (kinds) => document.querySelector("main").replaceChildren(...kinds.map(([id, kind]) => {
  const field = make[kind](); field.id = id; field.className = "f"; return field }));
// Each change of the title is another tab list.
let titles = 0;
setInterval(() => { document.title = "${name} " + ++titles }, 120);
window.held = (id) => { const e = document.getElementById(id); return e.value ?? e.textContent };
</script>`);
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const pages = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const gateway = await startE2EGateway({
  temp: await mkdtemp(join(tmpdir(), "input-races-")),
  password: "input-races-only",
  env: { MIRROR_START_URL: `${pages}/a` },
  logLimit: 200_000,
});
await gateway.ready(60_000);
const { host, port } = new URL(gateway.origin);
const proxy = await slowProxy(Number(port), link);
const browser = await chromium.launch({
  executablePath: chromePath(),
  headless: true,
  args: [`--host-resolver-rules=MAP ${host} 127.0.0.1:${proxy.port}`],
});
const context = await browser.newContext({
  viewport: { width: 1100, height: 800 },
  extraHTTPHeaders: headers,
});
await context.addInitScript(`if (window === top) {
  const Native = WebSocket;
  window.WebSocket = class extends Native {
    constructor(url, protocols) {
      const address = new URL(url, location.href);
      address.searchParams.set("e2e-owner", "${OWNER}");
      super(address, protocols);
      window.socket = this;
    }
  };
}`);
const session = await context.request.post(`${gateway.origin}/api/client/session`, {
  data: { clientKey: randomUUID() },
});
assert(session.ok(), await session.text());
const { sid } = (await session.json()) as { sid: string };
const page = await context.newPage();
page.on("pageerror", (error) => console.error("viewer error", error.message));
await page.goto(`${gateway.origin}/?sid=${sid}&e2e-owner=${OWNER}&inputlab=1`);

const tabs = async () =>
  (
    (await (await fetch(`${gateway.origin}/__e2e/state?sid=${sid}`, { headers })).json()) as {
      tabs: { tab: string }[];
    }
  ).tabs.map(({ tab }) => tab);
const remote = async (tab: string, expression: string): Promise<unknown> => {
  const response = await fetch(`${gateway.origin}/__e2e/evaluate`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ sid, tab, expression }),
  });
  assert(response.ok, await response.clone().text());
  return ((await response.json()) as { value: unknown }).value;
};
const send = (message: object) =>
  page.evaluate((text) => (window as any).socket.send(text), JSON.stringify(message));
const mirror = page.frameLocator("#mirror-host .mirror-stage:not([data-parked]) iframe");
/** The tab's page is in view and takes input. */
const shows = (name: string) =>
  page.waitForFunction(
    (shown) => {
      const stage = document.querySelector<HTMLElement>(
        "#mirror-host .mirror-stage:not([data-parked])",
      );
      return (
        document.querySelector('#mirror-host[data-input-ready="true"]') !== null &&
        stage?.inert === false &&
        stage.querySelector("iframe")?.contentDocument?.documentElement.dataset.page === shown
      );
    },
    name,
    { timeout: 60_000, polling: 20 },
  );
/** Everything typed is acknowledged, and an editor's catch-up (one a second) has had its turn. */
const settled = async () => {
  await delay(link.rttMs + 200);
  await page.waitForFunction(() => (window as any).__mirrorInputLab.hybrid.idle(), null, {
    timeout: 20_000,
  });
  await delay(link.rttMs + 300);
};
const type = async (text: string) => {
  for (const character of text) {
    await page.keyboard.press(character);
    await delay(15);
  }
};
const rebuilds = () => page.evaluate(() => performance.getEntriesByName("mirror-rebuild").length);
/** Has the gateway send the whole page again, as for a mirror that went apart from it. */
const rebuild = () => send({ t: "resync-req", tab: first, reason: "input races" });

await shows("a");
const first = (await tabs())[0]!;
await send({ t: "nav", tab: first, action: "newtab", url: `${pages}/b` });
await shows("b");
const strip = page.locator(".tab-activate");
await strip.nth(0).click();
await shows("a");

const KINDS = ["text", "area", "password", "editor"] as const;
const boxes = new Map<string, { x: number; y: number; width: number }>();
/** Clicks the field, after its last character or before the one at `at` (monospace), and types. */
async function clickAndType(id: string, text: string, wait = 0, at?: number): Promise<void> {
  const box = boxes.get(id)!;
  await page.mouse.click(box.x + (at === undefined ? box.width - 10 : 6 + at * 9.6), box.y + 17);
  await delay(wait);
  await type(text);
}
/** Makes the round's fields; their places in the mirror hold whatever is rebuilt under them. */
async function fields(kinds: Record<string, (typeof KINDS)[number]>): Promise<void> {
  await remote(first, `round(${JSON.stringify(Object.entries(kinds))})`);
  for (const id of Object.keys(kinds)) {
    const box = await mirror.locator(`#${id}`).boundingBox({ timeout: 20_000 });
    boxes.set(id, box!);
  }
}

/** Each round: what every field it made must hold at the end. */
const run: Record<Scenario, (round: number, id: string) => Promise<Record<string, string>>> = {
  async click(round, id) {
    // A password's dots are wider than its text: its caret goes to the start.
    const kind = KINDS[round % KINDS.length]!;
    const at = kind === "password" ? 0 : 3;
    await fields({ [`${id}p`]: kind, [`${id}q`]: "text" });
    await clickAndType(`${id}p`, "hello");
    await clickAndType(`${id}q`, "other");
    await settled();
    await clickAndType(`${id}p`, "abcdef", (round % 4) * 20, at);
    return { [`${id}p`]: `${"hello".slice(0, at)}abcdef${"hello".slice(at)}`, [`${id}q`]: "other" };
  },
  async password(_round, id) {
    await fields({ [`${id}p`]: "password", [`${id}q`]: "text" });
    await clickAndType(`${id}p`, "ab");
    await settled();
    const before = await rebuilds();
    await rebuild();
    await delay(60);
    await type("cd");
    const box = boxes.get(`${id}q`)!;
    await page.mouse.click(box.x + 50, box.y + 17);
    await page.waitForFunction(
      (count) => performance.getEntriesByName("mirror-rebuild").length > count,
      before,
      { polling: 5 },
    );
    await clickAndType(`${id}p`, "ef", 60);
    return { [`${id}p`]: "abcdef", [`${id}q`]: "" };
  },
  async undo(round, id) {
    await fields({ [`${id}p`]: "password" });
    await remote(first, `document.getElementById("${id}p").value = "secret12"`);
    await settled();
    await clickAndType(`${id}p`, "");
    const keys = ["ArrowLeft", "ArrowLeft", "ArrowLeft", "Backspace", "a", "b"];
    for (const key of [...keys, "Control+z", "Control+z", "Control+z"]) {
      await page.keyboard.press(key);
      await (round % 2 === 0 ? delay(60) : settled());
    }
    return { [`${id}p`]: "secret12" };
  },
  async next(round, id) {
    await fields({ [`${id}p`]: KINDS[round % KINDS.length]!, [`${id}q`]: "password" });
    await clickAndType(`${id}p`, "one");
    await settled();
    await page.keyboard.press("Tab");
    await delay((round % 4) * 30);
    await type("two");
    return { [`${id}p`]: "one", [`${id}q`]: "two" };
  },
  async rebuild(round, id) {
    await fields({ [`${id}p`]: "text", [`${id}q`]: KINDS[round % KINDS.length]! });
    // The page's report of its focus in the first field comes during the typing in the second.
    await clickAndType(`${id}p`, "one");
    await rebuild();
    await delay(Math.max(0, link.rttMs - 150));
    await clickAndType(`${id}q`, "abcdefghijkl");
    return { [`${id}p`]: "one", [`${id}q`]: "abcdefghijkl" };
  },
  async tabs(round, id) {
    await fields({ [`${id}p`]: KINDS[round % KINDS.length]! });
    await clickAndType(`${id}p`, "one");
    await settled();
    await strip.nth(1).click();
    await delay(50 + (round % 3) * 200);
    await strip.nth(0).click();
    await delay((round % 4) * 50);
    await clickAndType(`${id}p`, "two");
    return { [`${id}p`]: "onetwo" };
  },
};

console.log(`input-races: ${describeLink(link)}, ${rounds} rounds of each`);
const failures: string[] = [];
try {
  for (const name of SCENARIOS) {
    if (only.length > 0 && !only.includes(name)) continue;
    let failed = 0;
    for (let round = 0; round < rounds; round++) {
      const wanted = await run[name](round, `${name}${round}`);
      await settled();
      await shows("a");
      const wrong: string[] = [];
      for (const [id, text] of Object.entries(wanted)) {
        const there = (await remote(first, `held(${JSON.stringify(id)})`)) as string;
        const [here, password] = await mirror
          .locator(`#${id}`)
          .evaluate((field: HTMLInputElement) => [
            field.value ?? field.textContent,
            field.type === "password",
          ]);
        if (there !== text) wrong.push(`${id} on the page: ${JSON.stringify(there)}`);
        // The mirror may hold a mask of a password, as long as it.
        if (password ? String(here).length !== text.length : here !== text)
          wrong.push(`${id} in the mirror: ${JSON.stringify(here)}`);
      }
      if (wrong.length === 0) continue;
      failed += 1;
      failures.push(`${name} ${round}: wanted ${JSON.stringify(wanted)}; ${wrong.join("; ")}`);
    }
    console.log(`input-races ${name}: ${failed} of ${rounds} rounds failed`);
  }
  assert.deepEqual(failures, []);
} finally {
  clearTimeout(timer);
  await browser.close();
  await proxy.stop();
  await gateway.stop();
  fixture.close();
}
