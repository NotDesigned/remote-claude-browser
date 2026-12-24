/** Disposable integration acceptance. Never uses production profiles, accounts or proxy secrets. */
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { networkInterfaces, hostname } from "node:os";
import { mkdtemp, writeFile, rm, readFile, stat, chmod, mkdir, chown } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const fixtureBody = (exit) => `${exit}|0123456789abcdefghijklmnopqrstuvwxyz`;
const exitTimeZones = {
  "exit-A": { timeZone: "Asia/Tokyo", winterOffset: -540, summerOffset: -540 },
  "exit-B": { timeZone: "America/Los_Angeles", winterOffset: 480, summerOffset: 420 },
};
const exitMetadata = {
  "exit-A": {
    timeZone: "Asia/Tokyo",
    exitCity: "大阪",
    exitCountry: "日本",
    exitIp: "203.0.113.21",
  },
  "exit-B": {
    timeZone: "America/Los_Angeles",
    exitCity: "西雅图",
    exitCountry: "美国",
    exitIp: "203.0.113.22",
  },
};
const command = async (program, args) =>
  (await exec(program, args, { maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const readInput = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
};
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function dnsQuery() {
  const name = Buffer.concat(
    "smoke.egress.test"
      .split(".")
      .map((part) => Buffer.concat([Buffer.from([part.length]), Buffer.from(part)])),
  );
  return Buffer.concat([
    Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    name,
    Buffer.from([0, 0, 1, 0, 1]),
  ]);
}
function dnsAnswer(query, address = [203, 0, 113, 10]) {
  let end = 12;
  while (query[end] !== 0) end += query[end] + 1;
  end += 5;
  const answer = query.readUInt16BE(end - 4) === 1;
  const head = Buffer.from(query.subarray(0, 12));
  head.writeUInt16BE(0x8180, 2);
  head.writeUInt16BE(answer ? 1 : 0, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(0, 10);
  return Buffer.concat([
    head,
    query.subarray(12, end),
    answer ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, ...address]) : Buffer.alloc(0),
  ]);
}
async function udpRequest(payload, host, port, bindAddress) {
  const socket = createSocket("udp4");
  try {
    await new Promise((done, fail) => {
      socket.once("error", fail);
      socket.bind(0, bindAddress, done);
    });
    return await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error("UDP probe timed out")), 3500);
      socket.once("message", (message) => {
        clearTimeout(timer);
        done(message);
      });
      socket.send(payload, port, host, (error) => {
        if (error) {
          clearTimeout(timer);
          fail(error);
        }
      });
    });
  } finally {
    socket.close();
  }
}
async function cdpProbe(input) {
  const socket = connect(input.socketPath);
  await new Promise((done, fail) => {
    socket.once("connect", done);
    socket.once("error", fail);
  });
  let seq = 0,
    pending = "";
  const calls = new Map();
  const rejectCalls = (error) => {
    for (const call of calls.values()) call.fail(error);
    calls.clear();
  };
  socket.on("error", rejectCalls);
  socket.on("close", () => rejectCalls(new Error("CDP socket closed before the response")));
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    pending += chunk;
    let index;
    while ((index = pending.indexOf("\0")) !== -1) {
      const value = JSON.parse(pending.slice(0, index));
      pending = pending.slice(index + 1);
      const call = calls.get(value.id);
      if (call) {
        calls.delete(value.id);
        value.error ? call.fail(new Error(value.error.message)) : call.done(value.result);
      }
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((done, fail) => {
      const id = ++seq;
      calls.set(id, { done, fail });
      socket.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  const evaluate = async (sessionId, expression) => {
    const response = await send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    assert.equal(response.exceptionDetails, undefined, "browser evaluation failed");
    return response.result.value;
  };
  const timeout = setTimeout(() => socket.destroy(new Error("CDP probe timed out")), 15000);
  try {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Page.navigate", { url: "http://203.0.113.10/page" }, sessionId);
    let title;
    for (let n = 0; n < 40; n++) {
      title = (
        await send(
          "Runtime.evaluate",
          { expression: "document.title", returnByValue: true },
          sessionId,
        )
      ).result.value;
      if (title === input.exit) break;
      await delay(100);
    }
    assert.equal(title, input.exit);
    const value = (
      await send(
        "Runtime.evaluate",
        {
          expression: input.persist
            ? "localStorage.setItem('profile-egress','retained');'stored'"
            : "localStorage.getItem('profile-egress')",
          returnByValue: true,
        },
        sessionId,
      )
    ).result.value;
    assert.equal(value, input.persist ? "stored" : "retained");
    const clockProbe = await send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
        const read = () => ({
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          winterOffset: new Date("2026-01-15T12:00:00.000Z").getTimezoneOffset(),
          summerOffset: new Date("2026-07-15T12:00:00.000Z").getTimezoneOffset()
        });
        const url = URL.createObjectURL(new Blob(["onmessage = () => postMessage((" + read.toString() + ")())"], {type: "text/javascript"}));
        const worker = new Worker(url);
        try {
          const result = await new Promise((resolve, reject) => {
            worker.onmessage = event => resolve(event.data);
            worker.onerror = event => reject(new Error(event.message));
            worker.postMessage("read-clock");
          });
          return { main: read(), worker: result };
        } finally { worker.terminate(); URL.revokeObjectURL(url); }
      })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    assert.equal(clockProbe.exceptionDetails, undefined, "clock probe should run in a real Worker");
    const clocks = clockProbe.result.value;
    assert.deepEqual(clocks.main, exitTimeZones[input.exit]);
    assert.deepEqual(clocks.worker, exitTimeZones[input.exit]);
    // A temporary tab (the gateway's incognito-like context in the same Chromium) leaves through
    // the same exit, in the same zone, with none of the profile's storage; it goes when disposed.
    const { browserContextId } = await send("Target.createBrowserContext", {
      disposeOnDetach: true,
    });
    await send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
    const { targetId: tempId } = await send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    const { sessionId: tempSession } = await send("Target.attachToTarget", {
      targetId: tempId,
      flatten: true,
    });
    await send("Page.navigate", { url: "http://203.0.113.10/page?temporary" }, tempSession);
    let tempTitle;
    for (let n = 0; n < 40; n++) {
      tempTitle = await evaluate(tempSession, "document.title");
      if (tempTitle === input.exit) break;
      await delay(100);
    }
    assert.equal(tempTitle, input.exit, "the temporary context left through another exit");
    assert.equal(
      await evaluate(tempSession, "localStorage.getItem('profile-egress')"),
      null,
      "the temporary context sees the profile's storage",
    );
    assert.deepEqual(
      await evaluate(
        tempSession,
        `({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            winterOffset: new Date("2026-01-15T12:00:00.000Z").getTimezoneOffset(),
            summerOffset: new Date("2026-07-15T12:00:00.000Z").getTimezoneOffset() })`,
      ),
      exitTimeZones[input.exit],
    );
    await send("Target.disposeBrowserContext", { browserContextId });
    const { targetInfos } = await send("Target.getTargets");
    assert.ok(
      !targetInfos.some((info) => info.targetId === tempId),
      "the temporary page outlived its context",
    );
    const image = await send("Page.captureScreenshot", { format: "png" }, sessionId);
    assert.ok(Buffer.from(image.data, "base64").length > 500);
    const platform = (
      await send(
        "Runtime.evaluate",
        {
          expression: "navigator.platform",
          returnByValue: true,
        },
        sessionId,
      )
    ).result.value;
    const engine =
      process.env.PROFILE_EGRESS_ALIASMODE === "1" && input.exit === "exit-B"
        ? "aliasmode"
        : "chromium";
    assert.equal(platform, engine === "aliasmode" ? "Win32" : "Linux x86_64");
    if (engine === "aliasmode") {
      const version = await send("Browser.getVersion");
      assert.match(version.product, /^Chrome\/155\./);
    }
    const { createBrowserZoom } = await import("/acceptance/browser-zoom.mjs");
    const { installExtension } = await import("/acceptance/extension.mjs");
    const extensionDirectory = join(input.directory, "zoom-extension");
    let extensionId;
    await installExtension(
      {
        sendBrowser: async (method, params) => {
          const result = await send(method, params);
          extensionId = result.id;
          return result;
        },
      },
      extensionDirectory,
      engine === "aliasmode" ? "/C:/zoom-extension" : extensionDirectory,
    );
    await writeFile(
      join(extensionDirectory, "probe.html"),
      "<!doctype html><title>Extension probe</title>",
    );
    const { targetId: secondId } = await send("Target.createTarget", {
      url: "http://203.0.113.10/page?second",
    });
    const { sessionId: secondSession } = await send("Target.attachToTarget", {
      targetId: secondId,
      flatten: true,
    });
    const { targetId: extensionTarget } = await send("Target.createTarget", {
      url: `chrome-extension://${extensionId}/probe.html`,
    });
    const { sessionId: extensionSession } = await send("Target.attachToTarget", {
      targetId: extensionTarget,
      flatten: true,
    });
    for (let n = 0; n < 40; n++) {
      if (
        (await evaluate(extensionSession, "typeof chrome !== 'undefined' && !!chrome.tabs")) &&
        (await evaluate(secondSession, "document.title")) === input.exit
      )
        break;
      await delay(100);
    }
    const zoom = createBrowserZoom({
      send: (session, method, params) => send(method, params, session),
      attach: async () => {
        const { targetInfos } = await send("Target.getTargets", {
          filter: [{ type: "service_worker" }],
        });
        const worker = targetInfos.find((info) =>
          info.url.startsWith(`chrome-extension://${extensionId}/`),
        );
        if (!worker) return undefined;
        const { targetId: workerId } = worker;
        return (await send("Target.attachToTarget", { targetId: workerId, flatten: true }))
          .sessionId;
      },
    });
    // The extension's worker takes a moment to run after it was loaded.
    for (let n = 0; ; n++)
      try {
        await zoom.set({ targetId, sessionId }, 2);
        break;
      } catch (error) {
        if (n === 40) throw error;
        await delay(100);
      }
    const zooms = await evaluate(
      extensionSession,
      `chrome.tabs.query({}).then(tabs => Promise.all(
        tabs.filter(tab => tab.url.startsWith('http://203.0.113.10/page'))
          .map(async tab => ({ url: tab.url, zoom: await chrome.tabs.getZoom(tab.id) }))
      ))`,
    );
    assert.deepEqual(
      zooms.sort((a, b) => a.url.localeCompare(b.url)),
      [
        { url: "http://203.0.113.10/page", zoom: 2 },
        { url: "http://203.0.113.10/page?second", zoom: 1 },
      ],
    );
    const file = await send("Page.navigate", { url: "file:///etc/passwd" }, sessionId);
    assert.equal(file.errorText, "net::ERR_BLOCKED_BY_ADMINISTRATOR");
    await send("Browser.close");
    return {
      cdpUnixBridge: true,
      navigation: true,
      screenshot: true,
      platform,
      engine,
      extensionPerTabZoom: true,
      temporaryContextSameExit: true,
      localFileBlocked: true,
      persistentProfile: !input.persist,
      timeZone: clocks.main.timeZone,
      workerTimeZone: clocks.worker.timeZone,
      winterOffset: clocks.main.winterOffset,
      summerOffset: clocks.main.summerOffset,
    };
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}
async function probe(mode, input) {
  if (mode === "api") return rawApi(input.path, input.method, input.body, input.expectedStatus);
  if (mode === "cdp") return cdpProbe(input);
  if (mode === "range") {
    const require = createRequire("/app/package.json");
    const { ProxyAgent, request } = require("undici");
    const agent = new ProxyAgent(input.proxyUrl);
    try {
      let result;
      for (let attempt = 0; attempt < 15; attempt++) {
        result = await request("http://203.0.113.10/range", {
          dispatcher: agent,
          headers: { range: "bytes=5-11" },
          headersTimeout: 3500,
          bodyTimeout: 3500,
        });
        if (result.statusCode !== 502 || attempt === 14) break;
        await result.body.dump();
        await new Promise((done) => setTimeout(done, 150));
      }
      assert.equal(result.statusCode, 206);
      assert.equal(result.headers["content-range"], `bytes 5-11/${fixtureBody(input.exit).length}`);
      assert.equal(await result.body.text(), fixtureBody(input.exit).slice(5, 12));
      return { range: true, exit: input.exit };
    } finally {
      await agent.close();
    }
  }
  if (mode === "blocked") {
    await assert.rejects(() =>
      fetch(input.url ?? "http://203.0.113.10/", { signal: AbortSignal.timeout(2500) }),
    );
    return { blocked: true };
  }
  const address = Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) => entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("198.18."),
    )?.address;
  assert.ok(address, "namespace eth0 address missing");
  const response = await fetch("http://203.0.113.10/", { signal: AbortSignal.timeout(5000) });
  assert.equal(await response.text(), fixtureBody(input.exit));
  const udp = await udpRequest(Buffer.from("interface-bound"), "203.0.113.10", 12345, address);
  assert.equal(udp.toString(), `${input.exit}:interface-bound`);
  const dns = await udpRequest(dnsQuery(), "203.0.113.53", 53, address);
  assert.equal(dns.readUInt16BE(0), 0x1234);
  assert.deepEqual([...dns.subarray(-4)], [203, 0, 113, 10]);
  return { exit: input.exit, http: true, interfaceBoundUdp: true, dns: true };
}
async function childProbe(mode, input, namespace) {
  const args = [...(namespace ? ["netns", "exec", namespace, "setpriv"] : [])];
  const program = namespace ? "ip" : "setpriv";
  args.push(
    "--reuid=10001",
    "--regid=10001",
    "--clear-groups",
    "--inh-caps=-all",
    "node",
    script,
    "--probe",
    mode,
  );
  return new Promise((done, fail) => {
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", fail);
    child.once("exit", (code) => {
      if (code !== 0) return fail(new Error(`Probe ${mode} failed: ${stderr.slice(-1500)}`));
      try {
        done(JSON.parse(stdout));
      } catch (error) {
        fail(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
const api = (path, method, body, expectedStatus = 200) =>
  childProbe("api", { path, method, body, expectedStatus });
async function rawApi(path, method, body, expectedStatus = 200) {
  const response = await new Promise((done, fail) => {
    const req = httpRequest(
      {
        socketPath: "/run/remote-browser/runtime.sock",
        path,
        method,
        headers: { "content-type": "application/json" },
      },
      done,
    );
    req.once("error", fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, expectedStatus, `Runtime ${path} failed`);
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function startExitFixture(exit, socksPort, targetPort, counters) {
  const server = createServer((req, res) => {
    counters.http++;
    if (req.url === "/geo") {
      counters.geo++;
      res.setHeader("content-type", "application/json");
      if (counters.failGeo) {
        res.writeHead(429);
        res.end(JSON.stringify({ success: false }));
        return;
      }
      const metadata = counters.metadata ?? exitMetadata[exit];
      res.end(
        JSON.stringify({
          success: true,
          ip: metadata.exitIp,
          city: metadata.exitCity,
          country: metadata.exitCountry,
          timezone: { id: metadata.timeZone },
        }),
      );
      return;
    }
    if (req.url.endsWith("/chat/completions")) {
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: `fixture-${exit}`,
          object: "chat.completion",
          created: 1,
          model: "fixture-model",
          choices: [
            { index: 0, message: { role: "assistant", content: exit }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    if (req.url.split("?")[0] === "/page") {
      res.setHeader("content-type", "text/html");
      res.end(
        `<!doctype html><title>${exit}</title><body style="font:40px sans-serif;background:#eef">${exit}</body>`,
      );
      return;
    }
    const content = fixtureBody(exit);
    if (req.headers.range) {
      res.writeHead(206, {
        "content-range": `bytes 5-11/${content.length}`,
        "accept-ranges": "bytes",
      });
      res.end(content.slice(5, 12));
    } else res.end(content);
  });
  await new Promise((done) => server.listen(targetPort, "127.0.0.1", done));
  const udp = createSocket("udp4");
  udp.on("message", (message, remote) => {
    const dns = message.length > 16 && message.readUInt16BE(4) === 1 && (message[2] & 0x80) === 0;
    if (dns) {
      counters.dns++;
      const labels = [];
      for (let offset = 12; message[offset]; offset += message[offset] + 1)
        labels.push(message.subarray(offset + 1, offset + 1 + message[offset]).toString());
      const name = labels.join(".");
      counters.dnsNames ??= {};
      counters.dnsNames[name] = (counters.dnsNames[name] ?? 0) + 1;
    } else counters.udp++;
    udp.send(
      dns ? dnsAnswer(message) : Buffer.from(`${exit}:${message}`),
      remote.port,
      remote.address,
    );
  });
  await new Promise((done) => udp.bind(targetPort, "127.0.0.1", done));
  const config = {
    log: { loglevel: "warning", access: "none" },
    inbounds: [{ listen: "::", port: socksPort, protocol: "socks", settings: { udp: true } }],
    outbounds: [{ protocol: "freedom", settings: { redirect: `127.0.0.1:${targetPort}` } }],
  };
  const configPath = `/tmp/fixture-${exit}.json`;
  await writeFile(configPath, JSON.stringify(config));
  const child = spawn("/usr/local/bin/xray", ["run", "-config", configPath], { stdio: "ignore" });
  for (let n = 0; n < 60; n++) {
    const ready = await new Promise((done) => {
      const socket = connect(socksPort, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
    });
    if (ready) break;
    if (child.exitCode !== null) throw new Error("Fixture Xray failed");
    await delay(50);
  }
  return async () => {
    child.kill();
    server.close();
    udp.close();
  };
}

async function stockCpaProbe(proxyUrl) {
  const { instanceConfig } = await import("/acceptance/cpa-broker.mjs");
  const apiKey = randomBytes(32).toString("base64url");
  const config = instanceConfig({
    apiKey,
    managementKey: randomBytes(32).toString("base64url"),
    proxyUrl,
  });
  config.oauth["auth-dir"] = "/tmp/stock-cpa/auth";
  config["api-keys"] = {
    "openai-compatibility": [
      {
        name: "fixture",
        "base-url": "http://203.0.113.10/v1",
        "request-retry": 0,
        keys: [{ "api-key": "fake-upstream-key" }],
        models: [{ name: "fixture-model", alias: "fixture-model" }],
      },
    ],
  };
  for (const dir of ["/tmp/stock-cpa", "/tmp/stock-cpa/auth", "/tmp/stock-cpa/static"]) {
    await mkdir(dir, { mode: 0o700 });
  }
  const path = "/tmp/stock-cpa/config.json";
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  await chown(path, 10003, 10003);
  for (const dir of ["/tmp/stock-cpa/auth", "/tmp/stock-cpa/static", "/tmp/stock-cpa"])
    await chown(dir, 10003, 10003);
  const child = spawn(
    "setpriv",
    [
      "--reuid=10003",
      "--regid=10003",
      "--clear-groups",
      "--inh-caps=-all",
      "/acceptance/CLIProxyAPI",
      "--config",
      path,
      "--local-model",
    ],
    {
      cwd: "/tmp",
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        HOME: "/tmp/stock-cpa/auth",
        MANAGEMENT_STATIC_PATH: "/tmp/stock-cpa/static",
      },
    },
  );
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (child.exitCode !== null) throw new Error(`Stock CPA exited ${child.exitCode}`);
      ready = await fetch("http://127.0.0.1:8317/", { signal: AbortSignal.timeout(200) }).then(
        (r) => r.ok,
        () => false,
      );
      if (ready) break;
      await delay(50);
    }
    assert.ok(ready, "Stock CPA startup timed out");
    const result = await fetch("http://127.0.0.1:8317/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "fixture-model",
        messages: [{ role: "user", content: "local integration probe" }],
      }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(result.status, 200, "Stock CPA inference failed");
    assert.equal((await result.json()).choices[0].message.content, "exit-A");
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((done) => child.once("exit", done));
      process.kill(-child.pid, "SIGTERM");
      await exited;
    }
  }
}

async function startPrivateDisplay() {
  const authority = "/tmp/profile-egress-xauthority";
  const field = (bytes) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  await writeFile(
    authority,
    Buffer.concat([
      Buffer.from([1, 0]),
      field(Buffer.from(hostname())),
      field(Buffer.from("99")),
      field(Buffer.from("MIT-MAGIC-COOKIE-1")),
      field(randomBytes(16)),
    ]),
    { mode: 0o600 },
  );
  await chown(authority, 10001, 10001);
  const child = spawn(
    "setpriv",
    [
      "--reuid=10001",
      "--regid=10001",
      "--clear-groups",
      "--inh-caps=-all",
      "Xvfb",
      ":99",
      "-screen",
      "0",
      "1360x900x24",
      "-nolisten",
      "tcp",
      "-auth",
      authority,
    ],
    { detached: true, stdio: "ignore" },
  );
  const close = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((done) => child.once("exit", done));
      process.kill(-child.pid, "SIGTERM");
      await exited;
    }
    await rm(authority, { force: true });
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (child.exitCode !== null) throw new Error(`Private Xvfb exited ${child.exitCode}`);
      ready = await exec(
        "setpriv",
        ["--reuid=10001", "--regid=10001", "--clear-groups", "xdpyinfo", "-display", ":99"],
        { env: { ...process.env, XAUTHORITY: authority } },
      ).then(
        () => true,
        () => false,
      );
      if (ready) break;
      await delay(50);
    }
    assert.ok(ready, "Private Xvfb did not accept its authority file");
    return { env: { DISPLAY: ":99", XAUTHORITY: authority }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function inside() {
  const { startProfileBroker, networkIdentity } = await import("/app/profile-egress-broker.mjs");
  const { createMihomoConfig } = await import("/acceptance/config.mjs");
  const counts = { A: { http: 0, udp: 0, dns: 0, geo: 0 }, B: { http: 0, udp: 0, dns: 0, geo: 0 } };
  const cleanups = [];
  const raceNetwork = networkIdentity("node-fixture-race");
  const retryNetwork = networkIdentity("node-fixture-retry");
  const metadataMatches = (value, expected) => {
    const { checkedAt, ...metadata } = value;
    assert.ok(Number.isFinite(checkedAt));
    assert.deepEqual(metadata, expected);
  };
  const killExit = async (name) => {
    const pids = (await command("ip", ["netns", "pids", name])).split(/\s+/).filter(Boolean);
    let killed = false;
    for (const pid of pids) {
      const name = await readFile(`/proc/${pid}/comm`, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (name.trim() === "mihomo") {
        process.kill(Number(pid), "SIGKILL");
        killed = true;
      }
    }
    assert.ok(killed, "fixture Mihomo process exists");
  };
  // Long enough for the broker's automatic recovery (three restarts, 1 + 2 + 4 s apart, each
  // starting Mihomo and checking it) on a busy runner.
  const waitHealth = async (id, predicate) => {
    let health;
    for (const deadline = Date.now() + 45_000; Date.now() < deadline;) {
      health = await api(`/egress/${id}/status`, "GET");
      if (predicate(health)) return health;
      await delay(100);
    }
    assert.fail(`exit ${id} did not reach the expected state; last: ${JSON.stringify(health)}`);
  };
  const proxyStatus = (token) =>
    new Promise((done, fail) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: 8781,
          path: "http://203.0.113.10/",
          headers: {
            "proxy-authorization": `Basic ${Buffer.from(`${token}:x`).toString("base64")}`,
          },
        },
        (response) => {
          response.resume();
          done(response.statusCode);
        },
      );
      req.once("error", fail);
      req.end();
    });
  let broker;
  let stage = "setup";
  await command("ip", ["addr", "add", "203.0.113.10/32", "dev", "lo"]);
  await command("setpriv", [
    "--reuid=10001",
    "--regid=10001",
    "--clear-groups",
    "node",
    "-e",
    "for(const name of ['browser-a','browser-b'])require('fs').mkdirSync('/data/'+name,{recursive:true,mode:0o700})",
  ]);
  const direct = createServer((_req, res) => res.end("DIRECT-LEAK"));
  await new Promise((done) => direct.listen(80, "0.0.0.0", done));
  cleanups.push(() => direct.close());
  try {
    cleanups.push(await startExitFixture("exit-A", 11080, 18080, counts.A));
    cleanups.push(await startExitFixture("exit-B", 11081, 18081, counts.B));
    const nodes = {
      A: {
        name: "A",
        type: "socks5",
        server: networkIdentity("node-fixture-a").hostIp,
        port: 11080,
        udp: true,
      },
      B: {
        name: "B",
        type: "socks5",
        server: networkIdentity("node-fixture-b").hostIp6,
        port: 11081,
        udp: true,
      },
    };
    const diagnosticNetwork = networkIdentity("diagnostic");
    const diagnosticArgs = [
      diagnosticNetwork.name,
      diagnosticNetwork.hostIf,
      diagnosticNetwork.hostIp,
      diagnosticNetwork.peerIp,
      diagnosticNetwork.subnet,
      diagnosticNetwork.hostIp6,
      diagnosticNetwork.peerIp6,
      diagnosticNetwork.subnet6,
    ];
    await command("sh", ["/acceptance/profile-network.sh", "start", ...diagnosticArgs]);
    await command("sh", ["/acceptance/profile-network.sh", "stop", ...diagnosticArgs]);
    // Hold one real namespace at its last startup step, before the broker publishes its token.
    await writeFile(
      "/tmp/profile-network-smoke.sh",
      `#!/bin/sh
if [ "$1" = route ] && [ "$2" = ${raceNetwork.name} ]; then
  touch /tmp/profile-egress-race-ready
  while [ ! -e /tmp/profile-egress-race-release ]; do sleep 0.05; done
fi
if [ "$1" = route ] && [ "$2" = ${retryNetwork.name} ]; then
  echo attempt >> /tmp/profile-egress-retry-attempts
  if [ -e /tmp/profile-egress-retry-fail ]; then exit 1; fi
fi
exec sh /acceptance/profile-network.sh "$@"
`,
      { mode: 0o644 },
    );
    broker = await startProfileBroker({
      secret: "disposable-smoke-secret-not-production",
      networkScript: "/tmp/profile-network-smoke.sh",
      filesystemScript: "/acceptance/browser-filesystem.sh",
      geoUrl: "http://203.0.113.10/geo",
      createConfig(node, options) {
        const config = createMihomoConfig(node, options);
        config.dns.nameserver = ["udp://203.0.113.53:53#EXIT"];
        if (process.env.PROFILE_EGRESS_DEBUG === "1") config["log-level"] = "debug";
        return config;
      },
    });
    stage = "pending-egress-revocation";
    const startingRace = api(
      "/egress/fixture-race/start",
      "POST",
      {
        node: { ...nodes.A, server: raceNetwork.hostIp },
      },
      500,
    );
    void startingRace.catch(() => {});
    for (let attempt = 0; ; attempt++) {
      if (
        await stat("/tmp/profile-egress-race-ready").then(
          () => true,
          () => false,
        )
      )
        break;
      assert.ok(attempt < 200, "pending startup did not reach the route gate");
      await delay(50);
    }
    const deletingRace = api("/egress/fixture-race", "DELETE");
    await delay(500);
    await writeFile("/tmp/profile-egress-race-release", "release");
    await startingRace;
    await deletingRace;
    assert.ok(!(await command("ip", ["netns", "list"])).includes(raceNetwork.name));
    await assert.rejects(stat(`/run/remote-browser/${raceNetwork.name}`), { code: "ENOENT" });
    const revokedToken = createHmac("sha256", "disposable-smoke-secret-not-production")
      .update("node-fixture-race")
      .digest("hex");
    assert.equal(await proxyStatus(revokedToken), 407);
    assert.deepEqual(await api("/egress/fixture-race/status", "GET"), { status: "unchecked" });
    stage = "timezone-needs-running-exit";
    // No exit exists without a node: a lookup never starts one, nor answers from the host.
    assert.deepEqual(await api("/egress/deployment-default/timezone", "POST", undefined, 500), {
      error: "Browser network runtime failed",
    });
    assert.ok(
      !(await command("ip", ["netns", "list"])).includes(
        networkIdentity("node-deployment-default").name,
      ),
    );
    stage = "deleted-exit-lifecycle";
    // Deleting an exit removes its namespace and runtime directory (config.json holds the node's
    // credentials) along with its exit metadata, so the same id started again asks Geo afresh.
    const recreateNetwork = networkIdentity("node-fixture-recreate");
    const recreateNode = { ...nodes.A, server: recreateNetwork.hostIp };
    await api("/egress/fixture-recreate/start", "POST", { node: recreateNode });
    metadataMatches(await api("/egress/fixture-recreate/timezone", "POST"), exitMetadata["exit-A"]);
    const recreateGeo = counts.A.geo;
    await api("/egress/fixture-recreate", "DELETE");
    assert.ok(!(await command("ip", ["netns", "list"])).includes(recreateNetwork.name));
    await assert.rejects(stat(`/run/remote-browser/${recreateNetwork.name}`), { code: "ENOENT" });
    assert.deepEqual(await api("/egress/fixture-recreate/timezone", "POST", undefined, 500), {
      error: "Browser network runtime failed",
    });
    await api("/egress/fixture-recreate/start", "POST", { node: recreateNode });
    metadataMatches(await api("/egress/fixture-recreate/timezone", "POST"), exitMetadata["exit-A"]);
    assert.equal(counts.A.geo, recreateGeo + 1, "a recreated exit probes its exit again");
    await api("/egress/fixture-recreate", "DELETE");
    await assert.rejects(stat(`/run/remote-browser/${recreateNetwork.name}`), { code: "ENOENT" });
    stage = "independent-exits";
    const startedA = await api("/egress/fixture-a/start", "POST", { node: nodes.A });
    const initialGeo = counts.A.geo;
    const zones = await Promise.all([
      api("/egress/fixture-a/timezone", "POST"),
      api("/egress/fixture-a/timezone", "POST"),
    ]);
    zones.forEach((value) => metadataMatches(value, exitMetadata["exit-A"]));
    assert.equal(counts.A.geo, initialGeo + 1, "concurrent timezone lookups share one Geo request");
    const startedB = await api("/egress/fixture-b/start", "POST", { node: nodes.B });
    const nsA = networkIdentity("node-fixture-a"),
      nsB = networkIdentity("node-fixture-b");
    assert.notEqual(nsA.name, nsB.name);
    assert.notEqual(startedA.proxyUrl, startedB.proxyUrl);
    const directResult = await command("ip", [
      "netns",
      "exec",
      nsA.name,
      "node",
      "-e",
      "fetch('http://203.0.113.10').then(r=>r.text()).then(console.log)",
    ]);
    assert.equal(directResult, "DIRECT-LEAK");
    const results = [];
    results.push(await childProbe("range", { exit: "exit-A", proxyUrl: startedA.proxyUrl }));
    results.push(await childProbe("network", { exit: "exit-A" }, nsA.name));
    results.push(await childProbe("network", { exit: "exit-B" }, nsB.name));
    // The IPv6-only B proxy works for Mihomo, while the browser cannot use the same link directly.
    results.push(await childProbe("blocked", { url: `http://[${nsB.hostIp6}]:11081/` }, nsB.name));
    results.push(await childProbe("range", { exit: "exit-A", proxyUrl: startedA.proxyUrl }));
    results.push(
      await childProbe("range", { exit: "exit-B", proxyUrl: startedB.externalProxyUrl }),
    );
    const denied = await new Promise((done, fail) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: 8781,
          path: "http://203.0.113.10/",
          headers: { "proxy-authorization": `Basic ${Buffer.from("wrong:x").toString("base64")}` },
        },
        (r) => {
          r.resume();
          done(r.statusCode);
        },
      );
      req.once("error", fail);
      req.end();
    });
    assert.equal(denied, 407);
    await command("ip", [
      "-n",
      nsA.name,
      "route",
      "del",
      "table",
      "201",
      "default",
      "dev",
      "profile0",
    ]);
    await childProbe("blocked", {}, nsA.name);
    await command("ip", [
      "-n",
      nsA.name,
      "route",
      "add",
      "table",
      "201",
      "default",
      "dev",
      "profile0",
    ]);
    stage = "fresh-exit-health";
    assert.deepEqual(await api("/egress/fixture-b/status", "GET"), { status: "unchecked" });
    const checkedB = await api("/egress/fixture-b/check", "POST");
    const { status: initialStatus, ...initialMetadata } = checkedB;
    assert.equal(initialStatus, "healthy");
    metadataMatches(initialMetadata, exitMetadata["exit-B"]);
    const beforeRead = counts.B.geo;
    assert.deepEqual(await api("/egress/fixture-b/status", "GET"), checkedB);
    assert.equal(counts.B.geo, beforeRead, "status reads do not probe");
    counts.B.failGeo = true;
    const failedCheck = await api("/egress/fixture-b/check", "POST");
    assert.equal(failedCheck.status, "error");
    assert.equal(failedCheck.error, "出口地区查询服务返回 HTTP 429，请稍后重试");
    assert.equal(failedCheck.exitIp, undefined);
    delete counts.B.failGeo;
    const healthyAgain = await api("/egress/fixture-b/check", "POST");
    assert.equal(healthyAgain.status, "healthy");
    assert.ok(healthyAgain.checkedAt > checkedB.checkedAt);

    stage = "automatic-egress-recovery";
    await killExit(nsB.name);
    await delay(100);
    assert.equal(await proxyStatus(new URL(startedB.externalProxyUrl).username), 407);
    await childProbe("range", { exit: "exit-A", proxyUrl: startedA.proxyUrl });
    await waitHealth("fixture-b", (value) => value.status === "healthy");
    // The saved token works after automatic recovery without another start request.
    await childProbe("range", { exit: "exit-B", proxyUrl: startedB.externalProxyUrl });
    await childProbe("network", { exit: "exit-B" }, nsB.name);

    stage = "recovery-cancelled-by-config-change";
    await killExit(nsB.name);
    await delay(100);
    const changed = await api("/egress/fixture-b/start", "POST", {
      node: { ...nodes.A, server: nsB.hostIp },
    });
    assert.equal(changed.externalProxyUrl, startedB.externalProxyUrl);
    await delay(1500);
    assert.equal(
      (await api("/egress/fixture-b/check", "POST")).exitIp,
      exitMetadata["exit-A"].exitIp,
    );
    await childProbe("range", { exit: "exit-A", proxyUrl: startedB.externalProxyUrl });
    await api("/egress/fixture-b/start", "POST", { node: nodes.B });

    stage = "bounded-egress-recovery";
    await api("/egress/fixture-retry/start", "POST", {
      node: { ...nodes.A, server: retryNetwork.hostIp },
    });
    await writeFile("/tmp/profile-egress-retry-fail", "fail");
    await killExit(retryNetwork.name);
    await waitHealth("fixture-retry", (value) => value.error === "出口恢复失败，请检查节点后重试");
    assert.equal(
      (await readFile("/tmp/profile-egress-retry-attempts", "utf8")).trim().split("\n").length,
      4,
    );
    await rm("/tmp/profile-egress-retry-fail");
    await delay(1200);
    assert.ok(!(await command("ip", ["netns", "list"])).includes(retryNetwork.name));
    await api("/egress/fixture-retry", "DELETE");

    stage = "recovery-cancelled-by-delete";
    await killExit(nsB.name);
    await delay(100);
    await api("/egress/fixture-b", "DELETE");
    await delay(1500);
    assert.ok(!(await command("ip", ["netns", "list"])).includes(nsB.name));
    assert.equal(await proxyStatus(new URL(startedB.externalProxyUrl).username), 407);
    await api("/egress/fixture-b/start", "POST", { node: nodes.B });
    if (process.env.PROFILE_EGRESS_STOCK_CPA === "1") {
      stage = "stock-cpa-authenticated-proxy";
      await stockCpaProbe(startedA.externalProxyUrl);
    }
    const browserArgs = [
      "--no-first-run",
      "--password-store=basic",
      "--enable-unsafe-extension-debugging",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
    ];
    const browserProfiles = {
      A: { id: "smoke-browser", exit: "exit-A", directory: "/data/browser-a", node: nodes.A },
      B: { id: "smoke-browser-b", exit: "exit-B", directory: "/data/browser-b", node: nodes.B },
    };
    const startBrowser = async (profile, env = {}, headful = false) => {
      const value = await api(`/browsers/${profile.id}/start`, "POST", {
        node: {
          ...profile.node,
          server: networkIdentity(`browser-${profile.id}`)[
            profile.node.server.includes(":") ? "hostIp6" : "hostIp"
          ],
        },
        options: {
          userDataDir: profile.directory,
          engine:
            process.env.PROFILE_EGRESS_ALIASMODE === "1" && profile.exit === "exit-B"
              ? "aliasmode"
              : "chromium",
          args: [
            ...(headful ? [] : ["--headless=new"]),
            ...browserArgs,
            ...(process.env.PROFILE_EGRESS_ALIASMODE === "1" && profile.exit === "exit-B"
              ? ["--fingerprint=egress-smoke-b", "--fingerprint-platform=windows"]
              : []),
          ],
          env,
        },
      });
      const { timeZone, exitCity, exitCountry, exitIp, checkedAt } = value;
      metadataMatches(
        { timeZone, exitCity, exitCountry, exitIp, checkedAt },
        exitMetadata[profile.exit],
      );
      return value;
    };
    stage = "failed-geo-cleanup";
    const failedNetwork = networkIdentity("browser-smoke-geo-failure");
    const beforeFailure = { A: counts.A.geo, B: counts.B.geo };
    counts.B.failGeo = true;
    try {
      const failed = await api(
        "/browsers/smoke-geo-failure/start",
        "POST",
        {
          node: { ...nodes.B, server: failedNetwork.hostIp },
          options: {
            userDataDir: "/data/browser-b",
            args: ["--headless=new", ...browserArgs],
            env: {},
          },
        },
        503,
      );
      assert.equal(failed.code, "EXIT_LOOKUP");
      assert.ok(!(await command("ip", ["netns", "list"])).includes(failedNetwork.name));
      await assert.rejects(stat(`/run/remote-browser/${failedNetwork.name}`), { code: "ENOENT" });
      assert.equal(
        counts.A.geo,
        beforeFailure.A,
        "failed B lookup must not fall back to another exit",
      );
      assert.equal(
        counts.B.geo,
        beforeFailure.B + 1,
        "the failed provider is queried once without retry",
      );
    } finally {
      delete counts.B.failGeo;
    }
    stage = "simultaneous-browser-timezones";
    const beforeConcurrent = { A: counts.A.geo, B: counts.B.geo };
    const initialBrowsers = await Promise.all(
      Object.values(browserProfiles).map((profile) => startBrowser(profile)),
    );
    for (const [key, profile] of Object.entries(browserProfiles)) {
      const other = key === "A" ? "B" : "A";
      const hostname = `assets-${key.toLowerCase()}.egress.test`;
      const queries = (exit) => counts[exit].dnsNames?.[hostname] ?? 0;
      const before = { own: queries(key), other: queries(other) };
      const path = `/browsers/${profile.id}/resolve?hostname=${hostname}`;
      assert.deepEqual(await api(path, "GET"), [{ address: "203.0.113.10", family: 4 }]);
      assert.ok(queries(key) > before.own, "asset DNS must cross its selected exit");
      assert.equal(queries(other), before.other, "asset DNS must not use another profile's exit");
      const queried = queries(key);
      await api(path, "GET");
      assert.equal(queries(key), queried, "consecutive asset requests share the DNS result");
    }
    for (const [key, profile] of Object.entries(browserProfiles)) {
      const other = browserProfiles[key === "A" ? "B" : "A"];
      let browserPid;
      for (let attempt = 0; attempt < 100 && !browserPid; attempt++) {
        const pids = (
          await command("ip", ["netns", "pids", networkIdentity(`browser-${profile.id}`).name])
        )
          .split(/\s+/)
          .filter(Boolean);
        for (const pid of pids) {
          const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
          if (
            args.includes("--inside") &&
            args.includes(profile.directory) &&
            (await stat(`/proc/${pid}/root/C:/zoom-extension`).then(
              () => true,
              () => false,
            ))
          )
            browserPid = pid;
        }
        if (!browserPid) await delay(50);
      }
      assert.ok(browserPid, "isolated browser process should start");
      await command("setpriv", [
        "--reuid=10001",
        "--regid=10001",
        "--clear-groups",
        "node",
        "-e",
        "require('node:fs').writeFileSync(process.argv[1]+'/zoom-extension/marker-'+process.argv[2],process.argv[2])",
        profile.directory,
        profile.directory.split("/").at(-1),
      ]);
      await command("nsenter", [
        "--target",
        browserPid,
        "--mount",
        "--",
        "setpriv",
        "--reuid=10001",
        "--regid=10001",
        "--clear-groups",
        "node",
        "-e",
        `const fs=require('node:fs'),assert=require('node:assert/strict');
        const own=process.argv[1],other=process.argv[2];
        assert.equal(fs.readFileSync('/C:/zoom-extension/marker-'+own,'utf8'),own);
        assert.equal(fs.existsSync('/C:/zoom-extension/marker-'+other),false);
        assert.equal(fs.existsSync('/data/'+other+'/zoom-extension'),false);
        assert.throws(()=>fs.writeFileSync('/C:/zoom-extension/forbidden-write','x'),{code:'EROFS'});`,
        profile.directory.split("/").at(-1),
        other.directory.split("/").at(-1),
      ]);
    }
    assert.equal(counts.A.geo, beforeConcurrent.A + 1);
    assert.equal(counts.B.geo, beforeConcurrent.B + 1);
    const browserStatus = await api("/browsers/smoke-browser-b/status", "GET");
    assert.equal(browserStatus.exitIp, exitMetadata["exit-B"].exitIp);
    assert.equal(browserStatus.browserTimeZone, exitMetadata["exit-B"].timeZone);
    counts.B.metadata = exitMetadata["exit-A"];
    const rotated = await api("/browsers/smoke-browser-b/check", "POST");
    assert.equal(rotated.timeZone, exitMetadata["exit-A"].timeZone);
    assert.equal(rotated.browserTimeZone, exitMetadata["exit-B"].timeZone);
    delete counts.B.metadata;
    const initialClocks = await Promise.all(
      Object.values(browserProfiles).map((profile, index) =>
        childProbe("cdp", {
          socketPath: initialBrowsers[index].socketPath,
          exit: profile.exit,
          directory: profile.directory,
          persist: true,
        }),
      ),
    );
    results.push(...initialClocks);
    await Promise.all(
      Object.values(browserProfiles).map((profile) => api(`/browsers/${profile.id}`, "DELETE")),
    );
    for (const [iteration, key] of ["A", "B", "A", "A"].entries()) {
      stage = `browser-${key}-reopen-${iteration}`;
      const profile = browserProfiles[key],
        before = counts[key].geo;
      const browser = await startBrowser(profile);
      assert.equal(
        counts[key].geo,
        before + 1,
        "reopening a browser must probe its selected exit again",
      );
      results.push(
        await childProbe("cdp", {
          socketPath: browser.socketPath,
          exit: profile.exit,
          directory: profile.directory,
          persist: false,
        }),
      );
      await api(`/browsers/${profile.id}`, "DELETE");
    }
    stage = "browser-exit-death";
    const doomedProfile = { ...browserProfiles.B, id: "smoke-browser-death" };
    const doomedBrowser = await startBrowser(doomedProfile);
    const doomedNetwork = networkIdentity(`browser-${doomedProfile.id}`);
    await killExit(doomedNetwork.name);
    for (let attempt = 0; ; attempt++) {
      const exists = await stat(doomedBrowser.socketPath).then(
        () => true,
        () => false,
      );
      if (!exists) break;
      assert.ok(attempt < 100, "browser remained open after its exit died");
      await delay(100);
    }
    await api(`/browsers/${doomedProfile.id}`, "DELETE");
    assert.ok(!(await command("ip", ["netns", "list"])).includes(doomedNetwork.name));
    stage = "headful-private-x11";
    const display = await startPrivateDisplay();
    cleanups.push(display.close);
    const headful = await startBrowser(
      { ...browserProfiles.B, id: "smoke-headful" },
      display.env,
      true,
    );
    results.push({
      ...(await childProbe("cdp", {
        socketPath: headful.socketPath,
        exit: "exit-B",
        directory: browserProfiles.B.directory,
        persist: false,
      })),
      headful: true,
      privateXauthority: true,
    });
    await api("/browsers/smoke-headful", "DELETE");
    stage = "recovery-cancelled-by-shutdown";
    await killExit(nsB.name);
    await delay(100);
    await broker.close();
    broker = undefined;
    await delay(1500);
    assert.equal(await command("ip", ["netns", "list"]), "");
    assert.ok(counts.A.dns > 0 && counts.B.dns > 0);
    assert.ok(counts.A.udp > 0 && counts.B.udp > 0);
    assert.ok(counts.A.geo > 0 && counts.B.geo > 0);
    console.log(
      JSON.stringify({
        passed: true,
        independentExits: true,
        authenticatedProxy407: true,
        missingTunRouteBlocked: true,
        mihomoDeathBlocked: true,
        otherExitSurvives: true,
        stableTokenAfterRestart: true,
        automaticEgressRecovery: true,
        boundedRecovery: true,
        cancelledRecovery: ["delete", "config-change", "shutdown"],
        freshExitHealth: true,
        browserTimeZoneMismatchVisible: true,
        browserClosedAfterExitDeath: true,
        pendingEgressRevoked: true,
        deletedExitLifecycle: true,
        headfulPrivateX11: true,
        privateReadOnlyExtensionMounts: true,
        assetDnsUsesSelectedExit: true,
        extensionPerTabZoom: true,
        temporaryContextSameExit: true,
        selectedExitTimeZones: true,
        actualExitLocations: true,
        workerLocalTime: true,
        seasonalOffsets: true,
        defaultTimeZoneCached: true,
        defaultExitLocationCached: true,
        failedGeoCleaned: true,
        ...(process.env.PROFILE_EGRESS_STOCK_CPA === "1" ? { stockCpaProxy: true } : {}),
        counts,
        results,
      }),
    );
  } catch (error) {
    console.error("Isolated smoke stage", stage, "fixture counters", JSON.stringify(counts));
    for (const id of ["node-fixture-a", "node-fixture-b"]) {
      const info = networkIdentity(id);
      for (const args of [
        ["-n", info.name, "rule", "show"],
        ["-n", info.name, "route", "get", "203.0.113.10", "uid", "10001"],
        ["-n", info.name, "route", "show", "table", "all"],
        ["-n", info.name, "-s", "link", "show", "profile0"],
        ["netns", "exec", info.name, "iptables", "-nvL", "INPUT"],
        [
          "netns",
          "exec",
          info.name,
          "sysctl",
          "net.ipv4.conf.all.rp_filter",
          "net.ipv4.conf.profile0.rp_filter",
        ],
      ])
        console.error(await command("ip", args).catch(() => "namespace unavailable"));
    }
    if (process.env.PROFILE_EGRESS_SMOKE_KEEP === "1") {
      console.error("Keeping isolated runtime alive for diagnostics for 45 seconds");
      await delay(45_000);
    }
    throw error;
  } finally {
    await broker?.close();
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}
async function host() {
  if (process.env.PROFILE_EGRESS_SMOKE !== "1")
    throw new Error("Set PROFILE_EGRESS_SMOKE=1 to create a disposable runtime test container");
  const binary = resolve(process.env.PROFILE_EGRESS_MIHOMO ?? "/tmp/codex-mihomo-check/mihomo");
  assert.ok(
    (await stat(binary)).size > 50_000_000,
    "Pass a complete pinned Mihomo binary in PROFILE_EGRESS_MIHOMO",
  );
  const image =
    process.env.PROFILE_EGRESS_SMOKE_IMAGE ??
    (await command("docker", [
      "inspect",
      "remote-claude-browser-server-1",
      "--format",
      "{{.Image}}",
    ]));
  const work = await mkdtemp(join(tmpdir(), "profile-egress-smoke-"));
  const id = `profile-egress-smoke-${process.pid}-${Date.now()}`;
  let created = false;
  let cpaSourceCreated = false;
  try {
    await chmod(work, 0o755);
    for (const [source, name] of [
      [script, "profile-egress-smoke.mjs"],
      [
        fileURLToPath(new URL("../deploy/profile-network.sh", import.meta.url)),
        "profile-network.sh",
      ],
      [
        fileURLToPath(new URL("../deploy/browser-filesystem.sh", import.meta.url)),
        "browser-filesystem.sh",
      ],
      // browser-filesystem.sh installs the policies it finds beside itself.
      [
        fileURLToPath(new URL("../deploy/browser-policies.json", import.meta.url)),
        "browser-policies.json",
      ],
    ])
      await writeFile(join(work, name), await readFile(source), { mode: 0o644 });
    const require = createRequire(new URL("../packages/gateway/package.json", import.meta.url));
    await require("esbuild").build({
      entryPoints: ["browser-zoom", "extension"].map((name) =>
        fileURLToPath(new URL(`../packages/gateway/src/browser/${name}.ts`, import.meta.url)),
      ),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      outdir: work,
      outExtension: { ".js": ".mjs" },
      logLevel: "warning",
    });
    await require("esbuild").build({
      entryPoints: [
        fileURLToPath(new URL("../packages/gateway/src/egress/mihomo.ts", import.meta.url)),
      ],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: join(work, "config.mjs"),
      logLevel: "warning",
    });
    await require("esbuild").build({
      entryPoints: [fileURLToPath(new URL("../deploy/profile-broker.mjs", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["undici"],
      banner: {
        js: 'import { createRequire as __smokeRequire } from "node:module"; const require = __smokeRequire(import.meta.url);',
      },
      outfile: join(work, "profile-broker.mjs"),
      logLevel: "warning",
    });
    if (process.env.PROFILE_EGRESS_DEBUG === "1")
      await writeFile(
        join(work, "profile-broker.mjs"),
        (await readFile(join(work, "profile-broker.mjs"), "utf8"))
          .replaceAll('stdio: "ignore"', 'stdio: "inherit"')
          .replaceAll("error.code ?? error.name", "error.stderr ?? error.message"),
      );
    if (process.env.PROFILE_EGRESS_STOCK_CPA === "1") {
      await writeFile(
        join(work, "cpa-broker.mjs"),
        await readFile(new URL("../deploy/cpa-broker.mjs", import.meta.url)),
        { mode: 0o644 },
      );
      await chmod(join(work, "cpa-broker.mjs"), 0o644);
      await command("docker", [
        "create",
        "--name",
        `${id}-cpa-source`,
        "--entrypoint=/bin/true",
        process.env.CPA_BROKER_ENGINE_IMAGE ?? "remote-claude-browser-cpa:local",
      ]);
      cpaSourceCreated = true;
      await command("docker", [
        "cp",
        `${id}-cpa-source:/app/CLIProxyAPI`,
        join(work, "CLIProxyAPI"),
      ]);
      await chmod(join(work, "CLIProxyAPI"), 0o755);
      await command("docker", ["rm", `${id}-cpa-source`]);
      cpaSourceCreated = false;
    }
    for (const name of [
      "profile-egress-smoke.mjs",
      "profile-broker.mjs",
      "profile-network.sh",
      "config.mjs",
      "browser-zoom.mjs",
      "extension.mjs",
      "browser-policies.json",
    ])
      await chmod(join(work, name), 0o644);
    await chmod(join(work, "browser-filesystem.sh"), 0o755);
    await command("docker", ["network", "create", "--internal", id]);
    created = true;
    const args = [
      "run",
      "--name",
      id,
      "--rm",
      "--network",
      id,
      "--network-alias",
      "runtime-egress",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--security-opt=apparmor=remote-claude-browser",
      "--sysctl=net.ipv4.ip_forward=1",
      "--sysctl=net.ipv6.conf.all.forwarding=1",
      "--device=/dev/net/tun",
      "--memory=1g",
      "--cpus=1.5",
      "--pids-limit=512",
      "--env=EGRESS_TEST_PRIVATE_PROXY=1",
      "--env=TZ=Etc/UTC",
      `--env=PROFILE_EGRESS_STOCK_CPA=${process.env.PROFILE_EGRESS_STOCK_CPA ?? "0"}`,
      `--env=PROFILE_EGRESS_DEBUG=${process.env.PROFILE_EGRESS_DEBUG ?? "0"}`,
      `--env=PROFILE_EGRESS_SMOKE_KEEP=${process.env.PROFILE_EGRESS_SMOKE_KEEP ?? "0"}`,
      `--env=PROFILE_EGRESS_ALIASMODE=${process.env.FINGERPRINT_BROWSER_DIR ? "1" : "0"}`,
      ...[
        "CHOWN",
        "KILL",
        "NET_ADMIN",
        "SETGID",
        "SETUID",
        "SYS_ADMIN",
        "SYS_CHROOT",
        "DAC_READ_SEARCH",
      ].map((cap) => `--cap-add=${cap}`),
      "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      // A CI runner's few cores, where start-up races show (for example PROFILE_EGRESS_SMOKE_CPUS=0.6).
      ...(process.env.PROFILE_EGRESS_SMOKE_CPUS
        ? [`--cpus=${process.env.PROFILE_EGRESS_SMOKE_CPUS}`]
        : []),
      "--tmpfs=/data:rw,size=256m,uid=10001,gid=10001,mode=0700",
      "--mount=type=tmpfs,dst=/C:,tmpfs-mode=0755,tmpfs-size=1048576",
      "--tmpfs=/run/netns:rw,size=16m",
      "--tmpfs=/run/remote-browser:rw,size=32m",
      "--mount",
      `type=bind,src=${work},dst=/acceptance,readonly`,
      "--mount",
      `type=bind,src=${join(work, "profile-broker.mjs")},dst=/app/profile-egress-broker.mjs,readonly`,
      "--mount",
      `type=bind,src=${binary},dst=/usr/local/bin/mihomo,readonly`,
      ...(process.env.FINGERPRINT_BROWSER_DIR
        ? [
            "--mount",
            `type=bind,src=${resolve(process.env.FINGERPRINT_BROWSER_DIR)},dst=/usr/local/lib/aliasmode,readonly`,
          ]
        : []),
      "--entrypoint=node",
      image,
      "/acceptance/profile-egress-smoke.mjs",
      "--inside",
    ];
    await new Promise((done, fail) => {
      const child = spawn("docker", args, { stdio: "inherit" });
      child.once("error", fail);
      child.once("exit", (code) =>
        code === 0 ? done() : fail(new Error(`Runtime smoke container exited ${code}`)),
      );
    });
  } finally {
    if (cpaSourceCreated) await command("docker", ["rm", "--force", `${id}-cpa-source`]);
    await command("docker", ["rm", "--force", id]).catch(() => {});
    if (created) await command("docker", ["network", "rm", id]);
    await rm(work, { recursive: true, force: true });
  }
}
if (process.argv[2] === "--probe")
  console.log(JSON.stringify(await probe(process.argv[3], await readInput())));
else if (process.argv[2] === "--inside") await inside();
else await host();
