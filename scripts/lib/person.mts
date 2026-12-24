// Somebody in the workbench of a gateway of its own (e2e-gateway.mts), for the smokes in which a
// site asks and a person answers: what they do and see there, and in the site it shows.
import { randomUUID } from "node:crypto";
import type { Browser, BrowserContextOptions, Locator } from "playwright";
import type { Down } from "../../packages/protocol/src/index";
import { waitFor } from "./wait.mts";

export async function person(
  gateway: { origin: string },
  browser: Browser,
  owner: string,
  options: BrowserContextOptions = {},
) {
  const headers = { "x-mirror-e2e-owner": owner };
  // A browser that just died may still be in the way of the next one.
  const { sid } = await waitFor(
    `a session for ${owner}`,
    async () => {
      const answer = await fetch(`${gateway.origin}/api/client/session`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ clientKey: randomUUID(), account: "default" }),
      });
      if (!answer.ok) throw new Error(await answer.text());
      return (await answer.json()) as { sid: string };
    },
    { timeoutMs: 60_000, pollMs: 500 },
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    extraHTTPHeaders: headers,
    ...options,
  });
  context.setDefaultTimeout(30_000);
  // Who a person is; a WebSocket sends no extra headers.
  await context.addInitScript((name) => {
    if (window !== top) return;
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const address = new URL(url, location.href);
        address.searchParams.set("e2e-owner", name);
        super(address, protocols);
      }
    };
  }, owner);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`${owner}: ${error.message}`));
  /** What the gateway told this workbench, but for the binary messages. */
  const heard: Down[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      // Not a picture, nor a piece of a large message.
      if (typeof payload === "string" && payload.startsWith("{"))
        heard.push(JSON.parse(payload) as Down);
    }),
  );
  const remote = page.frameLocator("#mirror-host iframe >> visible=true");
  return {
    sid,
    page,
    /** The site, as the workbench shows it. */
    remote,
    heard,
    /** What went wrong in the workbench's own page. */
    errors,
    press: (target: Locator) => (options.hasTouch ? target.tap() : target.click()),
    reads: (text: string) => remote.getByText(text, { exact: true }).waitFor(),
    async visit() {
      await page.goto(`${gateway.origin}/?sid=${sid}`);
      await page.locator('#mirror-host[data-input-ready="true"]').waitFor();
    },
    leave: () => context.close(),
  };
}
