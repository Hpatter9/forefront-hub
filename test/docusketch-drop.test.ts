import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addFile } from "../src/workflows/uploads.js";
import { sketchFiles } from "../src/workflows/dossier.js";
import { pullJob } from "../src/workflows/pull.js";
import { testHub } from "./helpers.js";

describe("DocuSketch files dropped on the Estimator tab", () => {
  it("go in the sketch folder (so the hand-off to Claude sends them), but Keystone's own estimate files still go home", async () => {
    const { hub } = testHub(true);
    await pullJob(hub, 9001);
    const plan = await addFile(hub, 9001, "123 Main St.pdf", Buffer.from("%PDF-1.4"), { toHomebase: false, docusketch: true });
    const img = await addFile(hub, 9001, "Kitchen.jpg", Buffer.from("x"), { toHomebase: false, docusketch: true });
    expect([plan.sub, img.sub]).toEqual(["sketch", "sketch"]);
    expect(sketchFiles(hub, 9001)).toEqual(expect.arrayContaining(["sketch/123 Main St.pdf", "sketch/Kitchen.jpg"]));
    const est = await addFile(hub, 9001, "Sample - Reconstruction Estimate.pdf", Buffer.from("%PDF"), { toHomebase: false, docusketch: true });
    expect(est.sub).toBe("estimate");
    // Without the flag (dragged anywhere else) nothing changes.
    expect((await addFile(hub, 9001, "Other.jpg", Buffer.from("x"), { toHomebase: false })).sub).toBe("photos");
    expect(existsSync(hub.jobs.path(9001, "sketch", "Kitchen.jpg"))).toBe(true);
  });
});
