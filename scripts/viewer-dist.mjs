// The built viewer the UI smokes serve. They test what is in packages/viewer/dist, so a missing
// or stale build fails here with what to run, not later as a confusing UI difference. Also the
// pieces of their fixture servers that are the same in every smoke; each keeps its own /api stubs.
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

const BUILD = "pnpm --filter @mirror/viewer... run build";
const SOURCES = ["packages/viewer/src", "packages/viewer/index.html", "packages/protocol/src"];

function newest(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return { path, time: stat.mtimeMs };
  let found = { path, time: 0 };
  for (const entry of readdirSync(path)) {
    const candidate = newest(join(path, entry));
    if (candidate.time > found.time) found = candidate;
  }
  return found;
}

export function viewerDist() {
  const root = resolve("packages/viewer/dist");
  const index = join(root, "index.html");
  if (!existsSync(index)) throw new Error(`packages/viewer/dist is missing: run ${BUILD} first`);
  const built = statSync(index).mtimeMs;
  for (const source of SOURCES) {
    if (!existsSync(source)) continue;
    const changed = newest(source);
    if (changed.time > built)
      throw new Error(`packages/viewer/dist is older than ${changed.path}: run ${BUILD} first`);
  }
  return root;
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

/**
 * Answers with the viewer's file at pathname (index.html for "/"): 403 for a path outside root,
 * 404 for a missing file. Other read errors, such as a directory, are thrown, so a smoke can
 * record them as fixture failures; one that answers every failure with 404 catches them.
 */
export async function serveViewerFile(root, pathname, response, headers = {}) {
  const file = resolve(root, pathname === "/" ? "index.html" : `.${pathname}`);
  if (!file.startsWith(root + sep)) {
    response.writeHead(403).end();
    return;
  }
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    response.writeHead(404).end();
    return;
  }
  response
    .writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      ...headers,
    })
    .end(bytes);
}

/** A JSON answer, never cached, so a repeated request always reaches the smoke's stub. */
export function sendJson(response, body, status = 200) {
  return response
    .writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(body));
}

/** A request's JSON body. allowEmpty reads an empty body as {}; a body over maxBytes throws. */
export async function readJson(request, { allowEmpty = false, maxBytes = Infinity } = {}) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Fixture request body too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(allowEmpty && text === "" ? "{}" : text);
}
