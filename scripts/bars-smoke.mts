// The bars put away behind the ball, by somebody on a phone and on a computer: a real gateway with
// its Chromium, the built workbench in a second one, and a chat between them (fixtures/chat.html).
// What has to hold is what a person would lose: the place they read at and the text they typed as
// the page gets the window and gives it back, its send button, and every press that is the page's.
//   BARS_SMOKE_ONLY=phone BARS_SMOKE_RTT=130 BARS_SMOKE_THEME=dark pnpm test:bars
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Browser, BrowserContextOptions, Page } from "playwright";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { screenshot } from "./lib/artifacts.mjs";
import { launchBrowser, launchOnDevice } from "./lib/chrome.mjs";
import { freePort, startE2EGateway } from "./lib/e2e-gateway.mts";
import { slowProxy } from "./lib/slow-link.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

if (process.env.CLAUDE_LIMITED_TASK !== "1") throw new Error("Run through scripts/limited-run.sh");
const timer = watchdog(270_000);
const colorScheme = process.env.BARS_SMOKE_THEME === "dark" ? "dark" : "light";
const DEVICES: Record<
  string,
  BrowserContextOptions & { viewport: { width: number; height: number } }
> = {
  // Android's Chrome, whose own bars go too.
  phone: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
  },
  computer: { viewport: { width: 1280, height: 800 } },
};

const chat = await readFile("scripts/fixtures/chat.html");
/** A page that scrolls as a whole, and stays where it is when its window changes. ?name names it. */
const article = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <body><a id="file" href="/file">下载行程表</a>${"<p>山里的天气变得很快，要带一件薄外套和足够的水。</p>".repeat(90)}
  <button id="last">返回目录</button><script>
    document.title = location.search.slice(1);
    window.presses = [];
    addEventListener("click", ({ target }) => presses.push(target.id || target.className), true);
  </script>`;
const site = createServer(async (request, response) => {
  if (request.url === "/file") {
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename=trip.bin",
    });
    // With less than this the browser waits to see what it is.
    response.write("x".repeat(65_536));
    await delay(2_000);
    return void response.end();
  }
  if (request.url?.startsWith("/article"))
    return void response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(article);
  if (!request.url?.startsWith("/chat")) return void response.writeHead(404).end();
  if (request.url.includes("slow")) await delay(1_500);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(chat);
});
await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
const address = (query = "") =>
  `http://127.0.0.1:${(site.address() as { port: number }).port}/chat${query}`;

const port = await freePort();
const link = await slowProxy(port, {
  rttMs: Number(process.env.BARS_SMOKE_RTT ?? 80),
  jitterMs: 0,
  stallRate: 0,
  lossRate: 0,
});
const gateway = await startE2EGateway({
  scratch: await ScratchDirectory.make("bars-smoke"),
  port,
  publicPort: link.port,
  password: "bars-smoke-only",
  env: { MIRROR_START_URL: address(), MIRROR_DISABLE_RTC: "1" },
});
const browser = await launchBrowser();

