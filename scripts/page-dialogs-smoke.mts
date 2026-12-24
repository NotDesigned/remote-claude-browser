// A page's own dialogs end to end: a site in the remote browser asks, a person in the workbench
// answers, and the site says what it got. A real gateway with its Chromium, and the built workbench
// in a second one. The last scene replaces pages under typing, which once left a tab deaf.
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { devices, type BrowserContextOptions } from "playwright";
import type { ServerStatusMsg } from "../packages/protocol/src/index";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { screenshot } from "./lib/artifacts.mjs";
import { chromePath, launchBrowser } from "./lib/chrome.mjs";
import { startE2EGateway } from "./lib/e2e-gateway.mts";
import { person } from "./lib/person.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(270_000);
const passed = (what: string) => console.log(`ok  ${what}`);

// ---------------------------------------------------------------- the site
/** Each page tells its server what its dialogs returned and what its field holds, as "Shop true". */
const PAGE = (name: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>${name}</title>
<body style="font:16px/2 sans-serif;margin:24px"><h1>${name}</h1>
<form id="order"><input id="note" aria-label="Note" autocomplete="off"></form>
<div id="draft" role="textbox" aria-label="Draft" contenteditable></div>
<form method="post" action="/news?slow">
<button onclick="setTimeout(() => alert('Paid'), 300)">Pay</button></form>
<button onclick="say(alert('Saved.\\nThank you!'))">Alert</button>
<button onclick="say(confirm('Delete it?'))">Confirm</button>
<button onclick="say(prompt('Your name?', 'Ada'))">Prompt</button>
<button onclick="for (let n = 1; ; n++) alert('Again ' + n)">Loop</button>
<button onclick="say(window.open('about:blank').confirm('From a window'))">Window</button>
<button onclick="setInterval(() => confirm('Still there?'), 0)">Pester</button>
<button onclick="say(document.body.appendChild(document.createElement('iframe')).contentWindow.prompt('Password?'))">Inner</button>
<button onclick="say('pressed')">Press</button>
<button onclick="onbeforeunload = (event) => event.preventDefault(); say('unsaved')">Edit</button>
<button onclick="leaveSlowly()">Slowly on</button>
<p><a href="/news">News</a> <a href="/news" target="_blank">News in a new tab</a>
<a href="/partner">Partner</a> <a href="/partner" target="_blank">Partner in a new tab</a></p>
<p id="said">Welcome</p>
<script>
  const tell = (text) => navigator.sendBeacon("/told", "${name} " + text);
  const say = (value) => { said.textContent = String(value); tell(value) };
  note.oninput = () => tell("note " + note.value);
  draft.oninput = () => tell("draft " + draft.textContent);
  draft.onkeydown = (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    say("draft " + confirm("Send it?"));
  };
  order.onsubmit = (event) => { event.preventDefault(); alert("Sent"); say("sent " + note.value) };
  // Busy, so that what is typed meanwhile comes all at once, then gone in an instant.
  const leaveSlowly = () => {
    for (const end = performance.now() + 500; performance.now() < end;);
    location.href = "/?" + Math.random();
  };
  // The site's own idea to ask, with nobody pressing anything.
  new EventSource("/pushes?${name}").onmessage = ({ data }) => say(window[data]("From the site"));
</script>`;
const told: string[] = [];
const pages = new Map<ServerResponse, string>();
/** How many pages of this name are open. */
const open = (name: string) => [...pages.values()].filter((page) => page === name).length;
const push = (name: string, dialog: "alert" | "confirm" | "prompt") => {
  for (const [page, its] of pages) if (its === name) page.write(`data: ${dialog}\n\n`);
};
const site = createServer((request, response) => {
  const { pathname, search } = new URL(request.url ?? "/", "http://site");
  if (pathname === "/told") {
    let text = "";
    request.on("data", (part) => (text += String(part)));
    request.on("end", () => {
      told.push(text);
      response.end();
    });
  } else if (pathname === "/pushes") {
    response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    pages.set(response, search.slice(1));
    response.on("close", () => pages.delete(response));
  } else {
    response.setHeader("content-type", "text/html; charset=utf-8");
    // Under typing the next page comes when the texts that waited are on their way.
    setTimeout(
      () =>
        response.end(
          pathname === "/partner"
            ? `${PAGE("Partner")}<iframe width="800" height="600" src="http://${elsewhere}/"></iframe>`
            : PAGE(pathname === "/news" ? "News" : "Shop"),
        ),
      search === "?slow" ? 1_500 : search ? 15 : 0,
    );
  }
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const { port } = site.address() as AddressInfo;
const host = `127.0.0.1:${port}`;
/** Another site to the browser. */
const elsewhere = `localhost:${port}`;

const until = (what: string, met: () => boolean | Promise<boolean>, timeoutMs = 15_000) =>
  waitFor(what, async () => (await met()) || undefined, { timeoutMs, pollMs: 20 });
let heard = 0;
/** What the site hears next, whatever it hears in between. */
const hears = (text: string) =>
  until(`the site to hear "${text}" after "${told.slice(0, heard).at(-1)}"`, () => {
    const at = told.indexOf(text, heard);
    if (at >= 0) heard = at + 1;
    return at >= 0;
  });
/** The same, sooner than anybody could have answered. */
const hearsAtOnce = async (text: string) => {
  const from = Date.now();
  await hears(text);
  assert.ok(Date.now() - from < 2_000, `"${text}" took ${Date.now() - from} ms`);
};

// ---------------------------------------------------------------- the workbench
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("page-dialogs"),
  password: "page-dialogs-only",
  env: {
    CHROME_PATH: process.env.REMOTE_CHROME_PATH || chromePath(),
    CHROME_HEADFUL: "0",
    MIRROR_DISABLE_RTC: "1",
    MIRROR_START_URL: `http://${host}/`,
    MIRROR_IDLE_GRACE_MS: "600000",
  },
});
const browser = await launchBrowser();
const people: Awaited<ReturnType<typeof person>>[] = [];

