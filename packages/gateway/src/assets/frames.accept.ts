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

import { launchBrowser, type BrowserTargetInfo } from "../browser/launch";
import type { TargetRef } from "../types";
import { assetSessions, createAssetFetcher } from "./fetch";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
/** What the site makes the image depend on. */
const IMAGES = ["plain", "own-document", "cookie", "same-site", "once", "once-slow"] as const;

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
    response.setHeader("set-cookie", "own=1; Secure; SameSite=None; Partitioned; Path=/");
    return void response.setHeader("content-type", "text/html").end(
      `<title>frame</title>${IMAGES.map((image) => `<img src="${image}.png?${randomUUID()}">`).join("")}
       <img id="object"><script>
         fetch("data:image/png;base64,${PNG.toString("base64")}").then((r) => r.blob())
           .then((blob) => { document.getElementById("object").src = URL.createObjectURL(blob); });
       </script>`,
    );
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
    headful: Boolean(process.env.DISPLAY),
    userDataDir: profile,
  });
  const targets = new Map<string, TargetRef>();
  const infos = new Map<string, BrowserTargetInfo>();
  const fetcher = createAssetFetcher({
    send: browser.send,
    directFallback: "off",
    sessionsFor: ({ documentUrl }) =>
      assetSessions([...targets.values()], {
        shows: (id) => infos.get(id)?.url === documentUrl,
      }),
  });
  try {
    browser.onTargetInfoChanged((info) => infos.set(info.targetId, info));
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

    for (const { url: documentUrl, images } of found)
      await Promise.all(
        images.map(async (url) => {
          const name = `${new URL(url).pathname} in ${new URL(documentUrl).search || "the plain frame"}`;
          const ref = { url, sessionId: "session", tabId: page.targetId, documentUrl };
          const asset = await fetcher.fetch({ ref }).catch((error: Error) => {
            throw new Error(`${name}: ${String(error.cause ?? error)}`);
          });
          const chunks: Buffer[] = [];
          for await (const chunk of asset.body) chunks.push(Buffer.from(chunk as Buffer));
          assert.equal(asset.headers["content-type"], "image/png", name);
          assert.deepEqual(Buffer.concat(chunks), PNG, name);
        }),
      );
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
  console.log(
    `assets of frames: ${IMAGES.length + 1} pictures in each of 2 frames of another site`,
  );
}

await main();
