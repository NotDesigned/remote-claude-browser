/**
 * Live acceptance for the assets of frames: a page with another site's frames, as claude.ai shows an
 * artifact, in a real Chromium. Whatever the page shows, the fetcher has to get too, though the site
 * gives it only to its own document, only with the frame's cookies, or only once.
 *
 * Run from the repository root (CHROME_PATH names the browser): pnpm run test:accept
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { launchBrowser } from "../browser/launch";
import type { TargetRef } from "../types";
import { assetSessions, createAssetFetcher } from "./fetch";
import { createFrameAddresses } from "./frame-addresses";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
/** What the site makes the image depend on. */
const IMAGES = ["plain", "own-document", "cookie", "same-site", "once", "once-slow"] as const;
/** What the frame's policy lets its page show, but not its scripts load: from a third site. */
const ELSEWHERE = ["elsewhere.png", "icons.ttf"];

const requests: string[] = [];
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://fixture.invalid");
  const name = url.pathname.slice(1);
  const address = server.address() as { port: number };
  requests.push(url.pathname + url.search);
  response.setHeader("cache-control", "no-store");
  if (name === "top") {
    // localhost and 127.0.0.1 are two sites: the frame gets a process of its own.
    const frame = `http://127.0.0.1:${address.port}/frame`;
    return void response.setHeader("content-type", "text/html").end(
      `<title>top</title><iframe src="${frame}"></iframe>
       <iframe sandbox="allow-scripts allow-same-origin" src="${frame}?sandboxed#part"></iframe>`,
    );
  }
  if (name === "frame") {
    const third = `http://127.0.0.2:${address.port}`;
    response.setHeader("set-cookie", "own=1; Secure; SameSite=None; Partitioned; Path=/");
    response.setHeader(
      "content-security-policy",
      `default-src 'none'; img-src 'self' blob: ${third}; font-src ${third}; connect-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'`,
    );
    return void response.setHeader("content-type", "text/html").end(
      `<title>frame</title>${IMAGES.map((image) => `<img src="${image}.png?${randomUUID()}">`).join("")}
       <img id="object"><script>
         fetch("data:image/png;base64,${PNG.toString("base64")}").then((r) => r.blob())
           .then((blob) => { document.getElementById("object").src = URL.createObjectURL(blob); });
       </script>`,
    );
  }
  if (ELSEWHERE.includes(name)) {
    const font = name.endsWith(".ttf");
    response.setHeader("access-control-allow-origin", "*");
    return void response.setHeader("content-type", font ? "font/ttf" : "image/png").end(PNG);
  }
  const seen = requests.filter((item) => item === url.pathname + url.search).length;
  const given: Record<string, boolean> = {
    cookie: /own=1/.test(request.headers.cookie ?? ""),
    "same-site": request.headers["sec-fetch-site"] === "same-origin",
    once: seen === 1,
    "once-slow": seen === 1,
  };
  const image = name.replace(".png", "");
  if (image === "own-document") response.setHeader("cross-origin-resource-policy", "same-origin");
  response.statusCode = !IMAGES.includes(image as never) ? 404 : given[image] === false ? 403 : 200;
  response.setHeader("content-type", "image/png");
  setTimeout(
    () => response.end(response.statusCode === 200 ? PNG : ""),
    image === "once-slow" ? 1_500 : 0,
  );
});

