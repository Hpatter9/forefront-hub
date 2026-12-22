import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { FixedApprover } from "../src/core/approval.js";
import { isCustomerDoc, isEstimateDoc, isForInsurance, isProductionHandoff, isSupplementRequest, latestSupplement } from "../src/core/estimateNames.js";
import { asPicked } from "../src/core/pickedScope.js";
import { EstimateWrong } from "../src/connectors/skill/index.js";
import { mockDoc } from "../src/connectors/homebase/mock.js";
import { photoRules, skillStep6 } from "../src/agent/emailWriter.js";
import { estimatorSystem, estimatorTools } from "../src/agent/geminiEstimator.js";
import { makeGuard } from "../src/agent/guard.js";
import { outputs, outputProblem, plainArgs, SCRIPTS } from "../src/agent/skillScripts.js";
import { Studio } from "../src/agent/studio.js";
import { hubToolDefs } from "../src/agent/tools.js";
import { bridge } from "../src/server/claudeBridge.js";
import { handoffHas, handoffPackage, handoffPrompt } from "../src/workflows/claudeHandoff.js";
import { pullFromDrive } from "../src/workflows/driveHandoff.js";
import { templateDraft } from "../src/workflows/emailTemplates.js";
import { checkEstimate, checkFacts, checkText } from "../src/workflows/estimateCheck.js";
import { standardKind, syncFiles } from "../src/workflows/files.js";
import { proposalFiles } from "../src/workflows/proposalRefresh.js";
import { checkProposalsSent, isProposalFile, maybeProposalFile, pdfTotal } from "../src/workflows/proposalSent.js";
import { pullJob } from "../src/workflows/pull.js";
import { finishedNotSent } from "../src/workflows/reminders.js";
import { estimateFiles, sendoff } from "../src/workflows/sendoff.js";
import { withoutPrices } from "../src/workflows/subReport.js";
import { addFile, placeFor } from "../src/workflows/uploads.js";
import { TemplateWriter } from "../src/workflows/writer.js";
import { renderSampleEstimate, testHub } from "./helpers.js";

const SUPP = "Sample - Supplement Request 1.pdf", CARRIER = "Sample - For Insurance - Itemized Estimate.pdf", HANDOFF = "Sample - Production Handoff.txt";
const sample = () => JSON.parse(readFileSync("fixtures/estimate-sample.json", "utf8"));
/** The sample with a line that has no quantity: the skill refuses to render it. */
const broken = () => { const e = sample(); e.sections[0].items[0].quantity = 0; return e; };

function setup(answer = true) {
  const t = testHub(answer);
  t.hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211", stage: "Estimating", customer: { name: "Jane Sample", email: "jane@example.com", phone: "", company: "", attention: "" }, adjuster: { name: "Alex Adjuster", email: "alex@carrier.example", phone: "", company: "", attention: "" } });
  const file = (rel: string) => path.join(t.hub.jobs.folder(9001), rel);
  const put = (rel: string, text: string | object) => { mkdirSync(path.dirname(file(rel)), { recursive: true }); writeFileSync(file(rel), typeof text === "string" ? text : JSON.stringify(text)); };
  const asked = () => (t.hub.approver as FixedApprover).asked;
  return { ...t, file, put, asked };
}