/** Somebody at the site in the workbench. */
async function visitor(owner: string, options: BrowserContextOptions = {}) {
  const who = await person(gateway, browser, owner, options);
  people.push(who);
  const { page, remote, press } = who;
  const card = page.locator(".ask-card");
  const heading = remote.locator("h1");
  const me = {
    ...who,
    card,
    note: remote.getByLabel("Note"),
    address: page.getByRole("textbox", { name: "Address" }),
    /** In the site. */
    button: (name: string) => press(remote.getByRole("button", { name, exact: true })),
    link: (name: string) => press(remote.getByRole("link", { name, exact: true })),
    shows: (name: "Shop" | "News" | "Partner") =>
      heading.getByText(name, { exact: true }).waitFor(),
    /** In the workbench's bars. */
    toolbar: (name: string) => press(page.getByRole("button", { name, exact: true })),
    async goTo(path: string) {
      await me.address.fill(`http://${host}${path}`);
      await me.address.press("Enter");
    },
    tab: (name: string) => press(page.getByRole("tab", { name, exact: true }).first()),
    asked: (title: string) => card.getByText(title, { exact: true }).waitFor(),
    /** How many cards there were. */
    asks: () => who.heard.filter(({ t }) => t === "page-ask").length,
    answer: (name: string) => press(card.getByRole("button", { name, exact: true })),
    noCard: () => card.waitFor({ state: "detached" }),
    /** The keyboard is on the card, once it takes a press. */
    ready: () => card.locator(".primary:enabled").waitFor(),
    /** Whether the page under the card takes nothing. */
    inert: async () => (await page.locator("#mirror-host").getAttribute("inert")) !== null,
    /** The page takes a press; one made while its script still ran may have been dropped. */
    async works(name = "Shop") {
      await until("the page to take a press", async () => {
        await me.button("Press");
        await delay(150);
        return told.includes(`${name} pressed`, heard);
      });
      heard = told.length;
    },
  };
  return me;
}
const SAYS = `${host} 说`;
const ASKS = `${host} 要你确认`;
const LEAVING = `要离开 ${host} 吗？`;
const ADA = { "x-mirror-e2e-owner": "ada" };