async function main(): Promise<void> {
  const profile = await mkdtemp(join(tmpdir(), "mirror-asset-frames-"));
  await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
  const top = `http://localhost:${(server.address() as { port: number }).port}/top`;
  const browser = await launchBrowser({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    headful: false,
    userDataDir: profile,
  });
  const targets = new Map<string, TargetRef>();
  const addresses = createFrameAddresses(browser);
  const asked: string[] = [];
  const fetcher = createAssetFetcher({
    send(session, method, params) {
      asked.push(method);
      return browser.send(session, method, params);
    },
    directFallback: "off",
    sessionsFor({ documentUrl = "" }) {
      const sessions = assetSessions([...targets.values()], {
        shows: (session) => addresses.shows(session, documentUrl),
      });
      return (
        sessions && {
          ...sessions,
          known: addresses.forAsset(sessions.page, sessions.others, documentUrl),
        }
      );
    },
  });
  try {
    browser.onDetached((target) => targets.delete(target.targetId));
    browser.onAttached((target) => {
      targets.set(target.targetId, target);
      for (const method of ["Page.enable", "Runtime.runIfWaitingForDebugger"])
        void browser.send(target.sessionId, method).catch(() => undefined);
    });
    await sleep(300);
    const page = [...targets.values()].find(({ type }) => type === "page");
    assert(page, "no page");
    await browser.send(page.sessionId, "Page.navigate", { url: top });

    /** Every frame's address and images, as soon as it has them. */
    const frames = async () => {
      const found: { url: string; images: string[] }[] = [];
      for (const target of targets.values()) {
        if (target.type !== "iframe") continue;
        // A frame still on its way to its document has none to ask.
        const answer = (await browser
          .send(target.sessionId, "Runtime.evaluate", {
            expression: "({ url: location.href, images: [...document.images].map((i) => i.src) })",
            returnByValue: true,
          })
          .catch(() => undefined)) as
          { result: { value?: { url: string; images: string[] } } } | undefined;
        const frame = answer?.result.value;
        if (frame?.images.filter(Boolean).length === IMAGES.length + 1) found.push(frame);
      }
      return found;
    };
    let found: Awaited<ReturnType<typeof frames>> = [];
    for (let tries = 0; found.length < 2 && tries < 100; tries++) {
      await sleep(50);
      found = await frames();
    }
    assert.equal(found.length, 2, "the frames did not load");

    const fetched = (documentUrl: string, urls: string[], frame: string) =>
      Promise.all(
        urls.map(async (url) => {
          const name = `${new URL(url).pathname} in ${frame}`;
          const ref = { url, sessionId: "session", tabId: page.targetId, documentUrl };
          const asset = await fetcher.fetch({ ref }).catch((error: Error) => {
            throw new Error(`${name}: ${String(error.cause ?? error)}`);
          });
          const chunks: Buffer[] = [];
          for await (const chunk of asset.body) chunks.push(Buffer.from(chunk as Buffer));
          const type = url.endsWith(".ttf") ? "font/ttf" : "image/png";
          assert.equal(asset.headers["content-type"], type, name);
          assert.deepEqual(Buffer.concat(chunks), PNG, name);
        }),
      );
    const third = `http://127.0.0.2:${new URL(top).port}`;
    for (const { url, images } of found)
      await fetched(
        url,
        [...images, ...ELSEWHERE.map((name) => `${third}/${name}`)],
        new URL(url).search || "the plain frame",
      );

    // A component of the page's own site that is taken out and put back, as a remount does.
    const framed = await browser.send(page.sessionId, "Runtime.evaluate", {
      expression: `(async () => {
        for (let mounts = 0; mounts < 2; mounts++) {
          document.querySelector("#own")?.remove();
          const frame = Object.assign(document.createElement("iframe"), { id: "own", src: "/frame" });
          document.body.append(frame);
          await new Promise((done) => (frame.onload = done));
          const images = () => [...frame.contentDocument.images].map((image) => image.src);
          while (images().includes("")) await new Promise((done) => setTimeout(done, 20));
          if (mounts) return images();
        }
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const own = (framed as { result: { value: string[] } }).result.value;
    assert.equal(own.length, IMAGES.length + 1);
    await fetched(new URL("/frame", top).href, own, "a frame put back");
    assert(!asked.includes("Page.getFrameTree"), "a page was asked for frames that were known");
    // A picture the page cannot show either is refused, and at once.
    const started = Date.now();
    await assert.rejects(
      fetcher.fetch({
        ref: {
          url: new URL("/missing.png", top).href,
          sessionId: "session",
          tabId: page.targetId,
          documentUrl: top,
        },
      }),
    );
    assert(Date.now() - started < 3_000, "a missing picture was waited for");
  } finally {
    await fetcher.close();
    await browser.close();
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
  const count = IMAGES.length + 1 + ELSEWHERE.length;
  console.log(
    `assets of frames: ${count} files in each of 2 frames of another site, and one put back`,
  );
}

await main();
