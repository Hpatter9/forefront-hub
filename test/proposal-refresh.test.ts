import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { proposalFiles, refreshProposal } from "../src/workflows/proposalRefresh.js";
import { ESTIMATOR_DIR, PYTHON, testHub } from "./helpers.js";

describe("Homebase's proposal amount follows the newest estimate", () => {
  const pdfs = (() => {
    const out = mkdtempSync(path.join(os.tmpdir(), "prop-"));
    execFileSync(PYTHON, [path.join(ESTIMATOR_DIR, "skill/forefront-estimate/scripts/render.py"), "fixtures/estimate-sample.json", "--out", out]);
    return out;
  })();

  const setup = () => {
    const t = testHub();
    t.hub.jobs.upsert(9001, { name: "Sample", stage: "Proposal Submitted", money: { proposal: 400, proposalAt: "2026-11-01", contract: null } });
    // The check reads Homebase itself before asking, so the made-up Homebase has the job at the same stage and amount.
    Object.assign(t.homebase.jobs.find((j) => j.jobNumber === 9001)!, { stage: "Proposal Submitted", proposalAmount: 400, proposalSubmittedAt: "2026-11-01" });
    const hb = t.hub.jobs.path(9001, "homebase");
    mkdirSync(hb, { recursive: true });
    copyFileSync(path.join(pdfs, "Sample - Reconstruction Estimate.pdf"), path.join(hb, "Sample - Reconstruction Estimate.pdf"));
    writeFileSync(path.join(hb, "index.json"), JSON.stringify({ d1: { file: "Sample - Reconstruction Estimate.pdf", sha256: "x", createdAt: "2026-11-20T16:00:00Z", title: "Estimate" } }));
    return t;
  };

  it("reads the newest estimate on Homebase and, after a Yes, updates the amount; it doesn't ask twice", async () => {
    const t = setup();
    expect(proposalFiles(t.hub, 9001).map((p) => p.where)).toEqual(["on the job in Homebase"]);
    expect(await refreshProposal(t.hub, 9001)).toBe("updated");
    const set = (t.homebase as any).writes.find((w: any) => w.op === "setProposal");
    expect(set).toBeTruthy();
    expect(t.hub.jobs.get(9001).money.proposal).toBeGreaterThan(500);
    expect(await refreshProposal(t.hub, 9001)).toBe("same");
  });

  it("asks only at Proposal Submitted, and a No isn't asked again for the same file", async () => {
    const t = setup();
    t.hub.jobs.upsert(9001, { stage: "Job Won" });
    expect(await refreshProposal(t.hub, 9001)).toBe("not-at-stage");
    t.hub.jobs.upsert(9001, { stage: "Proposal Submitted" });
    (t.approver as any).answer = false;
    expect(await refreshProposal(t.hub, 9001)).toBe("skipped");
    (t.approver as any).answer = true;
    expect(await refreshProposal(t.hub, 9001)).toBe("skipped");
    expect(t.hub.jobs.get(9001).money.proposal).toBe(400);
  });
});
