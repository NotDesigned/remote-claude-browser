import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installExtension } from "./extension";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zoom-extension-"));
  directories.push(directory);
  return directory;
}

describe("the gateway's extension in the browser", () => {
  it.each([undefined, "/C:/zoom-extension"])(
    "is written and loaded from its browser path %s",
    async (browserDirectory) => {
      const directory = await folder();
      const sendBrowser = vi.fn(async () => ({ id: "x" }));
      const attachExtension = vi.fn(async () => "session");
      const extension = await installExtension(
        { send: vi.fn(), sendBrowser, attachExtension },
        directory,
        browserDirectory,
      );
      const load = ["Extensions.loadUnpacked", { path: browserDirectory ?? directory }];
      expect(sendBrowser.mock.calls).toEqual([load]);
      expect(await extension.attach()).toBe("session");
      expect(attachExtension).toHaveBeenCalledWith("x");
      await extension.reload();
      expect(sendBrowser.mock.calls).toEqual([load, load]);

      const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
        permissions: string[];
        background: { service_worker: string };
      };
      expect(manifest.permissions).toEqual(["tabs", "debugger", "webAuthenticationProxy"]);
      const worker = await readFile(join(directory, manifest.background.service_worker), "utf8");
      expect(worker).toContain("zoomPage");
      expect(worker).toContain("webAuthenticationProxy");
      expect(worker).not.toContain("tabGroups");
    },
  );

  it("replaces what an older gateway left in the folder, which stays the same folder", async () => {
    const directory = await folder();
    await writeFile(join(directory, "worker.js"), "old");
    await mkdir(join(directory, "old"));
    const { ino } = await stat(directory);
    const install = () =>
      installExtension({ send: vi.fn(), sendBrowser: async () => ({ id: "x" }) }, directory);
    await install();
    const files = await readdir(directory);
    expect(files).toEqual(["manifest.json", expect.stringMatching(/^worker-[0-9a-f]{12}\.js$/)]);
    await install();
    expect(await readdir(directory)).toEqual(files);
    expect((await stat(directory)).ino).toBe(ino);
  });

  it("is refused where the browser cannot load one", async () => {
    await expect(installExtension({ send: vi.fn() }, await folder())).rejects.toThrow(
      "no root session",
    );
  });

  it("answers for the gateway, which leaves its worker alone again", async () => {
    const directory = await folder();
    const sendBrowser = vi.fn(async () => ({ id: "x" }));
    const send = vi.fn(async (): Promise<unknown> => ({ result: { value: 42 } }));
    const extension = await installExtension(
      { send, sendBrowser, attachExtension: async () => "session" },
      directory,
      undefined,
      true,
    );
    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
      permissions: string[];
    };
    expect(manifest.permissions).toEqual([
      "tabs",
      "debugger",
      "webAuthenticationProxy",
      "management",
      "tabGroups",
    ]);
    expect(await extension.call("async (a, b) => a + b", 'quo"te', "b")).toBe(42);
    expect(send).toHaveBeenCalledWith("session", "Runtime.evaluate", {
      expression: '(async (a, b) => a + b)("quo\\"te","b")',
      awaitPromise: true,
      returnByValue: true,
    });
    const detach = ["Target.detachFromTarget", { sessionId: "session" }];
    expect(sendBrowser.mock.calls.at(-1)).toEqual(detach);
    send.mockResolvedValueOnce({ result: {}, exceptionDetails: { text: "Uncaught" } });
    await expect(extension.call("fail")).rejects.toThrow("Uncaught");
    expect(sendBrowser.mock.calls.slice(-2)).toEqual([detach, detach]);
  });

  it("does not wait for a worker that is being stopped", async () => {
    vi.useFakeTimers();
    try {
      const extension = await installExtension(
        {
          send: () => new Promise(() => {}),
          sendBrowser: async () => ({ id: "x" }),
          attachExtension: async () => "session",
        },
        await folder(),
      );
      const refused = expect(extension.call("ask")).rejects.toThrow("did not answer");
      await vi.advanceTimersByTimeAsync(3_000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });
});