async function person(name: string, own?: Browser) {
  const { viewport, ...device } = DEVICES[name]!;
  const phone = device.hasTouch === true;
  const headers = { "x-mirror-e2e-owner": name };
  const ask = async (path: string, body?: object) => {
    const answer = await fetch(gateway.origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(device.userAgent ? { "user-agent": device.userAgent } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert(answer.ok, await answer.clone().text());
    return (await answer.json()) as any;
  };
  const { sid } = await ask("/api/client/session", { clientKey: randomUUID() });
  const context = await (own ?? browser).newContext({
    viewport,
    ...device,
    colorScheme: own ? null : colorScheme,
    locale: "zh-CN",
    extraHTTPHeaders: headers,
  });
  context.setDefaultTimeout(15_000);
  await context.addInitScript(`if (window === top) {
    const Native = WebSocket;
    window.offline = false;
    window.WebSocket = class extends Native {
      constructor(url, protocols) {
        const address = new URL(window.offline ? "ws://127.0.0.1:1/" : url, location.href);
        address.searchParams.set("e2e-owner", "${name}");
        super(address, protocols);
        window.lastSocket = this;
        this.addEventListener("message", ({ data }) => {
          if (typeof data !== "string") return;
          const { t, tabs } = JSON.parse(data);
          if (t === "tabs") window.activeTab = tabs.find((tab) => tab.active)?.id;
        });
      }
    };
  }`);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  await page.goto(`http://127.0.0.1:${link.port}/?sid=${sid}`);
  const ready = () => page.locator('#mirror-host[data-input-ready="true"]').waitFor();
  await ready();

  /** In the page itself. */
  const there = async (expression: string): Promise<any> =>
    (
      await ask("/__e2e/evaluate", {
        sid,
        tab: await page.evaluate(() => (window as any).activeTab),
        expression,
      })
    ).value;
  const reaches = (what: string, expression: string, wanted: unknown) =>
    waitFor(
      `${name}: ${what}`,
      async () => {
        const value = await there(expression);
        if (JSON.stringify(value) === JSON.stringify(wanted)) return true;
        throw new Error(`${JSON.stringify(value)} is not ${JSON.stringify(wanted)}`);
      },
      { timeoutMs: 8_000, pollMs: 50 },
    );
  const ball = page.locator("#ball > button");
  const panel = page.locator("#bars-panel");
  const cdp = await context.newCDPSession(page);
  const me = {
    name,
    phone,
    page,
    viewport,
    /** What the bars take of the window. */
    bars: phone ? 89 : 85,
    errors,
    there,
    reaches,
    ready,
    cdp,
    ball,
    panel,
    remote: page.frameLocator("#mirror-host .mirror-stage:not([data-parked]) iframe"),
    away: () => page.locator("#shell").getAttribute("data-bars"),
    press: (selector: string) =>
      phone ? page.locator(selector).tap() : page.locator(selector).click(),
    pressAt: (x: number, y: number) =>
      phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y),
    /** Puts the bars away, or back. */
    async toggle() {
      const away = await me.away();
      if (!phone) return page.keyboard.press("Control+Shift+Backslash");
      if (away) await me.open();
      else await me.press("#shell-menu-toggle");
      await me.press(away ? "#bars-show" : "#bars-put-away");
    },
    /** Opens an address in the tab in view, or a new one. */
    async visit(path: string, title: string, action = "go") {
      await page.evaluate((nav) => (window as any).lastSocket.send(JSON.stringify(nav)), {
        t: "nav",
        tab: await page.evaluate(() => (window as any).activeTab),
        action,
        url: new URL(path, address()).href,
      });
      await page.waitForFunction((title) => document.title === title, title);
      await ready();
    },
    /** What the soft keyboard leaves of the window; null once it is closed again. */
    async leave(height: number | null) {
      await page.evaluate((height) => {
        const visual = window.visualViewport!;
        if (height === null) delete (visual as any).height;
        else Object.defineProperty(visual, "height", { value: height, configurable: true });
        visual.dispatchEvent(new Event("resize"));
      }, height);
      await delay(300);
    },
    async open() {
      await (phone ? ball.tap() : ball.click());
      await panel.and(page.getByRole("dialog", { name: "顶栏" })).waitFor();
    },
    closed: () => panel.waitFor({ state: "hidden" }),
    /** The panel in what is in sight, `height` px high, with the tabs and beside the ball. */
    async fits(height: number) {
      const [open, last, at] = await Promise.all(
        [panel, panel.locator(".browser-tab").last(), ball].map((part) => part.boundingBox()),
      );
      const what = `${name}: ${JSON.stringify([open, last, at])} in ${height}`;
      const inside = (part: typeof open) => part!.y >= 0 && part!.y + part!.height <= height;
      assert(inside(open) && inside(at), what);
      assert(last!.y >= open!.y && last!.y + last!.height <= open!.y + open!.height, what);
      const beside = at!.x >= open!.x + open!.width || at!.x + at!.width <= open!.x;
      assert(beside || at!.y >= open!.y + open!.height || at!.y + at!.height <= open!.y, what);
    },
    /** From the ball to there, by a finger or by the mouse. */
    async drag(x: number, y: number) {
      const box = (await page.locator("#ball").boundingBox())!;
      const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", at?: typeof from) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [at] : [] });
      if (phone) await touch("touchStart", from);
      else await page.mouse.move(from.x, from.y).then(() => page.mouse.down());
      for (let step = 1; step <= 10; step++) {
        const at = {
          x: from.x + ((x - from.x) * step) / 10,
          y: from.y + ((y - from.y) * step) / 10,
        };
        if (phone) await touch("touchMove", at);
        else await page.mouse.move(at.x, at.y);
      }
      if (phone) await touch("touchEnd");
      else await page.mouse.up();
      await delay(300);
      return (await page.locator("#ball").boundingBox())!;
    },
    shot: (what: string) => screenshot(page, `bars-${name}-${what}.png`),
  };
  return me;
}
type Person = Awaited<ReturnType<typeof person>>;

/** Collects in window.seen each different value of `expression`, frame by frame, until it is null. */
const watch = (page: Page, expression: string) =>
  page.evaluate(`{
    const seen = (window.seen = []);
    const host = document.querySelector("#mirror-host");
    requestAnimationFrame(function look() {
      if (window.seen !== seen) return;
      const now = ${expression};
      if (seen.at(-1) !== now) seen.push(now);
      requestAnimationFrame(look);
    });
  }`);
const seen = (page: Page): Promise<unknown[]> =>
  page.evaluate("{ const { seen } = window; window.seen = null; seen; }");

/** While `act` happens, the last question of the chat and its composer stay where they are. */
async function still({ page, name, viewport }: Person, act: () => Promise<unknown>) {
  await watch(
    page,
    `(() => {
      const doc = host.querySelector(".mirror-stage:not([data-parked]) iframe").contentDocument;
      const { top } = host.getBoundingClientRect();
      const question = [...doc.querySelectorAll(".mine")].at(-1).getBoundingClientRect();
      const composer = doc.querySelector("#composer").getBoundingClientRect();
      return Math.round(top + question.top) + " " + Math.round(top + composer.bottom);
    })()`,
  );
  await act();
  await delay(900);
  const places = await seen(page);
  assert.equal(places.length, 1, `${name}: the chat moved: ${places.join(" | ")}`);
  assert.match(String(places[0]), new RegExp(` ${viewport.height - 28}$`), `${name}: the composer`);
}

const leftBelow = (me: Person) =>
  me.remote
    .locator("#chat")
    .evaluate((chat) => Math.round(chat.scrollHeight - chat.clientHeight - chat.scrollTop));

/** A phone's page was made for a larger window: laid out for the phone, it is at its end again. */
async function arrive(me: Person) {
  await me.reaches("its end", "chat.scrollHeight - chat.clientHeight - chat.scrollTop < 2", true);
  await delay(300);
  assert.equal(await leftBelow(me), 0, `${me.name}: opened at its end`);
}

/** Puts them away while a sentence is half typed, and uses the page. */
/** The page here goes by the device, light or dark, as the remote one is told to, whatever its frame says. */
async function byTheDevice(name: string) {
  for (const scheme of ["dark", "light"] as const) {
    const own = await launchOnDevice(scheme);
    try {
      const { page, reaches } = await person(name, own);
      const isDark = `matchMedia("(prefers-color-scheme: dark)").matches`;
      await reaches(`the page is told of a ${scheme} device`, isDark, scheme === "dark");
      const here = await page
        .frameLocator("#mirror-host iframe")
        .locator("html")
        .evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
      assert.equal(
        here ? "dark" : "light",
        scheme,
        `${name}: the page here, on a ${scheme} device`,
      );
    } finally {
      await own.close();
    }
  }
}

/** Light for a moment and dark again, before the first has been answered, as iOS does for its app switcher. */
async function lightForAMoment(me: Person) {
  const { page, name } = me;
  const isDark = `matchMedia("(prefers-color-scheme: dark)").matches`;
  const told: boolean[] = [];
  const theme = /\/s\/[^/]+\/theme(?:\?|$)/;
  await page.route(theme, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    told.push(route.request().postDataJSON().systemDark);
    await delay(400);
    // As a page of Claude takes it: this site has no such setting, and is told again and again.
    await route.fulfill({ response: await route.fetch(), json: { applied: true } });
  });
  const isTold = (dark: boolean) =>
    waitFor(`${name}: the word of it`, async () => told.at(-1) === dark || undefined, {
      timeoutMs: 5_000,
      pollMs: 10,
    });
  // To light and back, so that something is told whatever it was before.
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await isTold(colorScheme === "dark");
    await delay(700);
  }
  await me.reaches("the page is told of a dark device", isDark, true);
  await page.emulateMedia({ colorScheme: "light" });
  await isTold(false);
  await page.emulateMedia({ colorScheme: "dark" });
  await delay(1_500);
  assert.equal(await me.there(isDark), true, `${name}: dark again, the page is told so`);
  await page.unroute(theme);
  await page.emulateMedia({ colorScheme });
}

