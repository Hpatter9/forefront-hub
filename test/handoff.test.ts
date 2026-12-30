import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handoffPrompt } from "../src/workflows/claudeHandoff.js";
import { testHub } from "./helpers.js";

describe("estimates in the Claude app", () => {
  it("writes the request with the job's details and the files to attach", () => {
    const { hub } = testHub();
    hub.jobs.upsert(3226, { name: "Augustine", address: "1071 Acapulco Ct, Colorado Springs, CO 80910", stage: "Estimating", carrier: "Farmers", claimNumber: "5045106171-1", customer: { name: "Jeremy Augustine", email: "j@example.com", phone: "" }, adjuster: { name: "Eileen Brandt", email: "eileen@claims.example", phone: "" }, companycamProjectId: "117697136", market: "CODE8X" });
    writeFileSync(hub.jobs.path(3226, "sketch", "Augustine.ESX"), "x");
    writeFileSync(hub.jobs.path(3226, "sketch", "Augustine floor plan.pdf"), "%PDF");
    const { prompt, attach } = handoffPrompt(hub, 3226, "estimate");
    expect(prompt.startsWith("Use the forefront-estimate skill.")).toBe(true);
    for (const s of ["Job #3226 Augustine, 1071 Acapulco Ct", "Farmers, claim 5045106171-1", "Adjuster: Eileen Brandt", "CompanyCam project: 117697136", "Price list market: CODE8X", "Attached: Augustine floor plan.pdf", "ask me the skill's questions that change the price"]) expect(prompt).toContain(s);
    expect(attach).toEqual(["sketch/Augustine floor plan.pdf"]); // the encrypted .ESX is never sent
    expect(handoffPrompt(hub, 3226, "revise", "Make the hallway LVP.").prompt).toContain("The change: Make the hallway LVP.");
  });
});

