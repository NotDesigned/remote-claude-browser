// The site to test on (fixtures/chat-sim, whose index.html says what it is): served, its styles from another host,
// and opened in the viewer by somebody who types on a phone or a computer.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname } from "node:path";
import { devices, type CDPSession } from "playwright";
import type { E2EGateway } from "./e2e-gateway.mts";
import type { SlowLinkConfig } from "./slow-link.mts";
import { openViewer } from "./viewer-page.mts";
import { delay, waitFor } from "./wait.mts";

const FILES = new URL("../fixtures/chat-sim/", import.meta.url);
const EDITOR = "prosemirror-composer.js";
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };

/** The device that a person types on; the page finds out by itself. */
export type Device = "phone" | "computer";
export type SimPage = "/chat" | `/chat/${string}` | "/code" | `/code/${string}`;
/** What the address may say; index.html has the meanings. */
export interface SimParams {
  lang?: "zh";
  messages?: number;
  wrapped?: 1;
  speed?: number;
  think?: number;
  trip?: number;
  work?: number;
  clear?: number;
  mount?: number;
  refuse?: 1;
  focus?: 0 | 1;
  layout?: "class" | "eased" | "move";
}

export async function startChatSim(port = 0) {
  const server = createServer(async ({ url }, response) => {
    const { pathname } = new URL(url ?? "/", "http://sim.test");
    const isPage = /^\/(chat|code)(\/|$)/.test(pathname);
    const name = isPage ? "index.html" : pathname.slice(1);
    if (!/^[\w-]+\.(js|css|html)$/.test(name)) return void response.writeHead(404).end();
    const text = await readFile(new URL(name === EDITOR ? `../${EDITOR}` : name, FILES), "utf8");
    response
      .writeHead(200, {
        "content-type": `${TYPES[extname(name) as keyof typeof TYPES]}; charset=utf-8`,
        "access-control-allow-origin": "*",
      })
      .end(text.replace("{styles}", styles));
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const { port: at } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${at}`;
  const styles = `http://localhost:${at}`;
  return {
    address: (page: SimPage, params: SimParams = {}) => {
      const said = Object.entries(params).map(([name, value]) => [name, String(value)]);
      return `${origin}${page}${said.length ? `?${new URLSearchParams(said)}` : ""}`;
    },
    close: () => void server.close(),
  };
}

/** A computer's window that shows a coding conversation as wide as it was recorded. */
const WINDOW = { width: 1280, height: 860 };
const { defaultBrowserType: _, ...PHONE } = devices["Pixel 7"]!;

/** Opens an address of the site in a viewer of its own, `owner`'s; `picture`: and looks at its picture. */
export async function openSim(
  address: string,
  options: {
    gateway: E2EGateway;
    device: Device;
    owner: string;
    link: SlowLinkConfig;
    picture?: boolean;
  },
) {
  const { gateway, device, owner, link, picture = false } = options;
  const phone = device === "phone";
  const context = phone ? PHONE : { viewport: WINDOW };
  const viewer = await openViewer({ gateway, owner, link, context });
  const [tab] = await waitFor(
    "the session's tab",
    async () => {
      const tabs = await viewer.tabs();
      return tabs.length > 0 ? tabs : undefined;
    },
    { timeoutMs: 20_000, pollMs: 50 },
  );
  const remote = (expression: string) => viewer.remote(tab!, expression);
  /** Goes where this leads, until the site is there, and its copy in place of the one that was. */
  const load = async (go: () => Promise<unknown>) => {
    const copy = viewer.mirror.locator("html");
    if (!picture) await copy.evaluate((root) => void (root.dataset.was = ""));
    await remote("void (window.isBefore = true)");
    await go();
    const isThere = async () => (await remote("!window.isBefore && !!window.sim")) || undefined;
    await waitFor("the site", isThere, { timeoutMs: 20_000, pollMs: 50 });
    // Nobody presses in a page before they see it: a press goes to the field that is seen, of the page before.
    if (picture) return await delay(link.rttMs + 100);
    await viewer.mirror.locator("html:not([data-was]) #composer").waitFor({ timeout: 20_000 });
    await viewer.shows((await remote("document.documentElement.dataset.page")) as string);
  };
  const visit = (address: string) =>
    load(() => remote(`void (location.href = ${JSON.stringify(address)})`));
  const { keyboard } = viewer.page;
  const canvas = viewer.page.locator("canvas.px-canvas").first();
  if (picture) {
    await viewer.shows((await remote("document.documentElement.dataset.page")) as string);
    // On a phone it is in a menu.
    await viewer.page.locator('[data-view-mode="px"]').first().dispatchEvent("click");
    await canvas.waitFor({ timeout: 20_000 });
  } else await viewer.mirror.locator("#composer").waitFor({ timeout: 60_000 });
  await visit(address);
  /** Where something of the page is on the person's screen. */
  const boxOf = async (selector: string) => {
    if (!picture) return (await viewer.mirror.locator(selector).boundingBox())!;
    const shown = (await canvas.boundingBox())!;
    const [x, y, width, height, scale] = (await remote(
      `(({ x, y, width, height }) => [x, y, width, height, ${shown.width} / innerWidth])(document.querySelector("${selector}").getBoundingClientRect())`,
    )) as [number, number, number, number, number];
    return {
      x: shown.x + x * scale,
      y: shown.y + y * scale,
      width: width * scale,
      height: height * scale,
    };
  };
  /** Where a person presses: in the middle of what is in sight of it. */
  const press = async (selector: string) => {
    const { x, y, width, height } = await boxOf(selector);
    const [atX, atY] = [x + width / 2, y + height / 2];
    await (phone ? viewer.page.touchscreen.tap(atX, atY) : viewer.page.mouse.click(atX, atY));
  };
  const hasKeyboard = () =>
    viewer.page.evaluate(() => {
      let at = document.activeElement;
      while (at?.tagName === "IFRAME")
        at = (at as HTMLIFrameElement).contentDocument?.activeElement ?? null;
      return at?.matches("input, textarea, [contenteditable]") === true;
    });
  let cdp: CDPSession | undefined;
  return {
    viewer,
    keyboard,
    phone,
    /** The value of an expression in the page. */
    remote,
    visit,
    /** What this does brings the page anew. */
    load,
    /** By the button for it. */
    reload: () =>
      load(() => viewer.page.getByLabel("Reload", { exact: true }).dispatchEvent("click")),
    press,
    /** Into the field, whose text may be higher than the box that it scrolls in. */
    toField: () => press(".window"),
    async type(text: string, paceMs = 70) {
      for (const letter of text) {
        // A phone's keyboard names no keys, and closes where no field has the focus.
        if (!phone) await keyboard.type(letter);
        else if (await hasKeyboard()) await keyboard.insertText(letter);
        await delay(paceMs);
      }
    },
    /** The letters of a word that an input method composes, and the word that is picked for them, if any. */
    async compose(letters: string, word?: string, paceMs = 70) {
      cdp ??= await viewer.page.context().newCDPSession(viewer.page);
      for (let end = 1; end <= letters.length; end++) {
        const placeholder = { key: "Process", code: "KeyA", windowsVirtualKeyCode: 229 };
        if (!phone)
          await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...placeholder });
        const text = letters.slice(0, end);
        await cdp.send("Input.imeSetComposition", { text, selectionStart: end, selectionEnd: end });
        await delay(paceMs);
      }
      if (word !== undefined) await cdp.send("Input.insertText", { text: word });
    },
    /** Another line; which key makes one, the device says. */
    breakLine: () => keyboard.press(phone ? "Enter" : "Shift+Enter"),
    /** Which way a message is sent, the device says, or that it is by the button. */
    async send(isPressed = phone) {
      const isThere = async () =>
        picture
          ? await remote(`document.querySelector("#send:enabled") !== null`)
          : (await viewer.mirror.locator("#send:enabled").count()) > 0;
      const soon = { timeoutMs: 5_000, pollMs: 20 };
      await waitFor("the button to send", async () => (await isThere()) || undefined, soon);
      // Nobody presses it in the frame in which it comes.
      await delay(150);
      await (isPressed ? press("#send") : keyboard.press("Enter"));
    },
  };
}
export type Sim = Awaited<ReturnType<typeof openSim>>;