async function putAway(me: Person) {
  const { page, name, phone, viewport, remote } = me;
  const field = remote.locator("#field");
  /** As long as a keyboard takes to open. */
  const focus = async () => {
    await (phone ? field.tap() : field.click());
    await delay(400);
  };
  await focus();
  await page.keyboard.type("half a sen");
  await me.reaches("the draft", "document.querySelector('#field').textContent", "half a sen");
  await me.there("sizes.length = 0");
  // A phone's keyboard closes before its menu opens; the page gets the whole height then.
  await still(me, async () => {
    if (!phone) {
      // In the middle of a word, whose rest is typed at once.
      await page.keyboard.press("Control+Shift+Backslash");
      return page.keyboard.type("tence", { delay: 60 });
    }
    await me.press("#shell-menu-toggle");
    await me.press("#bars-put-away");
  });
  assert.equal(await me.away(), "away", `${name}: the bars are away`);
  await me.ready();
  await me.reaches("the whole window, once", "[innerHeight, sizes]", [
    viewport.height,
    [viewport.height],
  ]);
  if (phone) {
    await focus();
    await page.keyboard.type("tence");
  }
  await me.reaches("the rest of it", "field.textContent", "half a sentence");
  await me.shot("put-away");

  const { x, y, width, height } = (await page.locator("#ball").boundingBox())!;
  assert(
    x + width <= viewport.width && y + height <= viewport.height,
    `${name}: the ball in sight`,
  );
  // Nothing of the window but the ball keeps a press from the page.
  const taken = await page.evaluate(() => {
    const taken: string[] = [];
    for (let left = 2; left < innerWidth; left += 24)
      for (let top = 2; top < innerHeight; top += 24) {
        const hit = document.elementFromPoint(left, top);
        if (!hit?.closest("#mirror-host, #ball")) taken.push(`${left},${top}: ${hit?.id}`);
      }
    return taken;
  });
  assert.deepEqual(taken, [], `${name}: what lies over the page`);
  const send = remote.locator("#send");
  await (phone ? send.tap() : send.click());
  await me.reaches("a press on 发送", "sent", 1);
}

