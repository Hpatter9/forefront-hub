import { describe, expect, it } from "vitest";
import { accessOf } from "../src/connectors/homebase/api.js";
import { DocuSketch } from "../src/connectors/docusketch/index.js";
import { pullJob } from "../src/workflows/pull.js";
import { testHub } from "./helpers.js";

describe("pulling a job from Homebase", () => {
  it("clears a lockbox or gate code that was cleared in Homebase", async () => {
    const { hub, homebase } = testHub();
    const j = homebase.jobs.find((x) => x.jobNumber === 9001)!;
    j.access = accessOf({ lockboxCode: "4471", gateCode: "#1", pets: "dog" });
    expect((await pullJob(hub, 9001)).access).toEqual({ lockboxCode: "4471", gateCode: "#1", pets: "dog" });
    j.access = accessOf({ platform: { access: { gateCode: null, otherAccessNotes: "Side door" } } });
    expect((await pullJob(hub, 9001)).access).toEqual({ accessNotes: "Side door" });
    j.access = accessOf({ lockboxCode: "", gateCode: null, pets: "dog" });
    expect((await pullJob(hub, 9001)).access).toEqual({ pets: "dog" });
  });

  const mailbox = (projects: { id: string; name: string }[]) => ({
    search: async (q: string) => projects.filter((p) => { const t = q.replace(/^.*delivered /, "").replace(/"/g, ""); return p.name.includes(t) || p.id === t; }).map((p) => ({ id: p.id, subject: `Sketch request for the project ${p.id} delivered`, date: "2026-11-01" })),
    getThread: async (id: string) => ({ id, messages: [{ body: `Delivered.\n\nProject name\n${projects.find((p) => p.id === id)!.name}\n` }] }),
  }) as any;

  it("takes a DocuSketch project only at the job's own house number, and drops a saved one that's elsewhere", async () => {
    const oak = { id: "5600002", name: "BSmith - 88 Oak St - Denver - Recon" }, vine = { id: "5600003", name: "ASmith - 1420 Vine Street - Denver - Recon" };
    expect(await new DocuSketch(mailbox([oak]), "").findDelivery({ name: "Smith", address: "1420 Vine St, Denver, CO" })).toBeNull();
    expect((await new DocuSketch(mailbox([oak, vine]), "").findDelivery({ name: "Smith", address: "1420 Vine Ct, Denver, CO" }))?.projectId).toBe("5600003");
    // An email whose project name can't be read counts when the whole street address found it, not a last name.
    const bare = (hit: string) => ({ search: async (q: string) => (q.includes(hit) ? [{ id: "x", subject: "Sketch request for the project 5600009 delivered", date: "2026-11-01" }] : []), getThread: async () => ({ id: "x", messages: [{ body: "Delivered." }] }) }) as any;
    const smith = { name: "Smith", address: "1420 Vine St, Denver, CO" };
    expect((await new DocuSketch(bare('"1420 Vine St"'), "").findDelivery(smith))?.projectId).toBe("5600009");
    expect(await new DocuSketch(bare("Smith"), "").findDelivery(smith)).toBeNull();
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { docusketchProjectId: "5600002" });
    hub.sketches = new DocuSketch(mailbox([oak]), "");
    expect((await pullJob(hub, 9001)).docusketchProjectId).toBe("");
  });
});
