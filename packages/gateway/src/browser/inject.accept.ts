/**
 * Live acceptance for injection: once per document, also in a window whose scripts' world shows
 * several, and a page is recorded from its first paint on, whatever it goes on loading.
 *
 * Run from the repository root:
 *   pnpm -F @mirror/gateway exec tsx src/browser/inject.accept.ts
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";

import { EventType, type AgentMsg } from "@mirror/protocol";

import type { TargetRef } from "../types";
import { createAgentLink } from "./agentlink";
import { callAgentBridge, callFrameAgent } from "./bridge";
import { launchBrowser } from "./launch";
import { ownDisplay } from "./own-display.test-util";
import { resolveNode } from "./resolvenode";
import { ScratchDirectory } from "./scratch-directory.test-util";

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
  const server = createServer((request, response) => {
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
    const { port } = server.address() as AddressInfo;
    if (path === "/frames") {
      // One of another site writes itself anew; one of this site is written with another site's in it.
      response.end(`<!doctype html><iframe src="http://localhost:${port}/rewrites"></iframe>
        <iframe id="written"></iframe><script>
          addEventListener("load", () => {
            const inner = written.contentDocument;
            inner.open();
            inner.write('<iframe src="http://localhost:${port}/inside"></iframe>');
            inner.close();
          });
        </script>`);
      return;
    }
    if (path === "/components") {
      // As sign-in and payment widgets are: another site's frame in a shadow root of its own, and one
      // more in a frame of this site there.
      const frame = (name: string) => `<iframe src="http://localhost:${port}/${name}"></iframe>`;
      response.end(`<!doctype html><script>
        const add = (mode, html) =>
          document.documentElement.appendChild(document.createElement("div"))
            .attachShadow({ mode }).innerHTML = html;
        add("open", ${JSON.stringify(frame("open"))});
        add("closed", ${JSON.stringify(frame("closed"))});
        add("open", ${JSON.stringify(`<iframe srcdoc='${frame("nested")}'></iframe>`)});
      </script>`);
      return;
    }
    if (path === "/rewrites") {
      response.end(`<!doctype html><p>first</p><script>
        setTimeout(() => {
          document.open();
          document.write("<p>a frame written anew</p>");
          document.close();
        }, 300);
      </script>`);
      return;
    }
    // It never loads, and shows all the same.
    const picture = path === "/opened" ? `<img src="/never.png">` : "";
    response.end(`<!doctype html>
      <html><head><title>${path}</title><style>main { margin: 0 }</style></head>
      <body><main data-page="${path}">hard navigation ${path}</main>${picture}
      <script>setTimeout(() => document.body.dataset.ready = ${JSON.stringify(path)}, 0)</script>
      </body></html>`);
  });
  return server;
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
  const profile = await ScratchDirectory.make("mirror-p0-inject");
  const display = await ownDisplay();
  const server = fixtureServer();
  const port = await listen(server);
  const browser = await launchBrowser({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    headful: true,
    userDataDir: profile.path,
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

    await browser.send(page.sessionId, "Page.navigate", { url: `http://127.0.0.1:${port}/frames` });
    // The second time for another viewer: each frame is asked again, which some no longer heard.
    for (const when of ["at first", "after a new snapshot"]) {
      if (when !== "at first") {
        assert.equal((await link.sendCmd(page.targetId, { cmd: "snapshot" })).ok, true);
        await messagesUntil(iterator, "the new snapshot", (text) =>
          text.includes(`"e":{"type":${EventType.FullSnapshot},`),
        );
      }
      const awaited = new Set(["a frame written anew", "hard navigation /inside"]);
      await messagesUntil(iterator, `${[...awaited].join(" and ")}, ${when}`, (text) => {
        for (const content of awaited) if (text.includes(content)) awaited.delete(content);
        return awaited.size === 0;
      });
    }
    console.log("Injection accept: frames that are written anew are sent, and sent again");

    // What the person presses in such a frame is found: the frames on the way there are, by element.
    await browser.send(page.sessionId, "Page.navigate", {
      url: `http://127.0.0.1:${port}/components`,
    });
    const inside = new Map<string, number>();
    await messagesUntil(iterator, "the frames in shadow roots", (text) => {
      for (const [, path, id] of text.matchAll(
        /"data-page":"\/(open|closed|nested)"\},"childNodes":\[.*?\],"rootId":\d+,"id":(\d+)/g,
      ))
        inside.set(path!, Number(id));
      return inside.size === 3;
    });
    for (const [name, id] of inside) {
      const { targetId, localId, frameHops } = await resolveNode(
        {
          agentLink: link,
          send: browser.send.bind(browser),
          sessionFor: (target) => targets.get(target)?.sessionId,
          callBridge: (session, method, args) => callAgentBridge(browser, session, method, args),
          callFrame: (session, frame, method, args) =>
            callFrameAgent(browser, session, frame, method, args),
        },
        page.targetId,
        id,
      );
      assert.equal(frameHops.length, 1, `the ${name} frame was not entered`);
      const rect = await link.sendCmd(
        targetId,
        { cmd: "rect", nodeId: localId },
        frameHops[0]!.childTargetId,
      );
      assert.equal(rect.ok, true, `nothing found in the ${name} frame`);
    }
    console.log("Injection accept: a frame in a shadow root is found, and what is in it");

    // The window's first, blank document has the page's origin, so the page that comes and what is
    // written over it later live in its world. One recorder there, which says each of them once.
    const hellos: string[] = [];
    let opened: TargetRef | undefined;
    browser.onAttached((target) => {
      if (target.openerTabId !== undefined) opened = target;
    });
    browser.onSessionEvent("Runtime.bindingCalled", (sessionId, { payload }) => {
      const url = /"kind":"hello".*?"url":"([^"]*)"/.exec(payload)?.[1];
      if (sessionId === opened?.sessionId && url !== undefined) hellos.push(url);
    });
    const url = `http://127.0.0.1:${port}/opened`;
    await browser.send(page.sessionId, "Runtime.evaluate", {
      expression: `void (window.other = window.open(${JSON.stringify(url)}))`,
      userGesture: true,
    });
    await waitFor("the opened window", () => opened !== undefined);
    const inWindow = link.msgs(opened!.targetId)[Symbol.asyncIterator]();
    await messagesUntil(inWindow, "the opened page", (text) =>
      text.includes("hard navigation /opened"),
    );
    // As of any page: a rule it adds is told once, and a large change goes out in parts.
    await browser.send(opened!.sessionId, "Runtime.evaluate", {
      expression: `void (() => {
        document.styleSheets[0].insertRule(".told-once {}");
        const list = document.body.appendChild(document.createElement("section"));
        list.style = "height: 200px; overflow: auto";
        list.innerHTML = "<div style='height: 50px'><b>a</b><i>row</i></div>".repeat(500) + "<p>the last row</p>";
      })()`,
    });
    const told: string[] = [];
    await messagesUntil(inWindow, "a large change of it", (text) => {
      told.push(text);
      return text.includes("the last row");
    });
    assert.equal(told.filter((text) => text.includes("told-once")).length, 1);
    assert(
      told.some((text) => text.includes(`"more":`)),
      "the large change went out whole",
    );
    // Left open, as pages often do: its parser never says that it is through.
    await browser.send(page.sessionId, "Runtime.evaluate", {
      expression: `other.document.write("<p>written over it</p>")`,
    });
    await messagesUntil(inWindow, "what was written over it", (text) =>
      text.includes("written over it"),
    );
    await browser.send(page.sessionId, "Runtime.evaluate", {
      expression: `other.document.write("<p>and written on</p>")`,
    });
    await messagesUntil(inWindow, "what was written after it", (text) =>
      text.includes("and written on"),
    );
    const shown = hellos.filter((hello) => hello !== "about:blank");
    // document.write gives the document the address of the page that wrote it.
    assert.deepEqual(shown, [url, `http://127.0.0.1:${port}/components`]);
    assert(hellos.length <= 3, `more than one recorder in the opened window: ${hellos.join()}`);
    assert.equal((await link.sendCmd(opened!.targetId, { cmd: "ping" })).ok, true);
    console.log("Injection accept: an opened window is recorded, once, whatever it shows next");
  } finally {
    await browser.close();
    server.closeAllConnections();
    await closeServer(server);
    display.close();
    await profile.remove();
  }
}

await main();
