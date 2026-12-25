// The connection between a page and the gateway: a real viewer that is really hidden, loses its link
// for a moment or for good, and outlives a gateway. What a person sees and does meanwhile is what is
// checked, and what the gateway's log says of it.
//   pnpm test:connection
//   pnpm test:connection --rtt 40 --loss 0.02 --only hidden,brief --rounds 5
// From about 300 ms, a new connection can take longer than the 2 s a loss goes unnoticed: `brief`
// fails there.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import type { AccountList, BrowserSession } from "../packages/protocol/src/index";
import { ScratchDirectory } from "../packages/gateway/src/browser/scratch-directory.test-util";
import { launchBrowser } from "./lib/chrome.mjs";
import { startE2EGateway, type E2EGateway } from "./lib/e2e-gateway.mts";
import { pageVisibility } from "./lib/page-visibility.mts";
import { person } from "./lib/person.mts";
import { describeLink } from "./lib/slow-link.mts";
import { openViewer } from "./lib/viewer-page.mts";
import { delay, waitFor, watchdog } from "./lib/wait.mts";

const { values: args } = parseArgs({
  options: {
    rtt: { type: "string", default: "130" },
    loss: { type: "string", default: "0" },
    rounds: { type: "string", default: "2" },
    only: { type: "string", default: "" },
  },
});
const rtt = Number(args.rtt);
const only = args.only.split(",").filter(Boolean);
const timer = watchdog(600_000);
const OWNER = "connection-smoke";