let failure: unknown;
try {
  await gateway.ready(60_000);
  const ada = await visitor("ada");
  await ada.visit();
  await ada.reads("Welcome");

  // ---------------------------------------------------------------- each kind
  await ada.button("Alert");
  await ada.asked(SAYS);
  assert.equal(await ada.card.locator("blockquote").innerText(), "Saved.\nThank you!");
  assert.deepEqual(await ada.card.getByRole("button").allInnerTexts(), ["确定"]);
  assert.equal(await ada.inert(), true);
  await ada.answer("确定");
  await hears("Shop undefined");
  await ada.noCard();
  assert.equal(await ada.inert(), false);
  await ada.button("Confirm");
  await ada.asked(ASKS);
  await ada.answer("确定");
  await hears("Shop true");
  await ada.button("Confirm");
  await ada.answer("取消");
  await hears("Shop false");
  // The keyboard goes to the card, as to a browser's own dialog.
  await ada.button("Prompt");
  await ada.ready();
  assert.equal(await ada.card.getByRole("textbox").inputValue(), "Ada");
  await ada.page.keyboard.type("Grace 你好");
  await ada.page.keyboard.press("Enter");
  await hears("Shop Grace 你好");
  await ada.button("Prompt");
  await ada.ready();
  await ada.page.keyboard.press("Escape");
  await hears("Shop null");
  await ada.button("Window");
  await ada.card.getByText("From a window").waitFor();
  await ada.answer("确定");
  await hears("Shop true");
  await ada.toolbar("Close about:blank");
  await ada.shows("Shop");
  // A frame that a page writes itself has no address, and does not pass for the page.
  await ada.button("Inner");
  await ada.asked(`${host} 里嵌入的内容要你填写`);
  await ada.answer("取消");
  await hears("Shop null");
  passed("each kind shows who asks and what, and the page gets the answer");

  // ---------------------------------------------------------------- a frame of another site
  await ada.link("Partner");
  await ada.shows("Partner");
  const inFrame = (name: string) =>
    ada.press(ada.remote.frameLocator("iframe").getByRole("button", { name, exact: true }));
  await inFrame("Confirm");
  await ada.asked(`${elsewhere} 要你确认`);
  await ada.answer("确定");
  await hears("Shop true");
  // Its page asks as well: Chromium closes the first and takes no answer to the second.
  await inFrame("Confirm");
  await ada.asked(`${elsewhere} 要你确认`);
  push("Partner", "confirm");
  await hears("Shop false");
  await hears("Partner false");
  await ada.noCard();
  await ada.works("Partner");
  // By itself it gets no answer: were it removed meanwhile, the whole browser would crash.
  await delay(5_100);
  push("Shop", "confirm");
  await hearsAtOnce("Shop false");
  await ada.goTo("/");
  await ada.shows("Shop");
  // So it would if its tab closed with the dialog open.
  await ada.link("Partner in a new tab");
  await ada.shows("Partner");
  await inFrame("Confirm");
  await ada.asked(`${elsewhere} 要你确认`);
  await ada.toolbar("Close Partner");
  await ada.shows("Shop");
  await ada.noCard();
  await ada.works();
  assert.doesNotMatch(gateway.logs(), /died/);
  passed("a frame of another site asks in its own name, and leaves its page alive");

  // ---------------------------------------------------------------- a page that stands still
  await ada.press(ada.note);
  await ada.page.keyboard.type("one");
  await hears("Shop note one");
  await ada.page.keyboard.press("Enter");
  // Typed before the workbench knows that the page asks.
  await ada.page.keyboard.type("XYZ");
  await ada.asked(SAYS);
  await ada.answer("确定");
  await hears("Shop sent one");
  await until("the field to show the page's", async () => (await ada.note.inputValue()) === "one");
  // On from where the person was, with no press in between.
  await ada.page.keyboard.type(" two");
  await hears("Shop note one two");
  assert.ok(!told.some((text) => /[XYZ]/.test(text)), told.join("\n"));
  // In rich text as well, which lets go of the keyboard under the card.
  await ada.press(ada.remote.getByLabel("Draft"));
  await ada.page.keyboard.type("three");
  await hears("Shop draft three");
  await ada.page.keyboard.press("Enter");
  await ada.answer("确定");
  await ada.noCard();
  assert.equal(await ada.remote.locator("#draft:focus").count(), 1);
  await hears("Shop draft true");
  await ada.page.keyboard.type(" four");
  await hears("Shop draft three four");
  passed("what is typed at a page that asks never reaches it, and typing goes on after it");

  // ---------------------------------------------------------------- leaving it
  await ada.button("Edit");
  await hears("Shop unsaved");
  for (const leave of [() => ada.toolbar("Reload"), () => ada.link("News")]) {
    await leave();
    await ada.asked(LEAVING);
    await ada.answer("留下");
    await ada.noCard();
    await until("the address of the page", async () =>
      (await ada.address.inputValue()).endsWith(`${host}/`),
    );
    await ada.page.locator("#tabstrip .spinner").waitFor({ state: "detached" });
    await ada.works();
  }
  // The toolbar's own question takes the place of the link's.
  await ada.link("News");
  await ada.asked(LEAVING);
  const before = ada.asks();
  await ada.toolbar("Reload");
  await until("the next question", () => ada.asks() > before);
  await ada.answer("离开");
  await ada.reads("Welcome");
  await ada.works();
  await ada.button("Edit");
  await ada.link("News");
  await ada.answer("离开");
  await ada.shows("News");
  // The toolbar goes on while a page asks something else.
  await ada.button("Confirm");
  await ada.asked(ASKS);
  await ada.toolbar("Reload");
  await ada.noCard();
  await ada.works("News");
  await ada.button("Confirm");
  await ada.asked(ASKS);
  await ada.toolbar("Back");
  await ada.shows("Shop");
  await ada.noCard();
  await ada.button("Alert");
  await ada.asked(SAYS);
  await ada.goTo("/news");
  await ada.shows("News");
  await ada.noCard();
  await ada.works("News");
  await ada.toolbar("Back");
  await ada.shows("Shop");
  // Chromium cannot bring the next page to a dialog, so what this one says is read on that one.
  await ada.button("Pay");
  await ada.asked(SAYS);
  assert.equal(await ada.inert(), false);
  await ada.shows("News");
  await ada.answer("确定");
  await ada.works("News");
  passed("a page is left when the person says so, and the toolbar works while it asks");

  // ---------------------------------------------------------------- other tabs
  await ada.toolbar("Back");
  await ada.shows("Shop");
  await ada.link("News in a new tab");
  await ada.shows("News");
  await until("the page's server to know it", () => open("News") === 1);
  // Nobody sees the page in the background: it hears no at once, and its alert is read later.
  heard = told.length;
  push("Shop", "confirm");
  await hearsAtOnce("Shop false");
  push("Shop", "prompt");
  await hearsAtOnce("Shop null");
  push("Shop", "alert");
  await hearsAtOnce("Shop undefined");
  assert.equal(await ada.card.count(), 0);
  await ada.tab("Shop");
  await ada.asked(SAYS);
  assert.equal(await ada.inert(), false);
  await ada.answer("确定");
  await ada.works();
  // One that is left with its question open goes on as if it had never been in front.
  await ada.button("Confirm");
  await ada.asked(ASKS);
  await ada.tab("News");
  await hearsAtOnce("Shop false");
  await ada.shows("News");
  await ada.noCard();
  await ada.works("News");
  await ada.button("Edit");
  await ada.toolbar("Reload");
  await ada.asked(LEAVING);
  await ada.toolbar("Close News");
  await ada.shows("Shop");
  await until("the closed page to be gone", () => open("News") === 0);
  await ada.noCard();
  await ada.works();
  passed("a page in the background waits for nobody, and a tab closes while its page asks");

  // ---------------------------------------------------------------- no end of them
  const STOP = "不再显示它的对话框";
  // A page that has asked nothing yet.
  await ada.toolbar("Reload");
  await ada.reads("Welcome");
  await ada.button("Loop");
  for (const n of [1, 2, 3]) {
    await ada.card.getByText(`Again ${n}`, { exact: true }).waitFor();
    assert.equal(await ada.card.getByRole("button", { name: STOP }).count(), n < 3 ? 0 : 1);
    if (n < 3) await ada.answer("确定");
  }
  await ada.answer(STOP);
  await ada.works();
  await ada.button("Confirm");
  await hearsAtOnce("Shop false");
  await ada.toolbar("Reload");
  await ada.reads("Welcome");
  // It reads "pressed" then, and is not taken for the page that comes after it.
  await ada.works();
  await ada.button("Loop");
  await ada.card.getByText("Again 1", { exact: true }).waitFor();
  await ada.toolbar("Reload");
  await ada.reads("Welcome");
  await ada.noCard();
  await ada.works();
  // One that asks from a timer has a dialog open whenever the next page comes.
  for (const leave of [() => ada.toolbar("Reload"), () => ada.goTo("/news?slow")]) {
    await ada.button("Pester");
    await ada.asked(ASKS);
    await leave();
    await ada.reads("Welcome");
    await ada.noCard();
    await ada.works((await ada.address.inputValue()).includes("news") ? "News" : "Shop");
  }
  await ada.goTo("/");
  await ada.shows("Shop");
  passed("a page that asks without end can be told to stop, or left");

  // ---------------------------------------------------------------- the person is away
  await ada.button("Confirm");
  await ada.asked(ASKS);
  const away = async () => {
    await ada.page.goto("about:blank");
    await until("nobody to be there", async () => {
      const status = await fetch(`${gateway.origin}/api/status?sid=${ada.sid}`, { headers: ADA });
      return ((await status.json()) as ServerStatusMsg).clientsOnline === 0;
    });
  };
  await away();
  // Back on another screen: what the page's size waits for is the same answer.
  await ada.page.setViewportSize({ width: 1000, height: 700 });
  await ada.page.goto(`${gateway.origin}/?sid=${ada.sid}`);
  await ada.asked(ASKS);
  await ada.answer("确定");
  await hears("Shop true");
  await ada.works();
  await away();
  push("Shop", "confirm");
  await hearsAtOnce("Shop false");
  push("Shop", "alert");
  await hearsAtOnce("Shop undefined");
  await ada.visit();
  await ada.asked(SAYS);
  await ada.answer("确定");
  await ada.works();
  passed("an open question waits for its person to come back; with nobody there none is asked");

  // ---------------------------------------------------------------- the picture, and a phone
  await ada.toolbar("画面");
  await ada.page.locator('#shell-bar [data-view-mode="px"][data-current="true"]').waitFor();
  push("Shop", "prompt");
  await ada.ready();
  await ada.page.keyboard.type("from the picture");
  // The view changes when the page goes on.
  await ada.toolbar("页面");
  await ada.answer("确定");
  await hears("Shop from the picture");
  await ada.page.locator('#shell-bar [data-view-mode="dom"][data-current="true"]').waitFor();
  await ada.works();
  const phone = await visitor("bob", devices["Pixel 7"]);
  await phone.visit();
  await phone.button("Prompt");
  await phone.ready();
  await screenshot(phone.page, "page-dialogs-phone.png");
  // Its card fits, and a finger finds the buttons.
  const { width, height } = phone.page.viewportSize()!;
  for (const part of [phone.card, ...(await phone.card.getByRole("button").all())]) {
    const box = (await part.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0, JSON.stringify(box));
    assert.ok(box.y + box.height <= height && box.height >= 36, JSON.stringify(box));
  }
  await phone.answer("确定");
  await hears("Shop Ada");
  await phone.leave();
  passed("the picture view and a phone show the same card");

  // ---------------------------------------------------------------- a page replaced under typing
  for (let round = 0; round < 8; round++) {
    await ada.press(ada.note);
    await ada.remote.getByRole("button", { name: "Slowly on" }).click({ noWaitAfter: true });
    await ada.note.focus();
    // As an input method commits it, which Chromium takes as text and not as keys.
    for (const end = Date.now() + 800; Date.now() < end;) await ada.page.keyboard.insertText("字");
    await until("the page to be another", async () =>
      (await ada.address.inputValue()).includes("?"),
    );
    await ada.reads("Welcome");
    await ada.works();
    await ada.press(ada.note);
    await ada.page.keyboard.insertText(`第${round}页`);
    await until(`page ${round} to take a text`, () =>
      told.slice(heard).some((text) => text.endsWith(`第${round}页`)),
    );
    await ada.goTo("/");
    await until("the first page", async () => !(await ada.address.inputValue()).includes("?"));
    await ada.reads("Welcome");
  }
  passed("a page that comes while a text is on its way takes input");

  // ---------------------------------------------------------------- the session ends
  await ada.button("Edit");
  await ada.toolbar("Reload");
  await ada.asked(LEAVING);
  const ended = await fetch(`${gateway.origin}/api/client/session/${ada.sid}`, {
    method: "DELETE",
    headers: ADA,
  });
  assert.equal(ended.status, 204, await ended.text());
  passed("a session ends while a page asks whether to leave it");

  assert.deepEqual(
    people.flatMap(({ errors }) => errors),
    [],
  );
} catch (error) {
  failure = error;
  for (const [n, context] of browser.contexts().entries())
    await screenshot(context.pages()[0], `page-dialogs-failure-${n}.png`).catch(() => undefined);
} finally {
  clearTimeout(timer);
  await browser.close();
  await gateway.stop();
  site.closeAllConnections();
  site.close();
}
if (failure) {
  console.error(gateway.logs());
  console.error(told.slice(-20).join("\n"));
  throw failure;
}
process.exit(0);
