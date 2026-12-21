import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

// The temp folder on C: and Keystone's data on Google Drive's G:, where Windows refuses a plain rename.
vi.mock("node:fs", async (real) => {
  const fs = await real<typeof import("node:fs")>();
  return { ...fs, renameSync: (from: string, to: string) => { if (from.includes("other-drive")) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }); fs.renameSync(from, to); } };
});

it("attaches a file from the PC when the data folder is on another drive", async () => {
  const { keepUpload, uploadsDir } = await import("../src/workflows/compose.js");
  const { testHub } = await import("./helpers.js");
  const { hub } = testHub();
  const tmp = path.join(mkdtempSync(path.join(os.tmpdir(), "other-drive-")), "file");
  writeFileSync(tmp, "hello");
  const up = keepUpload(hub, tmp, "notes.txt");
  expect(readFileSync(path.join(uploadsDir(hub), up.upload), "utf8")).toBe("hello");
  expect(existsSync(tmp)).toBe(false);
});