describe("getting a job ready for the Claude app (the subscription)", () => {
  it("fills one folder with a brief, the DocuSketch files, walk notes and the current estimate, and the request names them", async () => {
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const nodePath = await import("node:path");
    const { handoffPackage, handoffPrompt, briefMarkdown } = await import("../src/workflows/claudeHandoff.js");
    const { jobDossier } = await import("../src/workflows/dossier.js");
    const { testHub } = await import("./helpers.js");
    const t = testHub();
    t.hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211", adjuster: { name: "Alex Adjuster", email: "alex.adjuster@carrier.example", phone: "303-555-0111", company: "", attention: "" } });
    const put = (rel: string, text: string) => { const f = nodePath.join(t.hub.jobs.folder(9001), rel); mkdirSync(nodePath.dirname(f), { recursive: true }); writeFileSync(f, text); };
    put("files/Sample DocuSketch floor plan.pdf", "%PDF");
    put("notes/walks/2026-11-12 0900 walk.md", "# Scope walk\n\n## Summary\nHall bath: replace vinyl and baseboard.\n");
    put("notes/notes.txt", "Lockbox on the side gate.");
    put("estimate/estimate.json", "{}");
    const r = await handoffPackage(t.hub, 9001);
    expect(r.files).toEqual(expect.arrayContaining(["Job brief.md", "Sample DocuSketch floor plan.pdf", "Walk 2026-11-12 0900 walk.md", "estimate.json"]));
    const brief = readFileSync(nodePath.join(r.folder, "Job brief.md"), "utf8");
    expect(brief).toContain("# Job brief: #9001 Sample");
    expect(brief).toContain("Lockbox on the side gate.");
    expect(brief).toMatch(/## Emails|## What was said/);
    expect(brief).toContain("files/Sample DocuSketch floor plan.pdf");
    expect(briefMarkdown(await jobDossier(t.hub, 9001))).toContain("Adjuster: Alex Adjuster");
    const req = handoffPrompt(t.hub, 9001, "estimate");
    expect(req.attach).toContain("for-claude/Job brief.md");
    expect(req.prompt).toMatch(/read "Job brief.md" first/);
    expect(req.prompt).toMatch(/floor plans \(they carry the measurements\)/);
    expect(req.prompt).not.toMatch(/ESX/);
    // Doing it again replaces the folder rather than piling up copies.
    expect((await handoffPackage(t.hub, 9001)).files).toEqual(r.files);
    expect(existsSync(nodePath.join(r.folder, "Job brief (2).md"))).toBe(false);
  });
});

describe("what goes in the hand-off folder", () => {
  async function job() {
    const { mkdirSync } = await import("node:fs");
    const nodePath = await import("node:path");
    const t = testHub();
    t.hub.jobs.upsert(6100, { name: "Sample", address: "9 Nowhere Rd, Pueblo, CO" }); // (no CompanyCam project)
    const put = (rel: string, text: string) => { const f = nodePath.join(t.hub.jobs.folder(6100), rel); mkdirSync(nodePath.dirname(f), { recursive: true }); writeFileSync(f, text); };
    const { sendToDrive } = await import("../src/workflows/driveHandoff.js");
    const { readFileSync } = await import("node:fs");
    const send = async (action: "convert" | "revise" | "add" | "estimate" | "agreement", note = "") => {
      process.env.JOBS_IN_DRIVE = "on";
      try { return { ...(await sendToDrive(t.hub, 6100, action, note)), request: readFileSync(t.hub.jobs.path(6100, "for-claude", "Request.md"), "utf8"), brief: readFileSync(t.hub.jobs.path(6100, "for-claude", "Job brief.md"), "utf8") }; }
      finally { delete process.env.JOBS_IN_DRIVE; }
    };
    return { ...t, put, send };
  }

  it("Convert sends the Xactimate PDF it names, and the brief lists the job's other documents", async () => {
    const { put, send } = await job();
    put("files/Alpha carrier Xactimate.pdf", "%PDF x");
    put("files/Homeowner wish list.pdf", "%PDF w");
    const r = await send("convert");
    expect(r.files).toContain("Alpha carrier Xactimate.pdf");
    expect(r.request).toMatch(/Attached: .*Alpha carrier Xactimate\.pdf/);
    expect(r.brief).toMatch(/Other documents on the job[\s\S]*files\/Homeowner wish list\.pdf/);
    expect(r.warning).toBe("");
  });

  it("says so when there's nothing to convert or to revise", async () => {
    const { send } = await job();
    expect((await send("convert")).warning).toMatch(/no Xactimate PDF/);
    const r = await send("revise", "add a closet");
    expect(r.warning).toMatch(/no estimate on this job/);
    expect(r.request).toMatch(/no estimate on this job in Keystone: ask me/);
  });

  it("Revise sends the estimate PDFs when there's no estimate.json, and says what's really attached", async () => {
    const { put, send } = await job();
    put("estimate/Doe - Reconstruction Estimate.pdf", "%PDF e");
    put("estimate/Doe - Itemized Estimate.pdf", "%PDF i");
    const r = await send("revise", "add a closet");
    expect(r.files).toEqual(expect.arrayContaining(["Doe - Reconstruction Estimate.pdf", "Doe - Itemized Estimate.pdf"]));
    expect(r.request).toMatch(/there's no estimate\.json/);
    expect(r.request).toMatch(/The change: add a closet/);
    put("estimate/estimate.json", "{}");
    const j = await send("agreement");
    expect(j.files).toContain("estimate.json");
    expect(j.request).toMatch(/estimate\.json is the estimate as it stands/);
  });

  it("sends the newest iPhone scan and scope walk first, no file twice, and names what was left out", async () => {
    const { put, send } = await job();
    for (let d = 1; d <= 6; d++) {
      put(`sketch/room-scan-6100-2026120${d}-0900.json`, `{"d":${d}}`);
      put(`sketch/room-scan-6100-2026120${d}-0900.png`, `png ${d}`);
      put(`sketch/scope-walk-6100-2026120${d}-0900.pdf`, `%PDF ${d}`);
      put(`sketch/room-scan-6100-2026120${d}-0900-Main-level.png`, `main ${d}`);
    }
    put("sketch/DocuSketch plan.pdf", "%PDF ds");
    const r = await send("estimate");
    expect(r.files).toEqual(expect.arrayContaining(["room-scan-6100-20261206-0900.json", "room-scan-6100-20261206-0900.png", "room-scan-6100-20261206-0900-Main-level.png", "scope-walk-6100-20261206-0900.pdf", "DocuSketch plan.pdf"]));
    expect(r.files.filter((f) => /\(2\)/.test(f))).toEqual([]);
    expect(r.skipped.length).toBe(25 - 10);
    expect(r.brief).toMatch(/Left out of this folder[\s\S]*room-scan-6100-20261201-0900\.png/);
  });

  it("a follow-up has a text that reached the PC late, whatever its date, and not the ones that went", async () => {
    const { hub, put, send } = await job();
    const text = (at: string, t: string) => ({ at, fromMe: false, who: "Pat Sample", role: "customer", text: t });
    const early = text("2026-12-08T17:00:00.000Z", "The hall floor is cupping");
    put("notes/texts.json", JSON.stringify([early]));
    await send("estimate");
    put("estimate/estimate.json", "{}"); // it came back
    put("notes/texts.json", JSON.stringify([early, text("2026-12-09T17:00:00.000Z", "Please also replace the hall carpet")]));
    const r = await send("add", "hall carpet");
    expect(r.brief).toContain("Please also replace the hall carpet");
    expect(r.brief).not.toContain("The hall floor is cupping");
    void hub;
  });

  it("Convert knows Xactimate's own file names, and counts one that came by email", async () => {
    const { handoffHas } = await import("../src/workflows/claudeHandoff.js");
    const { hub, put, send } = await job();
    const n = 6100;
    expect(handoffHas(hub, n)).toEqual({ estimate: false, xactimate: false, carrier: false });
    put("email/Carrier Xactimate.pdf", "%PDF c");
    expect(handoffHas(hub, n).xactimate).toBe(true);
    put("files/Roofer estimate.pdf", "%PDF r");
    put("files/SAMPLE-DENVER-RC.pdf", "%PDF s");
    expect((await send("convert")).files).toEqual(expect.arrayContaining(["SAMPLE-DENVER-RC.pdf", "Carrier Xactimate.pdf"]));
  });
});
