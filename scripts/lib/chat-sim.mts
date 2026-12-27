// The site to test on (fixtures/chat-sim, whose index.html says what it is): served, its styles from another host,
// and opened in the viewer by somebody who types on a phone or a computer.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname } from "node:path";
import { devices } from "playwright";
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
  messages?: number;
  speed?: number;
  think?: number;
  trip?: number;
  work?: number;
  clear?: number;
  focus?: 0 | 1;
  layout?: "class" | "move";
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

/** Opens an address of the site in a viewer of its own, `owner`'s. */
export async function openSim(
  address: string,
  options: { gateway: E2EGateway; device: Device; owner: string; link: SlowLinkConfig },
) {
  const { gateway, device, owner, link } = options;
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
  const { pathname } = new URL(address);
  await remote(`void (location.href = ${JSON.stringify(address)})`);
  const isThere = `location.pathname === "${pathname}" && window.sim !== undefined`;
  await waitFor("the site", async () => (await remote(isThere)) || undefined, {
    timeoutMs: 20_000,
    pollMs: 50,
  });
  await viewer.shows((await remote("document.documentElement.dataset.page")) as string);
  const { keyboard } = viewer.page;
  const field = viewer.mirror.locator("#composer");
  const press = (selector: string) => {
    const at = viewer.mirror.locator(selector);
    return phone ? at.tap() : at.click();
  };
  return {
    viewer,
    keyboard,
    /** The composer's field in the copy. */
    field,
    phone,
    /** The value of an expression in the page. */
    remote,
    press,
    async type(text: string, paceMs = 70) {
      for (const letter of text) {
        // A phone's keyboard names no keys.
        await (phone ? keyboard.insertText(letter) : keyboard.type(letter));
        await delay(paceMs);
      }
    },
    /** Another line; which key makes one, the device says. */
    breakLine: () => keyboard.press(phone ? "Enter" : "Shift+Enter"),
    send: () => (phone ? press("#send") : keyboard.press("Enter")),
  };
}
export type Sim = Awaited<ReturnType<typeof openSim>>;