/** Everything the bars are for, from the panel. */
async function useThem(me: Person) {
  const { page, name, phone, viewport, panel, ball } = me;
  await me.open();
  await me.shot("open");
  // A press beside it closes it, and is the page's as well.
  const before = (await me.there("presses.length")) as number;
  await me.pressAt(phone ? 150 : 700, 100);
  await me.closed();
  await me.reaches("a press beside the panel", "presses.length", before + 1);

  // The page opens a tab; the person goes back to the first, and to an address in it.
  await me.visit(`/chat?title=${encodeURIComponent("读书笔记")}`, "读书笔记", "newtab");
  await me.open();
  assert.equal(await panel.getByRole("tab").count(), 2);
  const first = panel.getByRole("tab", { name: "周末去爬山的计划" });
  await (phone ? first.tap() : first.click());
  await me.closed();
  await page.waitForFunction(() => document.title === "周末去爬山的计划");
  await me.ready();
  await me.reaches("the first tab", "field.textContent", "half a sentence");
  await me.open();
  await panel
    .getByLabel("Address")
    .fill(address(`?slow&title=${encodeURIComponent("山顶的午饭")}`));
  await panel.getByLabel("Address").press("Enter");
  await me.closed();
  await page.locator("#ball > [data-busy]").waitFor();
  await page.waitForFunction(() => document.title === "山顶的午饭");
  await me.reaches("the address", "document.title", "山顶的午饭");
  await page.locator("#ball > [data-busy]").waitFor({ state: "detached" });
  await me.ready();
  // Reached by the mouse or a finger, it is not left with the ring of the keyboard's focus.
  assert.equal(await ball.evaluate((button) => button.matches(":focus-visible")), false);

  // ● and ⋯ are where they always are, and their panels lead back to the ball.
  await me.open();
  assert.equal(await panel.getByLabel("Address").evaluate((field) => field.scrollLeft), 0);
  await me.press("#shell-menu-toggle");
  await page.getByRole("dialog", { name: "菜单" }).waitFor();
  await me.shot("menu");
  await page.keyboard.press("Escape");
  await page.locator("#shell-menu").waitFor({ state: "detached" });
  assert(await panel.isVisible(), `${name}: Escape closes one thing at a time`);
  await page.keyboard.press("Escape");
  await me.closed();
  assert(await ball.evaluate((button) => button === document.activeElement));
  if (phone) return;
  const current = panel.getByRole("tab", { selected: true });
  const reached = () => current.evaluate((tab) => tab === document.activeElement);
  await page.keyboard.press("Enter");
  await panel.waitFor();
  assert(await reached(), "keys go on from there");
  // An input method takes its own Escape, and one in the page closes the panel and nothing else.
  await panel.getByLabel("Address").focus();
  const compose = (text: string) =>
    me.cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await compose("ni");
  await page.keyboard.press("Escape");
  assert(await panel.isVisible(), "a composition given up");
  await compose("");
  const field = me.remote.locator("#field");
  await field.focus();
  await page.keyboard.press("Escape");
  await me.closed();
  await page.keyboard.type("!");
  await me.reaches("the keys after it", "keys", ["!"]);
  // From the page a key leads to them, put away or not.
  await page.keyboard.press("F6");
  await panel.waitFor();
  assert(await reached(), "from the page to the ball's panel");
  await page.keyboard.press("Escape");
  await me.closed();
  await field.focus();
  await me.toggle();
  await page.locator("#ball").waitFor({ state: "detached" });
  await page.keyboard.press("F6");
  assert(await reached(), "from the page to the bars");
  await me.toggle();
  await ball.waitFor();
  assert(await ball.evaluate((button) => button === document.activeElement), "and not lost");
  await me.reaches("nothing of those keys", "keys", ["!"]);
  const { y } = (await page.locator("#ball").boundingBox())!;
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowLeft");
  await delay(300);
  const moved = (await page.locator("#ball").boundingBox())!;
  assert(moved.y < y - 20 && moved.x < viewport.width / 2, `${name}: moved by the keyboard`);
}

