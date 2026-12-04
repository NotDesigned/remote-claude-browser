// The fixture-server helpers the UI smokes share (scripts/viewer-dist.mjs).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { readJson, sendJson, serveViewerFile } from "./viewer-dist.mjs";

/** Records what a handler wrote, like the parts of http.ServerResponse the helpers use. */
function recorder() {
  const response = {
    status: 0,
    headers: {},
    body: undefined,
    writeHead(status, headers = {}) {
      response.status = status;
      response.headers = headers;
      return response;
    },
    end(body) {
      response.body = body;
      return response;
    },
  };
  return response;
}

const request = (text) => Readable.from(text === "" ? [] : [Buffer.from(text)]);

test("serveViewerFile serves index.html, types and extra headers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "viewer-dist-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.html"), "<p>index</p>");
  await writeFile(join(root, "app.js"), "1");
  await writeFile(join(root, "icon.svg"), "<svg/>");

  const index = recorder();
  await serveViewerFile(root, "/", index, { "set-cookie": "a=b" });
  assert.equal(index.status, 200);
  assert.deepEqual(index.headers, { "content-type": "text/html", "set-cookie": "a=b" });
  assert.equal(String(index.body), "<p>index</p>");

  const script = recorder();
  await serveViewerFile(root, "/app.js", script);
  assert.equal(script.headers["content-type"], "text/javascript");
  const other = recorder();
  await serveViewerFile(root, "/icon.svg", other);
  assert.equal(other.headers["content-type"], "application/octet-stream");
});

test("serveViewerFile refuses paths outside root, 404s missing files, throws the rest", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "viewer-dist-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "assets"));

  for (const path of ["/../secret", "/assets/../../secret", "/.."]) {
    const outside = recorder();
    await serveViewerFile(root, path, outside);
    assert.equal(outside.status, 403, path);
  }
  const missing = recorder();
  await serveViewerFile(root, "/missing.js", missing);
  assert.equal(missing.status, 404);
  await assert.rejects(serveViewerFile(root, "/assets", recorder()), { code: "EISDIR" });
});

test("sendJson answers JSON that is never cached", () => {
  const response = recorder();
  sendJson(response, { ok: true }, 403);
  assert.equal(response.status, 403);
  assert.deepEqual(response.headers, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  assert.equal(response.body, '{"ok":true}');
  sendJson(response, []);
  assert.equal(response.status, 200);
});

test("readJson parses bodies, with an optional empty body and size cap", async () => {
  assert.deepEqual(await readJson(request('{"a":1}')), { a: 1 });
  await assert.rejects(readJson(request("")), SyntaxError);
  assert.deepEqual(await readJson(request(""), { allowEmpty: true }), {});
  await assert.rejects(readJson(request('{"a":"' + "x".repeat(100) + '"}'), { maxBytes: 64 }), {
    message: "Fixture request body too large",
  });
});
