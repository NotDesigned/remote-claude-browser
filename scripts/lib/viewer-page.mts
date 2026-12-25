// The real viewer, in a Chromium of its own, on a real gateway (e2e-gateway.mts) through a slow link
// (slow-link.mts): for the smokes that type into it as a person does and read the remote page.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type BrowserContextOptions, type FrameLocator, type Page } from "playwright";
import { chromePath } from "./chrome.mjs";
import type { E2EGateway } from "./e2e-gateway.mts";
import { slowProxy, type SlowLinkConfig, type SlowProxy } from "./slow-link.mts";
import { delay } from "./wait.mts";

export interface ViewerPage {
  page: Page;
  /** The link between the viewer and the gateway. */
  link: SlowProxy;
  /** The replay in view. */
  mirror: FrameLocator;
  /** The session's tabs, in the strip's order. */
  tabs(): Promise<string[]>;
  /** The value of an expression in a tab's remote page. */
  remote(tab: string, expression: string): Promise<unknown>;
  /** Sends one message on the viewer's own WebSocket. */
  send(message: object): Promise<void>;
  /** Until the replay shows the page named by its root's data-page, and takes input. */
  shows(name: string): Promise<void>;
  /** Cuts every connection for `ms`, as a phone that leaves its network; then it has it again. */
  drop(ms: number): Promise<void>;
  close(): Promise<void>;
}

/** Opens a session of its own for `owner`, with the viewer's inputlab on. */
export async function openViewer(options: {
  gateway: E2EGateway;
  link: SlowLinkConfig;
  owner: string;
  context: BrowserContextOptions;
  /** Opens in picture mode, and stays in it from page to page. */
  picture?: boolean;
}): Promise<ViewerPage> {
  const { gateway, owner } = options;
  const headers = { "x-mirror-e2e-owner": owner };
  const { host, port } = new URL(gateway.origin);
  const proxy = await slowProxy(Number(port), options.link);
  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    args: [
      `--host-resolver-rules=MAP ${host} 127.0.0.1:${proxy.port}`,
      // Without a graphics card the picture is drawn faster by the processor itself.
      ...(options.picture ? ["--disable-accelerated-2d-canvas"] : []),
    ],
  });
  const context = await browser.newContext({ ...options.context, extraHTTPHeaders: headers });
  await context.addInitScript(`if (window === top) {
  const Native = WebSocket;
  window.WebSocket = class extends Native {
    constructor(url, protocols) {
      const address = new URL(url, location.href);
      address.searchParams.set("e2e-owner", "${owner}");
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
  const mode = options.picture ? "&mode=px" : "";
  await page.goto(`${gateway.origin}/?sid=${sid}&e2e-owner=${owner}&inputlab=1${mode}`);
  return {
    page,
    link: proxy,
    mirror: page.frameLocator("#mirror-host .mirror-stage:not([data-parked]) iframe"),
    async tabs() {
      const state = await fetch(`${gateway.origin}/__e2e/state?sid=${sid}`, { headers });
      return ((await state.json()) as { tabs: { tab: string }[] }).tabs.map(({ tab }) => tab);
    },
    async remote(tab, expression) {
      const response = await fetch(`${gateway.origin}/__e2e/evaluate`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ sid, tab, expression }),
      });
      assert(response.ok, await response.clone().text());
      return ((await response.json()) as { value: unknown }).value;
    },
    send: (message) =>
      page.evaluate((text) => (window as any).socket.send(text), JSON.stringify(message)),
    async shows(name) {
      await page.waitForFunction(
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
    },
    async drop(ms) {
      proxy.drop(ms);
      await delay(ms);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    },
    async close() {
      await browser.close();
      await proxy.stop();
    },
  };
}
