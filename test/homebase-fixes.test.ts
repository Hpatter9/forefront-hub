import { describe, expect, it } from "vitest";
import { homebaseFixes, reminders } from "../src/workflows/reminders.js";
import { pullJob } from "../src/workflows/pull.js";
import { testHub } from "./helpers.js";

describe("Fix in Homebase", () => {
  it("flags a missing adjuster, one Keystone only found in emails, a proposal sent at the wrong stage, and a signed agreement", async () => {
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { stage: "Estimating", insurance: "claim", carrier: "State Farm", claimNumber: "06-X", adjuster: { name: "", email: "", phone: "" }, homebaseAdjuster: "" });
    let f = homebaseFixes(hub.jobs.get(9001));
    expect(f.map((x) => x.title)).toEqual(["Adjuster email missing"]);
    hub.jobs.upsert(9001, { adjuster: { name: "Raj", email: "raj@sf.example", phone: "" }, pulse: { adjusterGuess: { name: "Raj", email: "raj@sf.example", why: "wrote about the claim" } } });
    hub.jobs.upsert(9001, { sendoff: { ...hub.jobs.get(9001).sendoff, sentAt: "2026-11-10T16:00:00Z" } });
    f = homebaseFixes(hub.jobs.get(9001));
    expect(f.map((x) => [x.title, x.toStage])).toEqual([["Adjuster isn't in Homebase", undefined], ["Stage says Estimating, but the proposal went out", "Proposal Submitted"]]);
    hub.jobs.upsert(9001, { stage: "Proposal Submitted" });
    hub.jobs.log(9001, 'Draft (handoff) "Project Handoff" to sam@example.com: agreement signed 2026-11-20');
    f = homebaseFixes(hub.jobs.get(9001));
    expect(f.at(-1)).toMatchObject({ title: "Agreement signed, stage still Proposal Submitted", toStage: "Job Won" });
    expect(reminders(hub).filter((r) => r.kind === "fix" && r.jobNumber === 9001).length).toBe(f.length);
  });

  it("Fix it puts the adjuster in Homebase, checks it took, and the item goes away", async () => {
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { stage: "Estimating", insurance: "claim", carrier: "State Farm", claimNumber: "06-X", adjuster: { name: "Raj Patel", email: "raj@sf.example", phone: "" }, homebaseAdjuster: "", pulse: { adjusterGuess: { name: "Raj Patel", email: "raj@sf.example", why: "wrote about the claim" } } });
    expect(homebaseFixes(hub.jobs.get(9001)).map((x) => x.fix)).toEqual(["adjuster"]);
    const hb = hub.homebase as any;
    const real = hb.getJob.bind(hb);
    hb.createContact = async () => ({ id: "c-raj" });
    hb.updateFields = async () => ({ adjuster1: { ok: true } });
    hb.getJob = async (n: number) => { const d = await real(n); return { ...d, contacts: [...d.contacts.filter((c: any) => c.role !== "adjuster"), { role: "adjuster", name: "Raj Patel", email: "raj@sf.example", phone: "" }] }; };
    const { setAdjuster } = await import("../src/workflows/fields.js");
    expect(await setAdjuster(hub, 9001, 1, { first: "Raj", last: "Patel", email: "raj@sf.example" })).toBe("c-raj");
    expect(hub.jobs.get(9001)).toMatchObject({ homebaseAdjuster: "raj@sf.example", pulse: { adjusterGuess: null } });
    expect(homebaseFixes(hub.jobs.get(9001))).toEqual([]);
  });

  it("says nothing about a job where Homebase is right", async () => {
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { stage: "Estimating", insurance: "oop", carrier: "", claimNumber: "" });
    expect(homebaseFixes(hub.jobs.get(9001))).toEqual([]);
  });
});