/** Somebody reads further up: they stay at that line, here and in the page, both ways. */
async function readOn(me: Person) {
  const { page, name, bars, remote, viewport } = me;
  await me.there("following = false");
  await remote.locator("#chat").evaluate((chat) => (chat.scrollTop -= 700));
  const line = () => remote.locator("#chat").evaluate((chat) => chat.scrollTop);
  const at = await line();
  await me.reaches("the line read", `Math.abs(chat.scrollTop - ${at}) < 2`, true);
  for (const height of [viewport.height - bars, viewport.height]) {
    await watch(
      page,
      `host.querySelector("iframe").contentDocument.querySelector("#chat").scrollTop`,
    );
    await page.keyboard.press("Control+Shift+Backslash");
    await me.reaches("another height", "innerHeight", height);
    await delay(700);
    assert.deepEqual(await seen(page), [at], `${name}: the line read, here`);
    await me.reaches("the line read", `Math.abs(chat.scrollTop - ${at}) < 2`, true);
  }
  await me.there("following = true; chat.scrollTop = chat.scrollHeight");
  const atEnd = async () => ((await leftBelow(me)) === 0 ? true : undefined);
  await waitFor(`${name}: the end again`, atEnd, { timeoutMs: 8_000, pollMs: 50 });
}

/** Anywhere, by hand, and there again after a reload. */
async function moveIt(me: Person) {
  const { page, name, viewport, panel, ball } = me;
  const at = await me.there("[chat.scrollTop, presses.length]");
  const send = (await me.remote.locator("#send").boundingBox())!;
  const low = await me.drag(send.x + send.width / 2, send.y + send.height / 2);
  assert(
    low.y + low.height < send.y || low.x > send.x + send.width,
    `${name}: dropped on 发送 it leaves it free: ${JSON.stringify([low, send])}`,
  );
  const high = await me.drag(viewport.width * 0.3, 5);
  assert(high.x < 40 && high.y >= 50 && high.y < 60, `${name}: ${JSON.stringify(high)}`);
  assert(await panel.isHidden(), `${name}: a drag opens nothing`);
  assert.deepEqual(await me.there("[chat.scrollTop, presses.length]"), at, `${name}: a drag`);
  await me.open();
  const box = (await panel.boundingBox())!;
  assert(box.y > high.y + high.height && box.x < 40, `${name}: the panel below the ball`);
  await me.press("#ball > button");
  await me.closed();

  await page.reload();
  await me.ready();
  assert.equal(await me.away(), "away", `${name}: still away after a reload`);
  assert.deepEqual(await page.locator("#ball").boundingBox(), high, `${name}: the ball's place`);
  assert.equal(await page.getByText("顶栏在这里").count(), 0, `${name}: said once`);
  if (me.phone) {
    // Over the soft keyboard, which covers the lower part of the window, wherever the ball was.
    for (const share of [1, 0.5, 0.1]) {
      await me.drag(viewport.width - 5, viewport.height * share);
      for (const left of [508, 411, 383, 330]) {
        await me.leave(left);
        await me.open();
        await me.fits(left);
        if (left === 383 && share === 1) await me.shot("over-the-keyboard");
        await me.press("#ball > button");
      }
      await me.leave(null);
    }
  }
  if (me.phone) {
    // On its side there is less room than the panel wants.
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await me.ready();
    await me.open();
    await me.shot("on-its-side");
    await me.fits(viewport.width);
    // The keyboard comes for the address, which stays in sight.
    await panel.getByLabel("Address").tap();
    for (const left of [200, 170, 140]) {
      await me.leave(left);
      const { y, height } = (await panel.getByLabel("Address").boundingBox())!;
      assert(y >= 0 && y + height <= left, `${name}: the address at ${y}, over ${left}`);
    }
    await me.shot("on-its-side-address");
    await me.leave(null);
    await me.press("#ball > button");
    await page.setViewportSize(viewport);
    await me.ready();
  }
  // Away from the side a person reads at, for the pictures.
  await me.drag(viewport.width - 5, viewport.height * 0.65);
  await ball.evaluate((button) => button.blur());
  await me.shot("at-rest");
}

