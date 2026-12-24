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
        { sendBrowser, attachExtension },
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
    },
  );

  it("replaces what an older gateway left in the folder, which stays the same folder", async () => {
    const directory = await folder();
    await writeFile(join(directory, "worker.js"), "old");
    await mkdir(join(directory, "old"));
    const { ino } = await stat(directory);
    const install = () => installExtension({ sendBrowser: async () => ({ id: "x" }) }, directory);
    await install();
    const files = await readdir(directory);
    expect(files).toEqual(["manifest.json", expect.stringMatching(/^worker-[0-9a-f]{12}\.js$/)]);
    await install();
    expect(await readdir(directory)).toEqual(files);
    expect((await stat(directory)).ino).toBe(ino);
  });

  it("is refused where the browser cannot load one", async () => {
    await expect(installExtension({}, await folder())).rejects.toThrow("no root session");
  });
});
