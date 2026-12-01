import { describe, expect, it } from "vitest";
import { coverNote, coveringJobs, covering, isPmJob, setCovering } from "../src/workflows/covering.js";
import { briefItems, waitingOnInsurance } from "../src/workflows/reminders.js";
import { testHub } from "./helpers.js";

describe("waiting on insurance", () => {
  it("lists claim jobs with the adjuster, quietest first, and leaves out-of-pocket jobs", () => {
    const { hub } = testHub();
    const ago = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
    hub.jobs.upsert(7001, { name: "Quiet", stage: "Proposal Submitted", stageSince: ago(20), insurance: "claim", carrier: "Example Mutual", adjuster: { name: "Alex Adjuster", email: "alex@carrier.example", phone: "3035550100" } });
    hub.jobs.upsert(7002, { name: "Recent", stage: "Supplement", stageSince: ago(3), insurance: "claim", adjuster: { name: "Bo Adjuster", email: "bo@carrier.example", phone: "" } });
    hub.jobs.upsert(7003, { name: "Cash", stage: "Proposal Submitted", stageSince: ago(30), insurance: "oop", adjuster: { name: "Cy", email: "cy@x.example", phone: "" } });
    hub.jobs.upsert(7004, { name: "Early", stage: "Estimating", stageSince: ago(30), insurance: "claim", adjuster: { name: "Di", email: "di@x.example", phone: "" } });
    const w = waitingOnInsurance(hub);
    expect(w.map((x) => x.name)).toEqual(["Quiet", "Recent"]);
    expect(w[0]).toMatchObject({ days: 20, carrier: "Example Mutual", adjuster: { phone: "3035550100" } });
  });
});

describe("covering for the PM", () => {
  it("is off until turned on, then lists her jobs and tells the AI her production work is Hunter's", () => {
    const { hub } = testHub();
    hub.jobs.upsert(8001, { name: "Hers", stage: "Work In Progress", team: { projectManager: "Shannon Hoag", estimator: "", owner: "" }, pulse: { waiting: { from: "Dana", subject: "Start date?", at: new Date().toISOString(), threadId: "t1" } } as any });
    hub.jobs.upsert(8002, { name: "Won, no PM yet", stage: "Job Won" });
    hub.jobs.upsert(8003, { name: "Someone else's", stage: "Scheduling", team: { projectManager: "Pat Other", estimator: "", owner: "" } });
    hub.jobs.upsert(8004, { name: "Estimating", stage: "Estimating" });
    expect(covering(hub).on).toBe(false);
    expect(coverNote(hub)).toBe("");
    setCovering(hub, true);
    expect(covering(hub)).toMatchObject({ on: true, pm: "Shannon Hoag" });
    expect(coveringJobs(hub).map((j) => j.name)).toEqual(["Hers", "Won, no PM yet"]);
    expect(coveringJobs(hub)[0].waiting).toMatchObject({ from: "Dana", threadId: "t1" });
    expect(coverNote(hub)).toMatch(/covering for Shannon Hoag/);
    expect(isPmJob(hub.jobs.get(8003), "Shannon Hoag")).toBe(false);
    setCovering(hub, false);
    expect(coverNote(hub)).toBe("");
  });

  it("keeps her jobs' follow-ups in the brief while covering", () => {
    const r = { kind: "followup", stage: "Work In Progress", days: 3, jobNumber: 1, name: "x", title: "", detail: "" } as any;
    expect(briefItems([r]).items).toHaveLength(0);
    expect(briefItems([r], { coveringPm: true }).items).toHaveLength(1);
  });
});
