import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { ScratchDirectory } from "./scratch-directory.test-util";

it("goes while a browser that was told to close still writes to it", async () => {
  const scratch = await ScratchDirectory.make("scratch-directory-test");
  const writer = spawn(process.execPath, [
    "-e",
    `const { mkdirSync, writeFileSync } = require("node:fs");
     process.on("SIGTERM", () => {});
     for (let n = 0, end = Date.now() + 10_000; Date.now() < end; n++) {
       mkdirSync(process.argv[1] + "/profile/" + (n % 50), { recursive: true });
       writeFileSync(process.argv[1] + "/profile/" + (n % 50) + "/" + n, "");
     }`,
    scratch.path,
  ]);
  const ended = new Promise((done) => writer.once("exit", (_code, signal) => done(signal)));
  await vi.waitFor(() => expect(existsSync(`${scratch.path}/profile/40`)).toBe(true));
  writer.kill("SIGTERM");
  await scratch.remove();
  expect(await ended).toBe("SIGKILL");
  expect(existsSync(scratch.path)).toBe(false);
});