describe("what an estimate file is, by its name", () => {
  it("tells the customer's documents from the carrier's copy, a supplement and the hand-off", () => {
    expect([isCustomerDoc("a/Sample - Itemized Estimate.pdf"), isCustomerDoc(CARRIER), isEstimateDoc(CARRIER), isForInsurance(CARRIER)]).toEqual([true, false, true, true]);
    expect(isForInsurance("Sample - Itemized Estimate.pdf")).toBe(false);
    expect([isSupplementRequest(SUPP), isEstimateDoc(SUPP), isProductionHandoff(HANDOFF), isEstimateDoc(HANDOFF)]).toEqual([true, false, true, false]);
    expect(latestSupplement([SUPP, "Sample - Supplement Request 10.pdf", "Sample - Supplement Request 2.pdf"])).toBe("Sample - Supplement Request 10.pdf");
    expect([standardKind(SUPP), standardKind(HANDOFF), standardKind("Sample - Itemized Estimate.pdf")]).toEqual(["other", "scope", "estimate"]);
  });

  it("puts them with the job's estimate files, wherever they're dropped", async () => {
    expect([placeFor(SUPP), placeFor(HANDOFF), placeFor("supplement.json")]).toEqual([{ sub: "estimate", kind: "other" }, { sub: "estimate", kind: "scope" }, { sub: "estimate", kind: "other" }]);
    const { hub } = setup();
    expect((await addFile(hub, 9001, SUPP, Buffer.from("%PDF"), { toHomebase: false, docusketch: true })).sub).toBe("estimate");
    // The carrier's estimate dropped on the Estimator tab goes where the hand-off looks for it, not with the sketches.
    expect((await addFile(hub, 9001, "Carrier estimate.pdf", Buffer.from("%PDF"), { toHomebase: false, docusketch: true })).sub).toBe("files");
  });

  it("mirrors them from Homebase, offers them for upload, and never calls a supplement a finished estimate", async () => {
    const { hub, homebase, root, put, file } = setup();
    const f = path.join(root, HANDOFF);
    writeFileSync(f, "Pull this first");
    homebase.docs.set(9001, [{ doc: mockDoc(f, "scope"), file: f }]);
    put(`estimate/${SUPP}`, "%PDF supplement");
    const r = await syncFiles(hub, 9001);
    expect(readFileSync(file(`estimate/${HANDOFF}`), "utf8")).toBe("Pull this first");
    expect(r.toUpload.map((x) => [x.name, x.kind])).toEqual([[SUPP, "other"]]);
    expect(finishedNotSent(hub.jobs)).toEqual([]);
  });

  it("shows them on the Estimator tab without mixing up the versions", () => {
    const { hub, put } = setup();
    for (const f of [CARRIER, SUPP, "Sample - Supplement Request 2.pdf", HANDOFF]) put(`estimate/${f}`, "x");
    const v = new Studio(hub, () => {}).files(9001);
    expect(v.docs.find((d) => d.key === "itemized")!.file).toBeNull();
    expect(v.docs.find((d) => d.key === "supplement")!.file!.name).toBe("Sample - Supplement Request 2.pdf");
    expect(v.otherPdfs.map((x) => x.name).sort()).toEqual([CARRIER, HANDOFF, SUPP].sort());
  });
});