/** The connection goes: the ball says so while the bars cannot, and stops when it is back. */
async function loseIt(me: Person) {
  const { page, name } = me;
  await page.evaluate(() => {
    (window as any).offline = true;
    (window as any).lastSocket.close();
  });
  await page.getByRole("button", { name: "顶栏，重新连接中" }).waitFor();
  await me.shot("lost");
  // The attempts in between are part of the same wait.
  await watch(page, `document.querySelector("#ball > button").ariaLabel`);
  await delay(3_000);
  assert.deepEqual(await seen(page), ["顶栏，重新连接中"], `${name}: one word for one loss`);
  await me.open();
  await me.press("#shell-status");
  await page.evaluate(() => ((window as any).offline = false));
  await page.getByRole("button", { name: "重新连接", exact: true })[me.phone ? "tap" : "click"]();
  await me.ready();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator("#ball > [data-tone]").waitFor({ state: "detached" });
  assert.equal(await me.away(), "away", `${name}: away, connected or not`);
}

/** More tabs than the panel shows. */
async function manyTabs(me: Person) {
  const { page, name, phone, panel } = me;
  const list = panel.getByRole("tablist");
  /** How much of each is in sight. */
  const rows = () =>
    list.evaluate((list) => {
      const { top, bottom } = list.getBoundingClientRect();
      return [...list.children].map((row) => {
        const box = row.getBoundingClientRect();
        return (Math.min(box.bottom, bottom) - Math.max(box.top, top)) / box.height;
      });
    });
  const tabs = page.locator(".browser-tab");
  const before = await tabs.count();
  const more = Array.from({ length: 8 - before }, (_, at) => `更多 ${at}`);
  for (const title of more) await me.visit(`/chat?title=${title}`, title, "newtab");
  await me.open();
  assert.equal((await rows()).at(-1), 1, `${name}: the current tab, whole`);
  await me.shot("many-tabs");
  await list.evaluate((list) => (list.scrollTop = 0));
  const cut = (await rows()).find((share) => share < 1)!;
  assert(cut > 0.4 && cut < 0.6, `${name}: ${cut} of the next tab says that there are more`);
  for (const title of more) {
    const close = panel.getByRole("button", { name: `Close ${title}` });
    await (phone ? close.tap() : close.click());
    await close.waitFor({ state: "detached" });
  }
  assert.equal(await tabs.count(), before);
  assert(await panel.isVisible(), `${name}: closing tabs leaves the panel open`);
  await me.press("#ball > button");
  await me.ready();
}

/** A phone's bar has room for one tab or two: the one that comes to the front is among them. */
async function inTheBar(me: Person) {
  if (!me.phone) return;
  const current = me.page.locator("#tabstrip .browser-tab[data-active]");
  for (const title of ["一", "二", "三"]) {
    await me.visit(`/chat?title=${title}`, title, "newtab");
    const seen = await current.evaluate((tab) => {
      const [of, list] = [tab, tab.parentElement!].map((box) => box.getBoundingClientRect());
      return of!.left >= list!.left - 1 && of!.left < list!.right - 40;
    });
    assert(seen, `${me.name}: tab ${title} is in sight in the bar`);
  }
}