const fixture = createServer((_, response) => {
  response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
<html data-page="chat"><meta charset="utf-8"><title>chat</title>
<style>body{margin:0;font:15px sans-serif}#bar{position:fixed;top:0;background:#fff}
#thread{margin-top:60px}p{height:40px;margin:0}</style>
<div id="bar"><b id="mark">0</b> <button id="press" onclick="presses++">press</button>
<input id="field"></div><div id="thread"></div><div id="bulk"></div>
<div id="missed"></div><script>
let presses = 0, tokens = 0;
// Text that hardly compresses: of 1000 KB, some 650 go over the link.
const bulk = (id, kilobytes) => document.getElementById(id).replaceChildren(
  ...Array.from({ length: kilobytes }, () => {
    const p = document.createElement("p");
    while (p.textContent.length < 1_000) p.textContent += Math.random().toString(36).slice(2) + " ";
    return p;
  }));
const thread = document.getElementById("thread");
const add = (text) => { const p = document.createElement("p"); p.textContent = text; thread.append(p); };
for (let i = 0; i < 300; i++) add("turn " + i);
const stream = (count) => { while (count--) add("token " + ++tokens) };
</script>`);
});
await new Promise<void>((done) => fixture.listen(0, "127.0.0.1", done));
const settings = {
  scratch: await ScratchDirectory.make("connection-smoke"),
  password: "connection-smoke-only",
  env: { MIRROR_START_URL: `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/` },
  // The build, as tsx in front of the source would have the gateway asked to stop twice.
  command: ["exec", "node", "packages/gateway/dist/main.mjs"],
  logLimit: 200_000,
};
let gateway: E2EGateway = await startE2EGateway(settings);
await gateway.ready(60_000);
const link = {
  rttMs: rtt,
  jitterMs: rtt / 10,
  stallRate: 0,
  lossRate: Number(args.loss),
  handshakes: 2,
};
const viewer = await openViewer({
  gateway,
  link,
  owner: OWNER,
  context: { viewport: { width: 1200, height: 800 } },
});
const { page, mirror, remote } = viewer;
const visibility = await pageVisibility(page);
await viewer.shows("chat");
const tabOf = async () => (await viewer.tabs())[0]!;
let tab = await tabOf();
const lines = () =>
  gateway
    .logs()
    .split("\n")
    .filter((line) => line.startsWith("viewer: "));

interface Watched {
  /** Every change of what a person sees of the connection, with when. */
  seen: [number, string][];
  /** What the bar said meanwhile. */
  said: Set<string>;
  opened: number;
  bytes: number;
}
type Viewer = Window & { watched: Watched; __name: unknown };
await page.evaluate("globalThis.__name = (f) => f");
await page.evaluate(() => {
  const view = window as unknown as Viewer;
  const watched: Watched = { seen: [], said: new Set(), opened: 0, bytes: 0 };
  view.watched = watched;
  const count = ({ data }: MessageEvent) =>
    (watched.bytes += typeof data === "string" ? data.length : (data as ArrayBuffer).byteLength);
  (window as unknown as { socket: WebSocket }).socket.addEventListener("message", count);
  const Native = WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      watched.opened += 1;
      this.addEventListener("message", count);
    }
  };
  setInterval(() => {
    const status = document.querySelector<HTMLElement>("#shell-status")!;
    const host = document.querySelector<HTMLElement>("#mirror-host")!;
    const shows = [
      status.dataset.tone,
      host.inert ? "inert" : "usable",
      host.querySelector(".mirror-stage:not([data-parked]) iframe") ? "page" : "no page",
    ].join(" ");
    if (watched.seen.at(-1)?.[1] !== shows) watched.seen.push([performance.now(), shows]);
    watched.said.add(status.title.split("：")[0]!);
  }, 5);
});
/** What changed for a person during `act`, and the sockets it took. */
const watch = async (act: () => Promise<unknown>) => {
  const before = await page.evaluate(() => {
    const { watched } = window as unknown as Viewer;
    watched.seen.splice(0, watched.seen.length - 1);
    watched.said.clear();
    return { opened: watched.opened, bytes: watched.bytes };
  });
  await act();
  const after = await page.evaluate(() => {
    const { watched } = window as unknown as Viewer;
    return { ...watched, said: [...watched.said] };
  });
  return {
    seen: after.seen.map(([, shows]) => shows),
    said: after.said,
    opened: after.opened - before.opened,
    bytes: after.bytes - before.bytes,
  };
};
const until = <T,>(what: string, read: () => Promise<T | undefined | false>, timeoutMs = 20_000) =>
  waitFor(what, async () => (await read()) || undefined, { timeoutMs, pollMs: 20 });
let marks = 0;
/** Changes the remote page, and says when the replay shows it. */
const change = async (target = tab) => {
  const mark = String(++marks);
  await remote(target, `mark.textContent = "${mark}"`);
  return () =>
    until(
      `the replay to show ${mark}`,
      async () => (await mirror.locator("#mark").textContent()) === mark,
    );
};
const connected = () =>
  until("a connection", () =>
    page.evaluate(() => (window as unknown as { socket: WebSocket }).socket.readyState === 1),
  );
const settledOn = async (target: string) => {
  await (
    await change(target)
  )();
  await viewer.shows("chat");
  await delay(3 * rtt + 100);
};
const settled = () => settledOn(tab);
/** Does `act` on a link that carries only so much; the page then has its first one again. */
const onSlowLink = async <T,>(bytesPerMs: number, act: () => Promise<T>): Promise<T> => {
  const relink = async (config: typeof link & { bytesPerMs?: number }) => {
    viewer.link.config = config;
    viewer.link.drop();
    await settled();
    // Until the page has measured the round trip, and so waits least for an answer.
    await delay(6_000);
  };
  await relink({ ...link, bytesPerMs });
  try {
    return await act();
  } finally {
    await remote(tab, `bulk("bulk", 0), bulk("missed", 0)`);
    await relink(link);
  }
};
const press = () => mirror.locator("#press").click();
const pressed = async (count: number) =>
  until(`${count} presses`, async () => (await remote(tab, "presses")) === count);

const scenes: Record<string, () => Promise<string>> = {
  /** Another window in front for a while: the page is as it was, and usable at once. */
  async hidden() {
    const presses = (await remote(tab, "presses")) as number;
    await visibility.hide();
    // The gateway knows, also when a packet of it was lost.
    await delay(3 * rtt + 600);
    const away = await watch(async () => {
      for (let turn = 0; turn < 10; turn++) await remote(tab, "stream(20)");
      await delay(4_000);
    });
    assert.equal(away.opened, 0);
    assert(away.bytes < 1_000, `${away.bytes} bytes were sent to a hidden page`);
    const shown = await change();
    let fresh = 0;
    const back = await watch(async () => {
      await visibility.show();
      const at = performance.now();
      await press();
      await shown();
      fresh = performance.now() - at;
    });
    assert.deepEqual([back.seen, back.opened], [["ok usable page"], 0]);
    await pressed(presses + 1);
    return `the page as it is now after ${Math.round(fresh)} ms`;
  },
  /** The link breaks and is back: nobody notices, and what was done meanwhile is done. */
  async brief() {
    // One that has not held yet is not tried again at once.
    await delay(3_000);
    const presses = (await remote(tab, "presses")) as number;
    const field = mirror.locator("#field");
    await field.click();
    await page.keyboard.type("ab");
    await until("the text", async () => (await remote(tab, "field.value.endsWith('ab')")) === true);
    await delay(2 * rtt + 200);
    const text = (await remote(tab, "field.value")) as string;
    const cut = await watch(async () => {
      viewer.link.drop(300);
      await delay(50);
      await page.keyboard.type("cd");
      await mirror.locator("html").evaluate((root) => void (root.scrollTop = 900));
      await press();
      await connected();
      await (
        await change()
      )();
      await pressed(presses + 1);
    });
    assert.deepEqual(cut.seen, ["ok usable page"], "a short loss was seen");
    await until("the text", async () => (await remote(tab, "field.value")) === `${text}cd`);
    await until("the scroll", async () => (await remote(tab, "Math.round(scrollY)")) === 900);
    await remote(tab, "scrollTo(0, 0)");
    return `${cut.opened} tries`;
  },
  /** The same just after a click on another tab, whose page has not agreed its size yet. */
  async switching() {
    const strip = (at: number) =>
      page.evaluate((n) => document.querySelectorAll<HTMLElement>(".tab-activate")[n]!.click(), at);
    await viewer.send({ t: "nav", tab, action: "newtab", url: settings.env.MIRROR_START_URL });
    await until("a second tab", async () => (await viewer.tabs()).length === 2);
    const second = (await viewer.tabs())[1]!;
    await until("its page", async () => (await remote(second, "typeof bulk")) === "function");
    await settledOn(second);
    await strip(0);
    await settledOn(tab);
    // Only the tab in view is agreed on again with a new connection.
    viewer.link.drop(300);
    await settledOn(tab);
    await delay(3_000);
    const cut = await watch(async () => {
      await strip(1);
      await delay(20);
      viewer.link.drop(300);
      await settledOn(second);
    });
    assert.equal(cut.seen.at(-1), "ok usable page");
    assert(!cut.said.includes("重新连接中"), cut.said.join(", "));
    await strip(0);
    await settledOn(tab);
    await viewer.send({ t: "nav", tab: second, action: "close" });
    return cut.said.join(", ");
  },
  /** A loss that lasts is said, and what was pressed then is not done later. */
  async lasting() {
    const presses = (await remote(tab, "presses")) as number;
    const cut = await watch(async () => {
      viewer.link.drop(4_000);
      await delay(100);
      await press();
      await delay(3_000);
      const status = await page.locator("#shell-status").getAttribute("title");
      assert.match(status ?? "", /^重新连接中/);
      await connected();
      await (
        await change()
      )();
    });
    assert.deepEqual(cut.seen, ["ok usable page", "busy inert page", "ok usable page"]);
    await delay(3 * rtt + 200);
    assert.equal(await remote(tab, "presses"), presses, "a press was done long after it was made");
    const [said] = lines()
      .filter((line) => line.includes("back after"))
      .slice(-1);
    assert.match(said ?? "", /back after [\d.]+ s, \d+ tries, lost by: code-1006$/);
    return said!;
  },
  /** The link goes silent, as when a phone changes networks: whoever acts finds out soon. */
  async silent() {
    viewer.link.mute();
    await delay(4_500);
    const opened = await page.evaluate(() => (window as unknown as Viewer).watched.opened);
    let took = 0;
    const cut = await watch(async () => {
      const at = performance.now();
      await press();
      await until("a new connection", () =>
        page.evaluate((before) => (window as unknown as Viewer).watched.opened > before, opened),
      );
      await connected();
      took = performance.now() - at;
    });
    assert.deepEqual(cut.seen, ["ok usable page"], "a silent link was seen");
    const [said] = lines()
      .filter((line) => line.includes("back after"))
      .slice(-1);
    assert.match(said ?? "", /lost by: unanswered$/);
    return `a new connection ${Math.round(took)} ms after a press`;
  },
  /** A large change on a slow link is no lost link, for whoever waits or presses meanwhile. */
  heavy: () =>
    onSlowLink(125, async () => {
      const presses = (await remote(tab, "presses")) as number;
      let took = 0;
      let made = 0;
      const cut = await watch(async () => {
        const at = performance.now();
        await remote(tab, `bulk("bulk", 1_500)`);
        const shown = (await change())().then(() => (took = performance.now() - at));
        await delay(5_000);
        while (took === 0) {
          await press();
          made += 1;
          await Promise.race([delay(1_500), shown]);
        }
        await shown;
      });
      assert.deepEqual([cut.seen, cut.opened], [["ok usable page"], 0], "a large change was cut");
      await pressed(presses + made);
      return `shown after ${Math.round(took)} ms, with ${made} presses meanwhile`;
    }),
  /** Shown again on a slow link: what was missed comes, however long it takes, and no more. */
  async slowReturn() {
    await remote(tab, `bulk("bulk", 1_000)`);
    return onSlowLink(125, async () => {
      await visibility.hide();
      await delay(3 * rtt + 600);
      await remote(tab, `bulk("missed", 1_000)`);
      const shown = await change();
      let took = 0;
      const back = await watch(async () => {
        const at = performance.now();
        await visibility.show();
        await shown();
        took = performance.now() - at;
        await delay(1_000);
      });
      assert.deepEqual([back.seen, back.opened], [["ok usable page"], 0]);
      assert(back.bytes < 1_500_000, `${back.bytes} bytes for a change of a million`);
      return `the page as it is now after ${Math.round(took)} ms`;
    });
  },
  /** Hidden counts as offline: the session goes to sleep all the same, and wakes when shown. */
  async asleep() {
    const slept = () =>
      lines().filter((line) => line.includes("went to sleep or moved, hidden for")).length;
    const before = slept();
    await visibility.hide();
    await delay(3 * rtt + 600);
    const response = await fetch(`${gateway.origin}/__e2e/advance-idle`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mirror-e2e-owner": OWNER },
      body: JSON.stringify({ milliseconds: 61_000 }),
    });
    assert(response.ok, await response.text());
    await until("the hidden session to sleep", async () => slept() > before);
    // The page hears it a trip later.
    await delay(rtt + 200);
    const at = performance.now();
    const waking = await watch(async () => {
      await visibility.show();
      const status = await page.locator("#shell-status").getAttribute("title");
      assert.match(status ?? "", /^唤醒中/, "a page that is gone was shown as one to use");
      await connected();
    });
    assert(!waking.seen[0]!.includes("usable"), waking.seen.join(", "));
    tab = await tabOf();
    const shown = await change();
    await shown();
    await viewer.shows("chat");
    return `awake and usable after ${Math.round(performance.now() - at)} ms`;
  },
  /** The session is gone, or its configuration is: the page asks which one to open. */
  async gone() {
    const owner = "connection-smoke-gone";
    const ask = async (path: string, body?: object) => {
      const answer = await fetch(gateway.origin + path, {
        method: body ? "POST" : "GET",
        headers: { "x-mirror-e2e-owner": owner, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert(answer.ok, await answer.clone().text());
      return answer.json();
    };
    const sessions = async () =>
      ((await ask("/api/me/sessions")) as { sessions: BrowserSession[] }).sessions
        .filter(({ currentDevice }) => currentDevice)
        .map(({ profileName }) => profileName);
    const browser = await launchBrowser();
    try {
      await ask("/api/accounts", { name: "Work" });
      const { page } = await person(gateway, browser, owner);
      const context = page.context();
      // Without a runtime there are no exits, and a card without one does not open.
      await context.route(
        (url) => url.pathname === "/api/accounts",
        async (route) => {
          const response = await route.fetch();
          const list = (await response.json()) as AccountList;
          for (const account of list.accounts)
            Object.assign(account, { proxyId: "exit", proxyName: "exit" });
          await route.fulfill({ response, json: list });
        },
      );
      const picker = (of: typeof page) => of.getByRole("heading", { name: "选择浏览器配置" });
      const usable = (of: typeof page) => of.locator('#mirror-host[data-input-ready="true"]');
      const openWork = async (of: typeof page) => {
        await picker(of).waitFor();
        await of.locator("button.profile-card", { hasText: "Work" }).click();
        await usable(of).waitFor();
      };
      await page.goto(gateway.origin);
      await openWork(page);
      const address = page.url();
      await page.goto("about:blank");
      await until("the session to be cleaned up", async () => {
        await ask("/__e2e/advance-idle", { milliseconds: 24 * 60 * 60 * 1000 });
        return (await sessions()).length === 0;
      });
      await page.goto(address);
      await Promise.race([picker(page).waitFor(), usable(page).waitFor()]);
      assert.deepEqual(await sessions(), [], "a configuration was opened that nobody chose");
      await page.reload();

      await openWork(page);
      const beside = await context.newPage();
      await beside.goto(gateway.origin);
      await openWork(beside);
      await page.getByRole("button", { name: "菜单", exact: true }).click();
      await page.getByRole("button", { name: "浏览器配置", exact: true }).click();
      await page.getByRole("button", { name: "管理「Work」", exact: true }).click();
      await page.getByRole("button", { name: "删除「Work」", exact: true }).click();
      await page.getByRole("button", { name: "删除配置", exact: true }).click();
      await page.waitForURL("**/?new=1");
      for (const each of [page, beside]) {
        await picker(each).waitFor();
        assert.equal(await each.getByText("Work", { exact: true }).count(), 0);
      }
      assert.deepEqual(await sessions(), [], "a configuration was opened that nobody chose");
      return "both times the picker";
    } finally {
      await browser.close();
    }
  },
  /** The gateway is updated: said as such, and the page is back soon after it is. */
  async restart() {
    const { port } = new URL(gateway.origin);
    const stopped = performance.now();
    await gateway.end();
    assert.match(gateway.logs(), /^viewer: .* the gateway stops/m);
    await until("the restart to be said", async () =>
      ((await page.locator("#shell-status").getAttribute("title")) ?? "").startsWith(
        "服务器重启中",
      ),
    );
    await delay(Math.max(0, 15_000 - (performance.now() - stopped)));
    gateway = await startE2EGateway({ ...settings, port: Number(port) });
    await gateway.ready(60_000, 10);
    const ready = performance.now();
    await connected();
    const took = performance.now() - ready;
    await viewer.shows("chat");
    const usable = performance.now() - ready;
    tab = await tabOf();
    // Its first connection also waits for the browser and the page.
    return `connected ${Math.round(took)} ms, usable ${Math.round(usable)} ms after the gateway was`;
  },
};

console.log(`connection: ${describeLink(link)}, ${args.rounds} rounds of each`);
try {
  for (const [name, scene] of Object.entries(scenes)) {
    if (only.length > 0 && !only.includes(name)) continue;
    for (let round = 0; round < Number(args.rounds); round++) {
      await settled();
      console.log(`connection ${name}: ${await scene()}`);
    }
  }
} catch (error) {
  console.error(gateway.logs().split("\n").slice(-30).join("\n"));
  throw error;
} finally {
  clearTimeout(timer);
  await viewer.close();
  await gateway.stop();
  fixture.close();
}