describe("the skill's scripts through Keystone", () => {
  it("allows what SKILL.md tells an AI to run, and every one exists in the skill", () => {
    const { hub } = setup();
    const named = new Set([...readFileSync(path.join(hub.cfg.skillDir, "SKILL.md"), "utf8").matchAll(/scripts\/(\w+\.py)/g)].map((m) => m[1]));
    expect([...named].filter((s) => !SCRIPTS.includes(s))).toEqual([]);
    expect(SCRIPTS.filter((s) => !existsSync(path.join(hub.cfg.skillDir, "scripts", s)))).toEqual([]);
    expect(bridge(hub).list().find((t) => t.name === "keystone_run_script")!.description).toContain("supplement_pdf.py");
  });

  it("says nothing about base64 or numbered steps", async () => {
    const { hub } = setup();
    const own = estimatorSystem(hub, 9001).split("===== The forefront-estimate skill")[0];
    const start = (await bridge(hub).call("keystone_start_estimate", { jobNumber: 9001 })).content.map((c) => (c.type === "text" ? c.text : "")).join("").split("# The forefront-estimate skill")[0];
    for (const t of [own, start]) { expect(t).not.toMatch(/base64|step 6/i); expect(t).toMatch(/WRONG lines word for word/); }
    expect(skillStep6(hub.cfg.skillDir)).toMatch(/^## 6\. Send-off/);
    expect(photoRules(hub.cfg.skillDir)).toMatch(/^# Photo report/);
  });

  it("keeps what a script writes inside the job folder and off the estimate, however the flag is written", async () => {
    expect(plainArgs(["a.pdf", "--out=x", "--ou", "y"])).toEqual(["a.pdf", "--out", "x", "--out", "y"]);
    expect(outputs("price_lookup.py", ["door", "--json"])).toEqual([]);
    expect(outputs("highlight_room.py", ["plan.png", "{}", "out.png"])).toEqual([{ file: "out.png", kind: "file" }]);
    expect(outputProblem("read_xactimate.py", ["files/a.pdf", "--json", "notes/theirs.json"], "/j", "/j")).toBeNull();
    const { hub, put, file } = setup();
    put("estimate/estimate.json", '{"v":1}');
    put("files/theirs.pdf", "%PDF");
    const run = async (script: string, args: string[]) => (await estimatorTools(hub, 9001).run("run_script", { script, args })).result;
    for (const [s, a] of [
      ["read_xactimate.py", ["files/theirs.pdf", "--json", "estimate/estimate.json"]],
      ["read_xactimate.py", ["files/theirs.pdf", "--json=estimate/estimate.json"]],
      ["compare_estimates.py", ["estimate/estimate.json", "t.json", "--out", "estimate/estimate.json"]],
      ["compare_estimates.py", ["estimate/estimate.json", "t.json", "--ou=estimate/supplement.json"]],
    ] as [string, string[]][]) expect(await run(s, a)).toMatch(/can't write over/);
    expect(await run("highlight_room.py", ["files/theirs.pdf", "{}", "files/theirs.pdf"])).toMatch(/write over the file it reads/);
    expect(await run("render.py", ["estimate/estimate.json", "--out=../../elsewhere"])).toMatch(/outside|only be written inside/);
    expect(await run("supplement_pdf.py", ["s.json", "--out", path.join(hub.cfg.skillDir, "references")])).toMatch(/only be written inside this job/);
    expect(readFileSync(file("estimate/estimate.json"), "utf8")).toBe('{"v":1}');
    const guard = makeGuard(hub), opts = { signal: new AbortController().signal, suggestions: [] } as never;
    expect((await guard("Bash", { command: `python3 read_xactimate.py a.pdf --json "${file("estimate/estimate.json")}"` }, opts))!.behavior).toBe("deny");
    expect((await guard("Bash", { command: `python3 read_xactimate.py a.pdf --json "${file("notes/theirs.json")}"` }, opts))!.behavior).toBe("allow");
  });

  it("asks nothing and replaces nothing while the estimate has errors, then asks once they're fixed", async () => {
    const { hub, put, file, asked } = setup();
    put("estimate/estimate.json", broken());
    put("estimate/Sample - Reconstruction Estimate.pdf", "%PDF old");
    const run = async () => (await estimatorTools(hub, 9001).run("run_script", { script: "render.py", args: ["estimate/estimate.json", "--out", "estimate"] })).result;
    const r = await run();
    expect(r).toMatch(/^Exit code 1/);
    expect(r).toMatch(/WRONG: .*drywall/i);
    expect(r).toMatch(/still the old ones/);
    expect(asked()).toEqual([]);
    expect(readFileSync(file("estimate/Sample - Reconstruction Estimate.pdf"), "utf8")).toBe("%PDF old");
    put("estimate/estimate.json", sample());
    expect(await run()).toMatch(/-> /);
    expect(asked()).toHaveLength(1);
    expect(readFileSync(file("estimate/revisions/v1/Sample - Reconstruction Estimate.pdf"), "utf8")).toBe("%PDF old");
  });

  it("keeps the earlier supplement when supplement.json is written again", async () => {
    const { hub, put, file, asked } = setup(false);
    put("estimate/supplement.json", '{"number":1}');
    expect((await estimatorTools(hub, 9001).run("write_file", { path: "estimate/supplement.json", content: '{"number":2}' })).result).toMatch(/Wrote/);
    expect(readFileSync(file("estimate/revisions/v1/supplement.json"), "utf8")).toBe('{"number":1}');
    expect(asked()).toEqual([]);
  });
});

describe("an estimate the skill refuses", () => {
  it("is said in the skill's own words: totals, send-off, status tool, the check", async () => {
    const { hub, put, said, gmail } = setup();
    put("estimate/estimate.json", broken());
    put("estimate/Sample - Reconstruction Estimate.pdf", "%PDF old");
    const json = hub.jobs.path(9001, "estimate", "estimate.json");
    const e = await hub.skill.totals(json).catch((x) => x);
    expect(e).toBeInstanceOf(EstimateWrong);
    expect(e.wrong.join()).toMatch(/drywall/i);
    expect(e.message).not.toMatch(/Traceback|render\.py/);
    const before = gmail.drafts().length;
    await expect(sendoff(hub, 9001, { to: ["homeowner"], writer: new TemplateWriter(), yes: true })).rejects.toThrow(/nothing was rendered[\s\S]*drywall/i);
    expect(gmail.drafts()).toHaveLength(before);
    const tool = (hubToolDefs(hub) as any[]).find((d) => d.name === "estimate_status");
    const out = JSON.parse((await tool.handler({ jobNumber: 9001 }, {})).content[0].text);
    expect(out).toMatchObject({ totals: null, files: { estimate: "Sample - Reconstruction Estimate.pdf" } });
    expect(out.problem).toMatch(/drywall/i);
    const notices: string[] = [];
    hub.notice = (m) => void notices.push(m);
    const text = await new Studio(hub, () => {}).check(9001);
    expect(text).toMatch(/documents can't be made until/);
    expect(notices.join()).toMatch(/#9001's estimate has .* to fix.*drywall/i);
    expect(said.join()).toMatch(/can't be made yet/);
  });
});

describe("the free check uses the skill's own", () => {
  it("lists the skill's findings under their rooms, each once", async () => {
    const { hub, put } = setup();
    const e = sample();
    e.rooms = [{ name: "Bathroom", floor_sf: 40, wall_sf: 200, ceiling_sf: 40, floor_perimeter_lf: 26 }];
    e.sections[0].items[2].quantity = 9000;
    e.sections[0].items[0].quantity = 0;
    put("estimate/estimate.json", e);
    const c = (await checkEstimate(hub, 9001, { review: false }))!;
    expect(c).toMatchObject({ blocked: true, lines: 3 });
    const about = (rx: RegExp) => c.findings.filter((f) => rx.test(f.what));
    expect(about(/hung, taped/i)).toHaveLength(1);
    expect(about(/9,?000/)).toHaveLength(1);
    expect(about(/9,?000/)[0].where).toBe("Bathroom");
    expect(new Set(c.findings.map((f) => f.what)).size).toBe(c.findings.length);
  });

  it("falls back to its own check without Python or with an older skill", async () => {
    const { hub, put } = setup();
    put("estimate/estimate.json", broken());
    hub.cfg.python = "no-such-python-here";
    const c = (await checkEstimate(hub, 9001, { review: false }))!;
    expect(c.blocked).toBeUndefined();
    expect(c.findings.some((f) => /quantity of 0/.test(f.what))).toBe(true);
    expect(checkText(c)).not.toMatch(/documents can't be made/);
  });

  it("takes an ITEL line as the report's price, alone or with the list's installation, per SF or SY", () => {
    const { hub } = setup();
    const csv = readFileSync(path.join(hub.cfg.skillDir, "references", "xactimate_prices.csv"), "utf8").split("\n").map((l) => l.split(",")).find((r) => r[0] === "Carpet - per specs from independent carpet analysis")!;
    const install = Number(csv[2]), list = csv.find((x) => /^[A-Z]+\d?X?_[A-Z]{3}\d{2}$/.test(x))!;
    const report = { material: "Carpet", unitPrice: 27, unit: "SY", file: "files/ITEL/x.pdf" };
    const run = (item: object, r: object = report) => checkFacts(hub, { price_list: list, sections: [{ name: "Bedroom", items: [{ description: "Carpet - per specs from independent carpet analysis", quantity: 100, unit: "SF", price_source: "itel", ...item }] }] }, [r as never]);
    const cents = (x: number) => Math.round(x * 100) / 100;
    for (const p of [3, cents(3 + install)]) expect(run({ unit_price: p })).toMatchObject({ pricesOk: 1, findings: [] });
    expect(run({ unit: "SY", unit_price: cents(27 + install * 9) })).toMatchObject({ pricesOk: 1, findings: [] });
    expect(run({ unit_price: 27 }).findings).toHaveLength(1);
    // A report that already includes installation isn't paid for it twice.
    expect(run({ unit_price: cents(3 + install) }, { ...report, includesInstall: "yes" }).findings).toHaveLength(1);
  });

  it("the fallback says a missing price list once, and takes a checked line as looked at", () => {
    const { hub } = setup();
    const line = { quantity: 1, unit: "SF", unit_price: 2, price_source: "price_list" };
    const r = checkFacts(hub, { price_list: "NOPE_JAN20", sections: [{ name: "Hall", items: [{ ...line, description: "Made-up one" }, { ...line, description: "Made-up two" }, { ...line, description: "Made-up three", quantity: 0, checked: "counted with the bath" }] }] });
    expect(r.findings.map((f) => f.level)).toEqual(["look", "look"]);
    expect(r.findings[0].what).toMatch(/isn't in the skill's price file/);
  });
});

describe("a supplement is never the job's amount", () => {
  it("not by its name, not by its text", () => {
    for (const f of [SUPP, "Sample - Xactimate Entry Sheet.pdf", "Sample - Production Handoff.pdf"]) expect([isProposalFile(f), maybeProposalFile(f)]).toEqual([false, false]);
    expect(isProposalFile("Sample - Reconstruction Estimate.pdf")).toBe(true);
    expect(pdfTotal("Supplement Request 1\nTotal Estimate $9,000.00\nTotal Supplement Requested $1,234.50")).toBeUndefined();
    expect(pdfTotal("Total Job Price $950.00")).toBe(950);
  });

  it("an email with a supplement asks nothing about the proposal, even with the carrier's estimate beside it", async () => {
    const { hub, gmail, homebase, approver } = testHub();
    await pullJob(hub, 9001);
    const dir = mkdtempSync(path.join(os.tmpdir(), "supp-"));
    const files = [SUPP, "Carrier estimate.pdf", "Sample - Photo Report.pdf"].map((f) => { writeFileSync(path.join(dir, f), "pdf"); return path.join(dir, f); });
    const ref = await hub.gmail.createDraft({ to: ["alex@carrier.example"], bcc: ["office+9001@forefrontteam.com"], subject: "Your estimate", body: "Attached.", attachments: files });
    gmail.markSent(ref.id, "2026-11-06T16:00:00Z");
    expect(await checkProposalsSent(hub)).toEqual([]);
    expect([approver.asked.length, homebase.writes.length]).toEqual([0, 0]);
  });

  it("isn't the newest estimate in Homebase or in Sent mail, and neither is the carrier's copy", () => {
    const { hub, put } = setup();
    const doc = (file: string, title = file) => { put(`homebase/${file}`, "%PDF"); return { file, sha256: file, createdAt: "2026-11-20T16:00:00Z", title }; };
    put("homebase/index.json", { a: doc(SUPP), b: doc(CARRIER), c: doc("upload-estimate.pdf", "Supplement 1"), d: doc("Sample - Reconstruction Estimate.pdf") });
    put(`estimate/sent/${CARRIER}`, "%PDF");
    put(`estimate/sent/${SUPP}`, "%PDF");
    expect(proposalFiles(hub, 9001).map((p) => path.basename(p.file))).toEqual(["Sample - Reconstruction Estimate.pdf"]);
  });

  it("goes with the photo report on the supplement email; the carrier's copy goes to the adjuster only", () => {
    const { hub, put } = setup();
    expect(templateDraft(hub, 9001, "supplement").note).toMatch(/the supplement request, the photo report/);
    for (const f of [SUPP, "Sample - Photo Report.pdf", "Sample - Itemized Estimate.pdf", CARRIER]) put(`estimate/${f}`, "%PDF");
    expect(templateDraft(hub, 9001, "supplement").attach).toEqual([SUPP, "Sample - Photo Report.pdf"]);
    const f = estimateFiles(hub, 9001);
    expect([f.itemized, f.lineItems, f.supplement].map((x) => path.basename(x!))).toEqual(["Sample - Itemized Estimate.pdf", CARRIER, SUPP]);
  });
});

describe("handing a supplement to the AI and getting it back", () => {
  it("sends the carrier's estimate, ours and the last supplement, and asks for the supplement back", async () => {
    const { hub, put } = setup();
    expect((await handoffPackage(hub, 9001, { action: "supplement" })).missing.join()).toMatch(/no estimate from the carrier/);
    put("files/Carrier estimate.pdf", "%PDF theirs");
    put(`estimate/${SUPP}`, "%PDF one");
    put("estimate/supplement.json", '{"number":1}');
    put("photos/vanity.jpg", "jpg");
    put("estimate/estimate.json", { ...sample(), selections: [{ item: "Vanity", picture: "../photos/vanity.jpg" }] });
    const r = await handoffPackage(hub, 9001, { action: "supplement" });
    expect(r.missing).toEqual([]);
    expect(r.files).toEqual(expect.arrayContaining(["Carrier estimate.pdf", SUPP, "supplement.json", "estimate.json", "vanity.jpg"]));
    const { prompt } = handoffPrompt(hub, 9001, "supplement", "", r.files);
    expect(prompt).toMatch(/Supplement Request PDF, supplement\.json and the photo report/);
    for (const a of ["estimate", "revise", "convert"] as const) {
      const p = handoffPrompt(hub, 9001, a, "", r.files).prompt.replace(/^Attached:.*$/m, "");
      expect(p).toMatch(/Before you write or build anything, ask me/);
      expect(p).not.toMatch(/supplement/i);
    }
  });

  it("brings a supplement and a hand-off in without asking to replace the estimate, keeping an earlier supplement", async () => {
    const { hub, put, file, asked } = setup();
    const old = process.env.JOBS_IN_DRIVE;
    process.env.JOBS_IN_DRIVE = "on";
    try {
      put("estimate/estimate.json", sample());
      put("estimate/supplement.json", '{"number":1}');
      put("from-claude/supplement.json", '{"number":2}');
      put(`from-claude/Sample - Supplement Request 2.pdf`, "%PDF two");
      put(`from-claude/${HANDOFF}`, "Pull this first");
      const [r] = await pullFromDrive(hub, 9001);
      expect(r.files.sort()).toEqual([HANDOFF, "Sample - Supplement Request 2.pdf", "supplement.json"].sort());
      expect(asked()).toEqual([]);
      expect(JSON.parse(readFileSync(file("estimate/estimate.json"), "utf8"))).toEqual(sample());
      expect(readFileSync(file("estimate/revisions/v1/supplement.json"), "utf8")).toBe('{"number":1}');
      expect(readdirSync(file("estimate"))).toContain("Sample - Supplement Request 2.pdf");
    } finally { if (old === undefined) delete process.env.JOBS_IN_DRIVE; else process.env.JOBS_IN_DRIVE = old; }
  });
});

describe("what the review added", () => {
  it("never takes our own Xactimate layout or an invoice for the carrier's estimate", async () => {
    const { hub, put } = setup();
    put("files/Sample - Xactimate Estimate.pdf", "%PDF ours");
    put("files/Mitigation invoice.pdf", "%PDF bill");
    expect(handoffHas(hub, 9001)).toMatchObject({ xactimate: true, carrier: false });
    expect((await handoffPackage(hub, 9001, { action: "supplement" })).missing.join()).toMatch(/no estimate from the carrier/);
    put("files/Statement of loss.pdf", "%PDF theirs");
    const r = await handoffPackage(hub, 9001, { action: "supplement" });
    expect(r.files).toContain("Statement of loss.pdf");
    expect(r.files).not.toContain("Mitigation invoice.pdf");
  });

  it("says what's wrong with an estimate before it replaces the one on the job, and keeps a photo report it replaces", async () => {
    const { hub, put, file } = setup();
    const old = process.env.JOBS_IN_DRIVE;
    process.env.JOBS_IN_DRIVE = "on";
    try {
      put("estimate/estimate.json", sample());
      put("estimate/Sample - Photo Report.pdf", "%PDF first");
      put("from-claude/Sample - Photo Report.pdf", "%PDF second");
      await pullFromDrive(hub, 9001);
      expect(readFileSync(file("estimate/revisions/v1/Sample - Photo Report.pdf"), "utf8")).toBe("%PDF first");
      put("from-claude/estimate.json", broken());
      const details: string[] = [];
      hub.approver = { confirm: async (_q: string, d?: string[]) => { details.push(...(d ?? [])); return false; } } as never;
      expect(await pullFromDrive(hub, 9001)).toEqual([]);
      expect(details.join("\n")).toMatch(/this estimate has errors[\s\S]*drywall/i);
      expect(JSON.parse(readFileSync(file("estimate/estimate.json"), "utf8"))).toEqual(sample());
    } finally { if (old === undefined) delete process.env.JOBS_IN_DRIVE; else process.env.JOBS_IN_DRIVE = old; }
  });

  it("doesn't ask to replace anything when Python isn't there", async () => {
    const { hub, put, asked } = setup();
    put("estimate/estimate.json", sample());
    put("estimate/Sample - Reconstruction Estimate.pdf", "%PDF old");
    hub.cfg.python = "no-such-python-here";
    expect((await estimatorTools(hub, 9001).run("run_script", { script: "render.py", args: ["estimate/estimate.json", "--out", "estimate"] })).result).toMatch(/Couldn't start Python[\s\S]*still the old ones/);
    expect(asked()).toEqual([]);
  });

  it("warns on the send-off card when the carrier's copy is older than the estimate", async () => {
    const { hub, put, file } = setup();
    renderSampleEstimate(hub, 9001);
    put(`estimate/${CARRIER}`, "%PDF");
    const ask = async () => {
      let shown = "";
      hub.approver = { confirm: async (_q: string, d?: string[]) => { shown = (d ?? []).join("\n"); return false; } } as never;
      await sendoff(hub, 9001, { to: ["adjuster"], writer: new TemplateWriter() });
      return shown;
    };
    expect(await ask()).not.toMatch(/Check first/);
    const hourAgo = new Date(Date.now() - 3600e3);
    utimesSync(file(`estimate/${CARRIER}`), hourAgo, hourAgo);
    expect(await ask()).toMatch(/Check first: Sample - For Insurance - Itemized Estimate\.pdf is older/);
  });
});

describe("the estimate's new fields", () => {
  it("are kept as they are, and no cost reaches the sub work order", () => {
    const e = { ...sample(), preliminary: true, payment_schedule: false, material_labor: true, selections: [{ item: "Vanity", picture: "v.jpg" }] };
    Object.assign(e.sections[0].items[0], { material: 0.61, checked: "$0.61 is the store's price", line_no: 12, carrier: "Example Mutual" });
    expect(asPicked(e)).toMatchObject(e);
    const shown = JSON.stringify(withoutPrices(e));
    expect(shown).not.toMatch(/0\.61|unit_price|payment_schedule/);
    expect(shown).toMatch(/material_labor/);
    expect(shown).toMatch(/v\.jpg/);
  });

  it("don't stop a send-off's total", async () => {
    const { hub, put } = setup();
    renderSampleEstimate(hub, 9001);
    const before = await hub.skill.jobTotal(hub.jobs.path(9001, "estimate", "estimate.json"));
    put("estimate/estimate.json", { ...sample(), preliminary: true, payment_schedule: false });
    expect(await hub.skill.jobTotal(hub.jobs.path(9001, "estimate", "estimate.json"))).toEqual(before);
  });
});