/** In picture mode, where the picture is all there is of the page. */
async function inPictures(me: Person) {
  const { page, name, phone, viewport, bars, panel } = me;
  const canvas = page.locator("#mirror-host canvas");
  await me.open();
  await me.press(phone ? '[data-view-mode="dom"]' : '[data-view-mode="px"]');
  await me.closed();
  await canvas.waitFor();
  await me.ready();
  const fills = async (height: number) => {
    await waitFor(
      `${name}: a picture of ${height} px`,
      async () => {
        const box = (await canvas.boundingBox())!;
        if (Math.abs(box.height - height) <= 1 && box.width === viewport.width) return true;
        throw new Error(JSON.stringify(box));
      },
      { timeoutMs: 8_000, pollMs: 50 },
    );
    await me.reaches("the picture's page", "innerHeight", height);
    await me.ready();
  };
  await fills(viewport.height);
  await me.shot("picture");
  if (!phone) {
    await me.pressAt(700, 100);
    await page.keyboard.press("F6");
    await panel.waitFor();
    await page.keyboard.press("Escape");
    await me.closed();
  }
  // The picture before the change keeps its shape and its lower end until the next one is here.
  await watch(
    page,
    `(() => {
      const canvas = host.querySelector("canvas");
      const { width, height, bottom } = canvas.getBoundingClientRect();
      const shape = width / height / (canvas.width / canvas.height);
      return shape.toFixed(2) + " " + Math.round(bottom);
    })()`,
  );
  await me.open();
  await me.press("#bars-show");
  await fills(viewport.height - bars);
  await me.press("#shell-menu-toggle");
  await me.press("#bars-put-away");
  await fills(viewport.height);
  assert.deepEqual(await seen(page), [`1.00 ${viewport.height}`]);
  await me.open();
  await me.press(phone ? '[data-view-mode="px"]' : '[data-view-mode="dom"]');
  await canvas.waitFor({ state: "detached" });
  await me.ready();
}

/** Back in their place, as they were. */
async function show(me: Person) {
  const { page, name, phone, viewport, bars } = me;
  await me.there("sizes.length = 0");
  await me.reaches(
    "the end of the chat",
    "chat.scrollHeight - chat.clientHeight - chat.scrollTop < 2",
    true,
  );
  await still(me, async () => {
    if (!phone) return page.keyboard.press("Control+Shift+Backslash");
    await me.open();
    await me.press("#bars-show");
  });
  assert.equal(await me.away(), null, `${name}: the bars are back`);
  assert.equal(await page.locator("#ball").count(), 0);
  assert.equal(await page.evaluate(() => document.fullscreenElement), null);
  const { height, y } = (await page.locator("#mirror-host").boundingBox())!;
  assert.deepEqual([y, height], [bars, viewport.height - bars]);
  await me.reaches("the height the bars leave, once", "[innerHeight, sizes]", [height, [height]]);
  await page.reload();
  await me.ready();
  assert.equal(await me.away(), null, `${name}: remembered`);
}

/** At its end a page stays there as the bars come back, one that keeps itself there or not. */
async function pressTheLast(me: Person) {
  const { viewport, bars, remote } = me;
  for (const [path, last, scroller] of [
    ["/chat?title=copy", "copy", "chat"],
    ["/article?last", "last", "document.scrollingElement"],
  ] as const) {
    await me.visit(path, last);
    await me.there("window.following = false");
    await me.toggle();
    await me.reaches("the whole window", "innerHeight", viewport.height);
    const button = remote.locator(`#${last}`);
    for (const up of [300, 0]) {
      await button.evaluate((button, up) => {
        const around = button.closest("#chat") ?? button.ownerDocument.scrollingElement!;
        around.scrollTop = around.scrollHeight - around.clientHeight - up;
      }, up);
      await delay(700);
    }
    const left = `(({ scrollHeight, clientHeight, scrollTop }) =>
      Math.round(scrollHeight - clientHeight - scrollTop))(${scroller})`;
    await me.reaches(`the end of ${path}`, left, 0);
    await me.toggle();
    await me.reaches("the height the bars leave", "innerHeight", viewport.height - bars);
    await me.reaches(`the end of ${path} again`, left, 0);
    const { x, y, width, height } = (await button.boundingBox())!;
    await me.there("presses.length = 0");
    await me.pressAt(x + width / 2, y + height / 2);
    await me.reaches("a press on the last button in sight", "presses", [last]);
  }
}

