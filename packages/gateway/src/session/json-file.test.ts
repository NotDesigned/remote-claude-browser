import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jsonFileWriter } from "./json-file";

describe("jsonFileWriter", () => {
  it("does nothing without a file", async () => {
    let read = false;
    await jsonFileWriter()(() => {
      read = true;
      return [];
    });
    expect(read).toBe(false);
  });

  it("writes owner-only, in call order, each with the state as it is when it runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "json-file-"));
    try {
      const file = join(dir, "store", "data.json");
      const write = jsonFileWriter(file);
      const state = { value: 1 };
      const first = write(() => ({ ...state }));
      state.value = 2;
      const second = write(() => ({ ...state }));
      state.value = 3;
      await Promise.all([first, second]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ value: 3 });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, "store"))).mode & 0o777).toBe(0o700);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails only the write that failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "json-file-"));
    try {
      const store = join(dir, "store");
      const write = jsonFileWriter(join(store, "data.json"));
      await writeFile(store, "blocks the directory");
      await expect(write(() => ({ value: 1 }))).rejects.toThrow();
      await rm(store);
      await write(() => ({ value: 2 }));
      expect(JSON.parse(await readFile(join(store, "data.json"), "utf8"))).toEqual({ value: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
