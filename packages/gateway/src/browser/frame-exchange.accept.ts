/**
 * Live acceptance for what a page and the person hand each other, from whichever frame it comes:
 * copied text, downloads and files for the page. A real Chromium with an account around it, as a
 * session has it.
 *
 * Run from the repository root (CHROME_PATH names the browser):
 *   pnpm run test:accept
 */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";

import type { Down } from "@mirror/protocol";

import { createProfileStore } from "../session/profiles";
import type { TargetRef } from "../types";
import { createUploadManager } from "../uploads";
import { createAccountPool } from "./account-pool";
import { callInBridgeWorld } from "./bridge";
import { ScratchDirectory } from "./scratch-directory.test-util";

const SID = "client-1";

async function waitFor<T>(
  what: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
): Promise<T> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// ---------------------------------------------------------------- the sites
/** How far below its page's top a frame is. */
const DEPTH = 200;
/** Where in a page to press for what. */
const COPY = 10;
const SAVE = 50;
const CHOOSE = 90;
const NOTHING = 150;
const PAGE = `<!doctype html><meta charset="utf-8"><title>Exchange</title>
<style>
  body { margin: 0; }
  button, input, iframe { position: absolute; left: 0; width: 200px; height: 30px; margin: 0; border: 0; }
  iframe { top: ${DEPTH}px; width: 600px; height: 500px; }
</style>
<button style="top:0" onclick="copy()">Copy</button>
<button style="top:40px" onclick="save()">Save</button>
<input style="top:80px" type="file" onchange="tell('has ' + this.files[0].name)">
<script>
  const tell = (what) => navigator.sendBeacon("/told", what + " " + document.URL);
  onload = () => tell("shown");
  onclick = ({ target }) => { if (target === document.documentElement) tell("pressed"); };
  // What the page says to copy counts, and not what is selected.
  document.oncopy = (event) => {
    event.clipboardData.setData("text/plain", "from " + document.URL);
    event.preventDefault();
  };
  const copy = () => {
    const field = document.body.appendChild(document.createElement("textarea"));
    field.value = "selected";
    field.select();
    document.execCommand("copy");
    field.remove();
  };
  // As many sites do it: this frame never shows anything.
  const save = () => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.src = "/file";
    document.body.append(frame);
  };
</script>`;
let told: string[] = [];
const server = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://site");
  if (pathname === "/told") {
    let text = "";
    request.on("data", (part) => (text += String(part)));
    request.on("end", () => {
      told.push(text);
      response.end();
    });
  } else if (pathname === "/file") {
    response.setHeader("content-disposition", 'attachment; filename="report.txt"');
    response.end("report");
  } else {
    response.setHeader("content-type", "text/html; charset=utf-8");
    const frames = searchParams.getAll("frame").map((url) => `<iframe src="${url}"></iframe>`);
    response.end(PAGE + frames.join(""));
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
/** A page with these frames. Each `name.localhost` is a site, with processes of its own. */
const at = (site: string, ...frames: string[]) =>
  `http://${site}.localhost:${port}/?${frames.map((url) => `frame=${encodeURIComponent(url)}`).join("&")}`;

// ---------------------------------------------------------------- the session
const scratch = await ScratchDirectory.make("mirror-frame-exchange");
const downloadDir = join(scratch.path, "downloads");
const published: Down[] = [];
const errors: string[] = [];
const accounts = createAccountPool({
  e2e: true,
  defaultBrowserDirectory: scratch.path,
  accountsDir: scratch.path,
  headful: false,
  runtimeEnabled: false,
  profiles: await createProfileStore(),
  profileUser: () => undefined,
  proxyCatalog: { getNodeConfig: () => assert.fail("no profile here has an exit") },
  memoryShort: async () => false,
  isPhoneSession: () => false,
  isClosing: () => false,
  workspacesOn: () => [],
  themeOf: () => "auto",
  publish(sid, message) {
    assert.equal(sid, SID);
    published.push(message);
  },
  onVoice: () => {},
  report: (what, error) => errors.push(`${what}: ${(error as Error).message}`),
});
const account = await accounts.open("default");
const scope = account.pool.scope(SID);
const targets = new Map<string, TargetRef>();
scope.onAttached((target) => targets.set(target.targetId, target));
const uploads = await createUploadManager({
  sessionId: SID,
  browser: scope,
  uploadDir: join(scratch.path, "uploads", SID),
  publish: (message) => published.push(message),
  onError: (error) => errors.push(`upload: ${(error as Error).message}`),
});

/** What the session is told from here on. */
function hearing() {
  const from = published.length;
  return <T extends Down["t"]>(
    type: T,
    meant: (message: Extract<Down, { t: T }>) => boolean = () => true,
  ) =>
    waitFor(`a ${type} message (${errors.join("; ")})`, () =>
      published
        .slice(from)
        .find(
          (message): message is Extract<Down, { t: T }> =>
            message.t === type && meant(message as Extract<Down, { t: T }>),
        ),
    );
}
async function press({ sessionId }: TargetRef, y: number): Promise<void> {
  for (const type of ["mousePressed", "mouseReleased"])
    await scope.send(sessionId, "Input.dispatchMouseEvent", {
      type,
      x: 20,
      y,
      button: "left",
      clickCount: 1,
    });
}
/** Until all of a page's documents are there and take a press, the innermost `depth` deep. */
async function ready(page: TargetRef, documents: number, depth: number): Promise<void> {
  const has = (what: string) => told.filter((text) => text.startsWith(what)).length;
  await waitFor(`${documents} documents`, () => has("shown ") === documents);
  await waitFor("a press to arrive", async () => {
    await press(page, depth * DEPTH + NOTHING);
    return has("pressed ") > 0;
  });
  told = [];
}
async function open(url: string, documents = 1, depth = 0): Promise<TargetRef> {
  told = [];
  const { targetId } = (await scope.sendBrowser!("Target.createTarget", { url })) as {
    targetId: string;
  };
  const page = await waitFor("the page's target", () => targets.get(targetId));
  await ready(page, documents, depth);
  return page;
}
async function askForFile(page: TargetRef, depth = 0): Promise<string> {
  const hears = hearing();
  await press(page, depth * DEPTH + CHOOSE);
  const { tab, key } = await hears("filepick");
  assert.equal(tab, page.targetId);
  return key;
}
const sendFile = (key: string, body: Readable) =>
  uploads.upload(
    key,
    { index: 0, count: 1, size: 2, totalSize: 2, name: "note.txt", mime: "text/plain" },
    body,
  );
async function chooseFile(page: TargetRef, depth: number): Promise<void> {
  told = [];
  await sendFile(await askForFile(page, depth), Readable.from([Buffer.from("hi")]));
  await waitFor("the page to have the file", () =>
    told.some((text) => text.startsWith("has note")),
  );
}

try {
  for (const [frame, url, documents, depth] of [
    ["the page itself", at("a"), 1, 0],
    ["a frame of its origin", at("a", at("a")), 2, 1],
    ["a frame of its site", at("a", at("x.a")), 2, 1],
    ["a frame of another site", at("a", at("b")), 2, 1],
    ["a frame of another site that has one too", at("a", at("b", at("b"))), 3, 1],
    ["a frame in a frame of another site", at("a", at("b", at("b"))), 3, 2],
  ] as const) {
    const page = await open(url, documents, depth);

    published.length = 0;
    const copied = hearing();
    await press(page, depth * DEPTH + COPY);
    await copied("clip");

    const saved = hearing();
    await press(page, depth * DEPTH + SAVE);
    await saved("download", ({ name, state }) => name === "report.txt" && state === "done");
    const copies = published.flatMap((message) => (message.t === "clip" ? [message.text] : []));
    assert.equal(copies.length, 1, copies.join());
    assert.match(copies[0]!, /^from http:/);

    await chooseFile(page, depth);
    console.log(`copy, download and upload work in ${frame}`);
  }

  // A frame's session stays as it goes from process to process.
  const roaming = await open(at("a", at("b")), 2, 1);
  for (const site of ["c", "a", "b"]) {
    told = [];
    await scope.send(roaming.sessionId, "Runtime.evaluate", {
      expression: `document.querySelector("iframe").src = ${JSON.stringify(at(site))}`,
    });
    await ready(roaming, 1, 1);
    await chooseFile(roaming, 1);
  }
  console.log("a frame that goes to other sites can still ask for a file");

  const sending = await open(at("a"));
  const body = new Readable({ read() {} });
  const upload = sendFile(await askForFile(sending), body);
  body.push("h");
  await askForFile(await open(at("a")));
  body.push("i");
  body.push(null);
  await upload;
  console.log("an upload goes on while another tab asks for a file");

  // A session goes by what is in its own pages.
  const kept = await readdir(downloadDir);
  await account.browser.sendBrowser!("Target.createTarget", {
    url: `${at("a")}`.replace("?", "file"),
  });
  await waitFor("the download nobody owns", () =>
    errors.some((error) => /no client owns/.test(error)),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await readdir(downloadDir), kept);
  console.log("a download no session owns leaves no file");

  // World numbers begin again in each process, and a frame has the third one here.
  const crowded = await open(at("a", at("shop"), at("shop"), at("shop")), 4, 1);
  const frames = await waitFor("three frames", () => {
    const found = [...targets.values()].filter(
      ({ type, parentTargetId }) => type === "iframe" && parentTargetId === crowded.targetId,
    );
    return found.length === 3 && found;
  });
  const frame = frames[2]!;
  const address = async () =>
    (
      await callInBridgeWorld(account.browser, frame.sessionId, "() => location.href", {
        frameId: frame.targetId,
      })
    )?.value as string;
  assert.equal(await address(), at("shop"));
  const bank = at("bank", at("bank"), at("bank"), at("bank"));
  told = [];
  await scope.send(frame.sessionId, "Runtime.evaluate", {
    expression: `location.href = ${JSON.stringify(bank)}`,
  });
  await waitFor("the next site", () => told.length === 4);
  assert.equal(await address(), bank);
  console.log("a frame that changed site is still the one that is asked");
} finally {
  uploads.close();
  await accounts.closeAll();
  server.close();
  await scratch.remove();
}
console.log("PASS frame exchange");