/** A file from a link, of which the ball says that it comes, and cards where the ball rests. */
async function withCards(me: Person) {
  const { page, name, phone, viewport, ball } = me;
  await me.visit("/article?files", "files");
  await me.toggle();
  const link = me.remote.locator("#file");
  await (phone ? link.tap() : link.click());
  await page.getByRole("button", { name: "顶栏，正在下载" }).waitFor();
  await me.shot("download");
  await page.locator("#ball > [data-busy]").waitFor({ state: "detached" });
  await delay(600);
  assert.equal(await ball.getAttribute("aria-label"), "顶栏", `${name}: the page did not go`);
  if (phone) {
    // Its card lies where the ball may rest, which goes over it. (A computer has saved the file.)
    const card = (await page.locator("#transfer-panels").boundingBox())!;
    assert(card.height > 40, `${name}: the file's card`);
    const low = await me.drag(viewport.width - 5, viewport.height - 5);
    assert(low.y + low.height <= card.y, `${name}: over it: ${JSON.stringify([low, card])}`);
    await me.shot("files");
  }
  // A question of the site comes where the ball is, which makes room, and goes back after it.
  const high = await me.drag(viewport.width - 5, 5);
  await me.there("void Notification.requestPermission()");
  await page.locator("#notify-prompt").waitFor();
  await delay(300);
  const question = (await page.locator("#notify-prompt").boundingBox())!;
  const below = (await page.locator("#ball").boundingBox())!;
  assert(below.y >= question.y + question.height, `${name}: ${JSON.stringify([below, question])}`);
  await me.shot("question");
  await me.press('[data-notify-answer="deny"]');
  await page.locator("#notify-prompt").waitFor({ state: "detached" });
  await delay(300);
  assert.deepEqual(await page.locator("#ball").boundingBox(), high);
}

/** The bars in their place again, whose menus do not go by where the ball was. */
async function menusInPlace(me: Person) {
  const { page, name, viewport } = me;
  await me.drag(5, 5);
  await me.toggle();
  assert.equal(await me.away(), null);
  for (const [toggle, menu] of [
    ["#shell-status", "#shell-connection"],
    ["#shell-menu-toggle", "#shell-menu"],
  ] as const) {
    await me.press(toggle);
    const [bar, box] = await Promise.all(
      ["#shell-bar", menu].map(async (part) => (await page.locator(part).boundingBox())!),
    );
    const what = `${name}: ${menu} ${JSON.stringify([bar, box])}`;
    assert.deepEqual([bar!.x, bar!.width], [0, viewport.width], what);
    assert(box!.x >= 0 && box!.x + box!.width <= viewport.width, what);
    await page.keyboard.press("Escape");
    await page.locator(menu).waitFor({ state: "detached" });
  }
}

try {
  await gateway.ready(60_000);
  const only = process.env.BARS_SMOKE_ONLY;
  assert(!only || only in DEVICES, `BARS_SMOKE_ONLY: no device is called ${only}`);
  const steps = process.env.BARS_SMOKE_STEPS?.split(",");
  for (const name of only ? [only] : Object.keys(DEVICES)) {
    const me = await person(name);
    try {
      const all = [
        arrive,
        lightForAMoment,
        putAway,
        readOn,
        useThem,
        manyTabs,
        moveIt,
        loseIt,
        inPictures,
        show,
        pressTheLast,
        withCards,
        menusInPlace,
        inTheBar,
      ];
      for (const step of all) {
        if (steps && !steps.includes(step.name)) continue;
        await step(me);
        console.log(`ok  ${name}: ${step.name}`);
      }
      assert.deepEqual(me.errors, []);
    } catch (error) {
      await me.shot("failure").catch(() => {});
      throw error;
    }
    await me.page.context().close();
    if (steps && !steps.includes("byTheDevice")) continue;
    await byTheDevice(name);
    console.log(`ok  ${name}: byTheDevice`);
  }
} catch (error) {
  console.error(error, gateway.logs().slice(-2_000));
  process.exitCode = 1;
} finally {
  await browser.close();
  await gateway.stop();
  await link.stop();
  site.closeAllConnections();
  site.close();
  clearTimeout(timer);
}
