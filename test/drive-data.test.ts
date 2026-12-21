import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyInto, useNewer } from "../src/cli/driveData.js";
import { loadConfig } from "../src/core/config.js";
import { otherPcUsing, stampInUse } from "../src/workflows/inUse.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "ks-drive-"));

describe("Keystone's data in Google Drive", () => {
  it("reads the data folder from HUB_DATA_DIR and keeps this PC's own folder separate", () => {
    const c = loadConfig({ HUB_MODE: "mock", HUB_DATA_DIR: "G:\\My Drive\\Keystone\\Data" }, "/tmp/ks-root");
    expect(c.stateDir).toBe("G:\\My Drive\\Keystone\\Data");
    expect(c.localDir).toBe(path.join("/tmp/ks-root", ".hub"));
    expect(loadConfig({ HUB_MODE: "mock" }, "/tmp/ks-root").stateDir).toBe(path.join("/tmp/ks-root", ".hub"));
  });

  it("copies into Drive without replacing what's there, and leaves this PC's tools behind", () => {
    const from = tmp(), to = tmp();
    mkdirSync(path.join(from, "iphone-tools"), { recursive: true });
    writeFileSync(path.join(from, "iphone-tools", "python.exe"), "x");
    writeFileSync(path.join(from, "contacts.json"), "from this pc");
    writeFileSync(path.join(from, "game.json"), "from this pc");
    writeFileSync(path.join(to, "game.json"), "already in drive");
    copyInto(from, to, new Set(["iphone-tools"]));
    expect(readFileSync(path.join(to, "contacts.json"), "utf8")).toBe("from this pc");
    expect(readFileSync(path.join(to, "game.json"), "utf8")).toBe("already in drive");
    expect(existsSync(path.join(to, "iphone-tools"))).toBe(false);
    expect(readFileSync(path.join(from, "game.json"), "utf8")).toBe("from this pc"); // nothing removed from the PC
  });

  it("gives names Drive refuses a safe one and keeps going (the folder ending in a dot that stopped the first move)", async () => {
    const from = tmp(), to = tmp();
    const bad = path.join(from, "3237 Ross", "email", "attachments", "2026-11-23 Re Dad's garage repair - 6654 S. Webster St.");
    mkdirSync(bad, { recursive: true }); // Linux allows the trailing dot; Drive's G: drive on Windows doesn't
    writeFileSync(path.join(bad, "photo.jpg"), "x");
    writeFileSync(path.join(from, "3237 Ross", "job.json"), "{}");
    const r = copyInto(from, to);
    expect(r.failed).toEqual([]);
    expect(r.copied).toBe(2);
    expect(r.renamed.map((x) => x.to)).toEqual(["2026-11-23 Re Dad's garage repair - 6654 S. Webster St"]);
    expect(readFileSync(path.join(to, "3237 Ross", "email", "attachments", "2026-11-23 Re Dad's garage repair - 6654 S. Webster St", "photo.jpg"), "utf8")).toBe("x");
    // Run again (after a stop): nothing copied twice.
    expect(copyInto(from, to).copied).toBe(0);
    const { safeFileName } = await import("../src/core/fileName.js");
    expect(safeFileName("Re: St.  ")).toBe("Re_ St");
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("...")).toBe("file");
    expect(safeFileName("a".repeat(300) + ".pdf").endsWith(".pdf")).toBe(true);
  });

  it("moving again after more work here: lists what's newer on this PC, and replaces it only when asked, keeping Drive's copy", () => {
    const from = tmp(), to = tmp(), later = new Date(Date.now() + 60_000);
    writeFileSync(path.join(from, "job.json"), "stage: Estimating");
    writeFileSync(path.join(from, "same.json"), "same");
    writeFileSync(path.join(from, "drive-newer.json"), "old");
    expect(copyInto(from, to).newer).toEqual([]);
    writeFileSync(path.join(from, "job.json"), "stage: Proposal Submitted");
    utimesSync(path.join(from, "job.json"), later, later);
    utimesSync(path.join(from, "same.json"), later, later); // touched, not changed
    writeFileSync(path.join(to, "drive-newer.json"), "worked on in Drive");
    utimesSync(path.join(to, "drive-newer.json"), later, later);
    const r = copyInto(from, to);
    expect(r).toMatchObject({ copied: 0, newer: [{ from: path.join(from, "job.json"), to: path.join(to, "job.json") }] });
    expect(readFileSync(path.join(to, "job.json"), "utf8")).toBe("stage: Estimating");
    expect(useNewer(r.newer, "202612211200")).toEqual({ replaced: 1, failed: [] });
    expect(readFileSync(path.join(to, "job.json"), "utf8")).toBe("stage: Proposal Submitted");
    expect(readFileSync(path.join(to, "job.json.drive-copy-202612211200"), "utf8")).toBe("stage: Estimating");
  });

  it("notices another PC using the same data, and not a stale stamp or itself", () => {
    const d = tmp(), now = Date.parse("2026-11-25T18:00:00Z");
    stampInUse(d, "OFFICE-PC", new Date(now - 5 * 60_000));
    expect(otherPcUsing(d, "LAPTOP", now)).toMatchObject({ host: "OFFICE-PC" });
    expect(otherPcUsing(d, "OFFICE-PC", now)).toBeNull();
    expect(otherPcUsing(d, "LAPTOP", now + 60 * 60_000)).toBeNull();
  });
});
