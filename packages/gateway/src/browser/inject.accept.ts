/**
 * Live acceptance for injection: once per hard navigation, and a page is recorded from its first
 * paint on, whatever it goes on loading.
 *
 * Run from the repository root:
 *   pnpm -F @mirror/gateway exec tsx src/browser/inject.accept.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { EventType, type AgentMsg } from "@mirror/protocol";

import type { TargetRef } from "../types";
import { createAgentLink } from "./agentlink";
import { launchBrowser } from "./launch";
import { ownDisplay } from "./own-display.test-util";

const TIMEOUT_MS = 20_000;

async function waitFor(
  description: string,
  predicate: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function fixtureServer(): Server {
  return createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
    // Asked for, and never answered.
    if (path === "/never.png" || path === "/never.css") return;
    response.setHeader("Cache-Control", "no-store");
    if (path === "/slow.css" || path === "/imported.css") {
      response.setHeader("Content-Type", "text/css");
      const color = path === "/slow.css" ? "rgb(1, 2, 3)" : "rgb(4, 5, 6)";
      setTimeout(() => response.end(`main { color: ${color} }`), path === "/slow.css" ? 300 : 500);
      return;
    }
    if (path === "/slower.js") {
      response.setHeader("Content-Type", "text/javascript");
      const source = `document.body.dataset.script = "ran";
        document.fonts.add(new FontFace("Late", "url(/late.woff2)"));`;
      setTimeout(() => response.end(source), 900);
      return;
    }
    if (path === "/loading") {
      response.end(`<!doctype html><link rel="stylesheet" href="/slow.css"><link rel="stylesheet" href="/loading-none.css" media="print">
        <style>@import url("/imported.css");</style>
        <main>in use long before it has loaded</main><img src="/never.png">
        <script type="module" src="/slower.js"></script>`);
      return;
    }
    if (path === "/hanging") {
      response.end(`<!doctype html><script>
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = "/never.css";
          document.head.append(link);
        </script><main>painted without it</main>`);
      return;
    }
    response.end(`<!doctype html>
      <html><head><title>${path}</title></head>
      <body><main data-page="${path}">hard navigation ${path}</main>
      <script>setTimeout(() => document.body.dataset.ready = ${JSON.stringify(path)}, 0)</script>
      </body></html>`);
  });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function nextDocument(
  iterator: AsyncIterator<AgentMsg>,
  expectedUrl: string,
  currentDoc: { value?: number },
): Promise<{ docId: number; rrwebEvents: number }> {
  const deadline = Date.now() + TIMEOUT_MS;
  let matchedDocId: number | undefined;
  let rrwebEvents = 0;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out waiting for ${expectedUrl}`)),
        remaining,
      );
    });
    const result = await Promise.race([iterator.next(), timeout]).finally(() =>
      clearTimeout(timer),
    );
    assert(!result.done, `target detached while waiting for ${expectedUrl}`);
    const msg = result.value;
    if (msg.kind === "hello") {
      currentDoc.value = msg.docId;
      if (msg.url === expectedUrl) matchedDocId = msg.docId;
      continue;
    }
    if (msg.kind !== "rrweb") continue;
    assert.equal(msg.docId, currentDoc.value, `stale docId ${msg.docId} passed downstream`);
    if (msg.docId === matchedDocId && ++rrwebEvents >= 2) {
      return { docId: matchedDocId, rrwebEvents };
    }
  }
  throw new Error(`Timed out waiting for events from ${expectedUrl}`);
}

/** The messages up to the first whose text `wanted` accepts. */
async function messagesUntil(
  iterator: AsyncIterator<AgentMsg>,
  what: string,
  wanted: (text: string) => boolean,
): Promise<AgentMsg[]> {
  const messages: AgentMsg[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), TIMEOUT_MS);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([iterator.next(), late]);
      assert(!done, `target detached while waiting for ${what}`);
      messages.push(value);
      if (wanted(JSON.stringify(value))) return messages;
    }
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const profile = await mkdtemp(join(tmpdir(), "mirror-p0-inject-"));
  const display = await ownDisplay();
  const server = fixtureServer();
  const port = await listen(server);
  const browser = await launchBrowser({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    headful: true,
    userDataDir: profile,
  });
  const link = createAgentLink(browser);
  const targets = new Map<string, TargetRef>();

  try {
    browser.onAttached((target) => targets.set(target.targetId, target));
    await waitFor("initial page target", () =>
      [...targets.values()].some((target) => target.type === "page"),
    );
    const page = [...targets.values()].find((target) => target.type === "page");
    assert(page);
    const iterator = link.msgs(page.targetId)[Symbol.asyncIterator]();
    const currentDoc: { value?: number } = {};
    const documents: { docId: number; rrwebEvents: number }[] = [];

    for (const path of ["/page-1", "/page-2", "/page-3"]) {
      const url = `http://127.0.0.1:${port}${path}`;
      await browser.send(page.sessionId, "Page.navigate", { url });
      const document = await nextDocument(iterator, url, currentDoc);
      documents.push(document);
      console.log(`hello docId=${document.docId} url=${url}; rrweb=${document.rrwebEvents}`);
    }

    assert.equal(new Set(documents.map(({ docId }) => docId)).size, 3, "docIds were not distinct");
    // Warm the Runtime.evaluate path once; the D1 latency budget is the steady-state local-pipe
    // round trip, not Chromium's first-command/JIT setup cost.
    assert.deepEqual(await link.sendCmd(page.targetId, { cmd: "ping" }), {
      reqId: 1,
      ok: true,
      data: "pong",
    });
    const started = performance.now();
    const pong = await link.sendCmd(page.targetId, { cmd: "ping" });
    const roundTripMs = performance.now() - started;
    assert.deepEqual(pong, { reqId: 2, ok: true, data: "pong" });
    assert(roundTripMs < 20, `ping round trip ${roundTripMs.toFixed(2)}ms exceeded 20ms`);
    console.log(
      `Injection accept: 3 hard navigations, 3 distinct docIds, zero stale events, ping ${roundTripMs.toFixed(2)}ms`,
    );

    // Its picture never comes, so it never fires `load`.
    await browser.send(page.sessionId, "Page.navigate", {
      url: `http://127.0.0.1:${port}/loading`,
    });
    const first = await messagesUntil(iterator, "a page that is still loading", (text) =>
      text.includes("in use long before"),
    );
    const snapshot = first.at(-1)!;
    assert(snapshot.kind === "rrweb" && snapshot.e.type === EventType.FullSnapshot);
    const text = JSON.stringify(snapshot);
    assert(text.includes("rgb(1, 2, 3)"), "the snapshot came before the page's stylesheet");
    assert(text.includes("rgb(4, 5, 6)"), "the snapshot came before what a stylesheet imports");
    assert(!text.includes("data-script"), "the snapshot waited for the page's scripts");
    await messagesUntil(iterator, "a font added after the snapshot", (event) =>
      event.includes('font-family: \\"Late\\"'),
    );
    console.log("Injection accept: recorded from its first paint, with the font that came later");

    await browser.send(page.sessionId, "Page.navigate", {
      url: `http://127.0.0.1:${port}/hanging`,
    });
    await messagesUntil(iterator, "a page whose script asks for a stylesheet in vain", (text) =>
      text.includes("painted without it"),
    );
    console.log("Injection accept: not kept out by a stylesheet that never comes");
  } finally {
    await browser.close();
    server.closeAllConnections();
    await closeServer(server);
    display.close();
    await rm(profile, { force: true, recursive: true });
  }
}

await main();
