import { describe, expect, it } from "vitest";
import { fixTeams, teamChanges } from "../src/workflows/teamFix.js";
import { testHub } from "./helpers.js";

describe("every recon job: Hunter estimator, Shannon PM", () => {
  const setup = () => {
    const t = testHub();
    t.hub.cfg.homebase.me = "Hunter Patterson";
    t.hub.cfg.handoff.pmName = "Shannon Hoag";
    t.hub.jobs.upsert(3249, { name: "Lawrence", stage: "Proposal Submitted", team: { estimator: "", projectManager: "Shannon Hoag", owner: "Erick Quintana" } });
    t.hub.jobs.upsert(3226, { name: "Augustine", stage: "Proposal Submitted", team: { estimator: "Hunter Patterson", projectManager: "Erick Quintana", owner: "" } });
    t.hub.jobs.upsert(3234, { name: "Williams", stage: "Proposal Submitted", team: { estimator: "Hunter Patterson", projectManager: "Shannon Hoag", owner: "" } });
    const writes: [number, Record<string, unknown>][] = [];
    (t.hub.homebase as any).updateFields = async (n: number, c: Record<string, unknown>) => { writes.push([n, c]); return Object.fromEntries(Object.keys(c).map((k) => [k, { ok: true }])); };
    return { ...t, writes };
  };

  it("lists only what's wrong and, after one Yes, sets just those fields", async () => {
    const t = setup();
    expect(teamChanges(t.hub).map((c) => [c.jobNumber, Object.keys(c.changes)])).toEqual([[3249, ["estimator"]], [3226, ["projectManager"]]]);
    expect(await fixTeams(t.hub, { now: true })).toMatchObject({ changed: 2, refused: [] });
    expect(t.writes).toEqual([[3249, { estimator: "Hunter Patterson" }], [3226, { projectManager: "Shannon Hoag" }]]);
    expect(teamChanges(t.hub)).toEqual([]);
  });

  it("a No isn't asked again until the list changes, and Homebase's refusals are reported", async () => {
    const t = setup();
    (t.approver as any).answer = false;
    expect(await fixTeams(t.hub)).toMatchObject({ asked: true, changed: 0 });
    expect(await fixTeams(t.hub)).toMatchObject({ asked: false });
    (t.approver as any).answer = true;
    (t.hub.homebase as any).updateFields = async () => ({ projectManager: { ok: false, message: "unknown field" }, estimator: { ok: true } });
    const r = await fixTeams(t.hub, { now: true });
    expect(r.refused.join(" ")).toMatch(/PM \(unknown field\)/);
  });
});
