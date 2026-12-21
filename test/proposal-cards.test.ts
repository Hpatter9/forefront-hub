import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { asLater } from "../src/core/approval.js";
import { EventBus, WebApprover } from "../src/server/events.js";
import { refreshProposal, refreshProposals } from "../src/workflows/proposalRefresh.js";
import { checkProposalsSent, readPdfTotal, typedAmount } from "../src/workflows/proposalSent.js";
import { pullJob } from "../src/workflows/pull.js";
import { reminders } from "../src/workflows/reminders.js";
import { sendoff } from "../src/workflows/sendoff.js";
import { sync } from "../src/workflows/sync.js";
import { TemplateWriter } from "../src/workflows/writer.js";
import { ESTIMATOR_DIR, PYTHON, renderSampleEstimate, testHub } from "./helpers.js";

const render = (change: (d: any) => void = () => {}) => {
  const out = mkdtempSync(path.join(os.tmpdir(), "prop-cards-"));
  const d = JSON.parse(readFileSync("fixtures/estimate-sample.json", "utf8"));
  change(d);
  writeFileSync(path.join(out, "estimate.json"), JSON.stringify(d));
  execFileSync(PYTHON, [path.join(ESTIMATOR_DIR, "skill/forefront-estimate/scripts/render.py"), path.join(out, "estimate.json"), "--out", out]);
  return out;
};
const sample = render();
const PDF = path.join(sample, "Sample - Reconstruction Estimate.pdf");

type Ans = { yes: boolean; reply?: string; expired?: boolean };
/** A hub whose cards are answered by `answer`, in order (or left open while it returns a promise). */
function setup(answer: (action: string, details: string[], i: number) => Ans | Promise<Ans>) {
  const t = testHub();
  const cards: { action: string; details: string[] }[] = [];
  t.hub.approver.confirmOrReply = async (action, details) => { cards.push({ action, details }); return answer(action, details, cards.length - 1); };
  return { ...t, cards };
}
/** Sent mail like Google's: threads with a version, and attachments that are saved from the message. */
function googleMail(hub: any, threads: { id: string; historyId: string; messages: any[] }[]) {
  hub.gmail = {
    kind: "google",
    search: async () => threads.map((t) => ({ id: t.id, historyId: t.historyId, subject: "", from: "", date: "", snippet: "", messageCount: t.messages.length })),
    getThread: async (id: string) => threads.find((t) => t.id === id),
    draftStatus: async () => ({ state: "draft" }),
    saveAttachments: async (id: string, dir: string) => {
      const m = threads.flatMap((t) => t.messages).find((x) => x.id === id);
      mkdirSync(dir, { recursive: true });
      return m.attachments.map((a: any) => { const f = path.join(dir, a.filename); copyFileSync(a.src, f); return f; });
    },
  };
}
const sent = (id: string, o: { date?: string; file?: string; src?: string; subject?: string; job?: number } = {}) => ({
  id, from: "Hunter <hunter@forefrontteam.com>", to: ["sam@example.com"], cc: [], bcc: [`office+${o.job ?? 9001}@forefrontteam.com`], date: o.date ?? "2026-12-18T16:00:00Z",
  subject: o.subject ?? "Your estimate", body: "Attached.", labelIds: ["SENT"], messageIdHeader: `<${id}>`, attachments: [{ id: "a", filename: o.file ?? "Sample - Reconstruction Estimate.pdf", src: o.src ?? PDF }],
});
const reply = (id: string) => ({ ...sent(id), from: "sam@example.com", to: ["hunter@forefrontteam.com"], bcc: [], body: "Thanks", attachments: [], labelIds: ["INBOX"] });

describe("an answer typed on a proposal card", () => {
  it("is an amount only when it reads like one", () => {
    for (const [said, n] of [["$7,188.14", 7188.14], ["yes, 7188.14", 7188.14], ["12.5k", 12500], ["it's $950", 950], ["the total is 7,188", 7188], ["no, it's $8,100", 8100], ["Wrong: sent 2 estimates, the total is $7,188.14", 7188.14]] as const) expect(typedAmount(said), said).toBe(n);
    for (const said of ["No, hold off until Friday the 19th", "no that's option 2 only", "no 3212 was a review copy for Kari", "hold until 12.19", "sent it 12.19 to Kari", "7,18", "not $9,246.00", "wait for the $500 deposit", "between $5,000 and $6,000", "take $1,500 off", "$500 more than that", "add $2,000 for paint", "$7,188.14 was the old one", ""]) expect(typedAmount(said), said).toBeUndefined();
  });

  it("asks again instead of writing when it can't be read, and says so", async () => {
    const t = setup((_a, _d, i) => (i === 0 ? { yes: false, reply: "No, hold off until Friday the 19th" } : { yes: false, expired: true }));
    await pullJob(t.hub, 9001);
    googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
    expect((await checkProposalsSent(t.hub))[0].result).toBe("waiting");
    expect(t.homebase.writes).toEqual([]);
    expect(t.cards[1].details[0]).toMatch(/couldn't read "No, hold off until Friday the 19th"/);
    // Neither answer counted: the next check asks again.
    await checkProposalsSent(t.hub);
    expect(t.cards).toHaveLength(3);
  });

  it("asks twice about an amount far from the estimate", async () => {
    const t = setup((a, _d, i) => (i === 0 ? { yes: false, reply: "19" } : /^Save \$19\.00/.test(a) ? { yes: false } : { yes: true }));
    await pullJob(t.hub, 9001);
    googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
    const [r] = await checkProposalsSent(t.hub);
    expect(r.result).toBe("updated");
    expect(r.amount).toBeGreaterThan(500);
  });
});

describe("an amount that looks like something else", () => {
  it("asks twice about the job's own number, or a tiny amount when there's no estimate to go by", async () => {
    for (const said of ["No, 9001", "2"]) {
      const t = setup((_a, _d, i) => (i === 0 ? { yes: false, reply: said } : { yes: false }));
      await pullJob(t.hub, 9001);
      googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
      if (said === "2") t.hub.gmail.saveAttachments = async () => [];
      await checkProposalsSent(t.hub);
      expect(t.cards[1].action, said).toMatch(/^Save /);
      expect(t.homebase.writes).toEqual([]);
    }
  });

  it("keeps the amount he typed when only the stage move fails", async () => {
    const t = setup(() => ({ yes: false, reply: "$900" }));
    await pullJob(t.hub, 9001);
    t.homebase.setStage = async () => { throw new Error("409"); };
    googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
    expect((await checkProposalsSent(t.hub))[0]).toMatchObject({ result: "updated", amount: 900 });
    expect(t.said.join("\n")).toMatch(/\$900\.00, but the stage didn't change \(409\)/);
    expect(t.hub.jobs.get(9001).stage).not.toBe("Proposal Submitted");
    expect(await checkProposalsSent(t.hub)).toEqual([]); // no card offering the PDF's amount over his
  });
});

describe("one estimate, one card, and never an old amount over a newer one", () => {
  it("drops the estimate a revised one replaced, even when someone replies on its thread", async () => {
    const t = setup(() => ({ yes: true }));
    await pullJob(t.hub, 9001);
    const v1 = { id: "a", historyId: "1", messages: [sent("m1", { date: "2026-12-14T16:00:00Z" })] };
    googleMail(t.hub, [v1, { id: "b", historyId: "1", messages: [sent("m2", { date: "2026-12-16T16:00:00Z" })] }]);
    expect((await checkProposalsSent(t.hub)).map((r) => r.messageId)).toEqual(["m2"]);
    await t.homebase.setProposal(9001, { amount: 9999, submittedAt: "2026-12-17" });
    v1.historyId = "2"; v1.messages.push(reply("m3"));
    expect(await checkProposalsSent(t.hub)).toEqual([]);
    expect(t.cards).toHaveLength(1);
  });

  it("looks at the job again after the answer: a won job is left alone, a new amount is asked about afresh", async () => {
    const t = setup(async (_a, _d, i) => { if (i === 0) await t.homebase.setProposal(9001, { amount: 12000, submittedAt: "2026-12-19" }); else await t.homebase.setStage(9001, "Job Won"); return { yes: true }; });
    await pullJob(t.hub, 9001);
    googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
    expect((await checkProposalsSent(t.hub))[0].result).toBe("past");
    expect(t.cards).toHaveLength(2);
    expect(t.cards[1].details[0]).toMatch(/changed in Homebase/);
    expect(t.homebase.writes.map((w) => (w.args as any).amount ?? (w.args as any).stage)).toEqual([12000, "Job Won"]); // only the test's own
  });

  it("does the same on the newest-estimate card, and keeps a Yes that Homebase never got", async () => {
    const at = async (hub: any, homebase: any) => {
      await homebase.setProposal(9001, { amount: 400, submittedAt: "2026-11-01" }); await homebase.setStage(9001, "Proposal Submitted");
      await pullJob(hub, 9001);
      const dir = hub.jobs.path(9001, "estimate", "sent"); mkdirSync(dir, { recursive: true });
      copyFileSync(PDF, path.join(dir, "Sample - Reconstruction Estimate.pdf"));
    };
    const won = setup(async () => { await won.homebase.setStage(9001, "Job Won"); return { yes: true }; });
    await at(won.hub, won.homebase); won.homebase.writes.length = 0;
    expect(await refreshProposal(won.hub, 9001)).toBe("not-at-stage");
    expect(won.homebase.writes.map((w) => w.op)).toEqual(["setStage"]);

    const down = setup(() => ({ yes: true }));
    await at(down.hub, down.homebase);
    const real = down.homebase.setProposal.bind(down.homebase);
    down.homebase.setProposal = async () => { throw new Error("fetch failed"); };
    expect(await refreshProposal(down.hub, 9001)).toBe("failed");
    expect(down.said.join()).toMatch(/didn't go through \(fetch failed\)/);
    down.homebase.setProposal = real;
    expect(await refreshProposal(down.hub, 9001)).toBe("updated");
  });

  it("the newest-estimate check doesn't ask about what the sent card settled (a correction or a No)", async () => {
    for (const answer of [{ yes: false, reply: "$900.00" }, { yes: false }]) {
      const t = setup(() => answer);
      await t.homebase.setProposal(9001, { amount: 400, submittedAt: "2026-11-01" }); await t.homebase.setStage(9001, "Proposal Submitted");
      await pullJob(t.hub, 9001);
      googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1")] }]);
      expect((await checkProposalsSent(t.hub))[0].result).toBe(answer.reply ? "updated" : "skipped");
      await pullJob(t.hub, 9001);
      expect(["same", "skipped"]).toContain(await refreshProposal(t.hub, 9001));
      expect(t.cards).toHaveLength(1);
      expect((await t.homebase.getJob(9001)).proposalAmount).toBe(answer.reply ? 900 : 400);
    }
  });
});

describe("a card left waiting", () => {
  it("holds up no other job, raises no twin, and each answer is saved as it's given", async () => {
    let first!: (a: Ans) => void;
    const t = setup((a) => (a.includes("#9001") ? new Promise<Ans>((r) => (first = r)) : { yes: true }));
    await pullJob(t.hub, 9001); await pullJob(t.hub, 9002);
    t.hub.jobs.upsert(9002, { stage: "Estimating" }); await t.homebase.setStage(9002, "Estimating");
    const mail = [{ id: "t1", historyId: "1", messages: [sent("m1")] }];
    googleMail(t.hub, mail);
    const waiting = checkProposalsSent(t.hub);
    await expect.poll(() => t.cards.length).toBe(1);
    mail.push({ id: "t2", historyId: "1", messages: [sent("m2", { job: 9002 })] });
    expect((await checkProposalsSent(t.hub)).map((r) => [r.jobNumber, r.result])).toEqual([[9002, "updated"]]);
    expect(t.cards).toHaveLength(2);
    // On disk already, with the first card still open.
    expect(Object.keys(JSON.parse(readFileSync(path.join(t.hub.cfg.stateDir, "proposals-sent.json"), "utf8")).handled)).toEqual(["m2"]);
    first({ yes: false });
    expect((await waiting)[0].result).toBe("skipped");
    expect(Object.keys(JSON.parse(readFileSync(path.join(t.hub.cfg.stateDir, "proposals-sent.json"), "utf8")).handled).sort()).toEqual(["m1", "m2"]);
  });

  it("holds up no other job on the newest-estimate check either", async () => {
    let first!: (a: Ans) => void;
    const t = setup((a) => (a.includes("#9001") ? new Promise<Ans>((r) => (first = r)) : { yes: true }));
    for (const n of [9001, 9002]) {
      await t.homebase.setProposal(n, { amount: 400, submittedAt: "2026-11-01" }); await t.homebase.setStage(n, "Proposal Submitted");
      await pullJob(t.hub, n);
      const dir = t.hub.jobs.path(n, "estimate", "sent"); mkdirSync(dir, { recursive: true });
      copyFileSync(PDF, path.join(dir, "Sample - Reconstruction Estimate.pdf"));
    }
    const all = refreshProposals(t.hub);
    await expect.poll(async () => (await t.homebase.getJob(9002)).proposalAmount, { timeout: 5000 }).not.toBe(400);
    first({ yes: true });
    expect(await all).toBe(2);
  });

  it("that runs out is not a No: the web card says expired and the answer to a gone card is refused", async () => {
    const bus = new EventBus(), seen: any[] = [];
    bus.emit = (e: any) => void seen.push(e);
    const ap = new WebApprover(bus, 20, 40);
    expect(await asLater(() => ap.confirmOrReply("Found?", []))).toEqual({ yes: false, expired: true });
    expect(await ap.confirm("Pressed?")).toBe(false);
    expect(ap.answer(seen[0].id, true)).toBe(false);
    expect(seen.find((e) => e.type === "approval-done")).toMatchObject({ answer: false, expired: true });
  });
});

describe("the total of what went out", () => {
  it("reads an Xactimate export under its own name, and names it on the card", async () => {
    const t = setup(() => ({ yes: true }));
    await pullJob(t.hub, 9001);
    t.hub.jobs.upsert(9001, { estimate: { ...t.hub.jobs.get(9001).estimate, total: 5000 } });
    googleMail(t.hub, [{ id: "t1", historyId: "1", messages: [sent("m1", { file: "SAMPLE-DENVER-RC.pdf", src: path.join(sample, "Sample - Xactimate Estimate.pdf"), subject: "Sample estimate" })] }]);
    const [r] = await checkProposalsSent(t.hub);
    expect(r.amount).toBeLessThan(5000);
    expect(t.cards[0].details.join("\n")).toMatch(/You sent SAMPLE-DENVER-RC\.pdf to[\s\S]*read from SAMPLE-DENVER-RC\.pdf/);
  });

  it("finds the total at the end of a long Itemized Estimate, and takes the base scope when there are options", async () => {
    const t = testHub();
    await pullJob(t.hub, 9001);
    const long = render((d) => { const s = d.sections[0]; d.sections = Array.from({ length: 30 }, (_, i) => ({ ...s, name: `Room ${i + 1}`, items: Array.from({ length: 6 }, () => s.items).flat() })); });
    const dir = t.hub.jobs.path(9001, "estimate");
    copyFileSync(path.join(long, "estimate.json"), path.join(dir, "estimate.json"));
    const whole = (await t.hub.skill.jobTotal(path.join(dir, "estimate.json")))!;
    expect(await readPdfTotal(t.hub, 9001, path.join(long, "Sample - Itemized Estimate.pdf"))).toBe(whole.xactimateTotal);

    const opt = render((d) => { d.sections.push({ ...d.sections[0], name: "Pantry", option: "Pantry Repairs" }); });
    copyFileSync(path.join(opt, "estimate.json"), path.join(dir, "estimate.json"));
    const base = (await t.hub.skill.jobTotal(path.join(dir, "estimate.json")))!;
    expect(base.xactimateWithOptions).toBeCloseTo(base.xactimateTotal * 2, 1);
    for (const kind of ["Xactimate", "Itemized"]) expect(await readPdfTotal(t.hub, 9001, path.join(opt, `Sample - ${kind} Estimate.pdf`)), kind).toBe(base.xactimateTotal);
  }, 60_000);

  it("adds up a bid split by unit, and never swaps an estimate it can't total for an older number", async () => {
    const t = testHub();
    await pullJob(t.hub, 9001);
    renderSampleEstimate(t.hub, 9001);
    t.hub.jobs.upsert(9001, { estimate: { ...t.hub.jobs.get(9001).estimate, total: 5000 } });
    const json = t.hub.jobs.path(9001, "estimate", "estimate.json");
    const d = JSON.parse(readFileSync(json, "utf8"));
    const one = (await t.hub.skill.jobTotal(json))!.customerTotal;
    writeFileSync(json, JSON.stringify({ ...d, units: true, sections: [{ ...d.sections[0], option: "Unit 101" }, { ...d.sections[0], option: "Unit 102" }] }));
    const r = await sendoff(t.hub, 9001, { to: ["homeowner"], writer: new TemplateWriter(), yes: true });
    expect(r.proposalAmount).toBeCloseTo(one * 2, 2);
    t.hub.skill.totals = async () => [];
    await expect(sendoff(t.hub, 9001, { to: ["homeowner"], writer: new TemplateWriter(), yes: true })).rejects.toThrow(/couldn't add up the total/);
  }, 60_000);
});

describe("a send-off that has gone out", () => {
  const drafted = async (t: ReturnType<typeof setup>) => {
    await pullJob(t.hub, 9001);
    renderSampleEstimate(t.hub, 9001);
    return sendoff(t.hub, 9001, { to: ["homeowner"], writer: new TemplateWriter(), yes: true });
  };

  it("gets its Homebase card from the Sent-mail check, once, and isn't asked about again after a Yes or a No", async () => {
    for (const yes of [true, false]) {
      const t = setup(() => ({ yes }));
      const r = await drafted(t);
      t.gmail.markSent(r.drafts[0].id, "2026-12-18T16:00:00Z");
      expect((await checkProposalsSent(t.hub)).map((x) => x.result)).toEqual([yes ? "updated" : "skipped"]);
      expect(t.homebase.writes.map((w) => w.op)).toEqual(yes ? ["setProposal", "setStage"] : []);
      if (yes) expect(t.homebase.writes[0].args).toEqual({ amount: r.proposalAmount, submittedAt: "2026-12-18" });
      expect(await checkProposalsSent(t.hub)).toEqual([]);
      expect(t.cards).toHaveLength(1);
    }
  });

  it("leaves the proposal alone on a job past Proposal Submitted", async () => {
    const t = setup(() => ({ yes: true }));
    const r = await drafted(t);
    await t.homebase.setProposal(9001, { amount: 9000, submittedAt: "2026-10-01" }); await t.homebase.setStage(9001, "Work In Progress");
    t.homebase.writes.length = 0;
    t.gmail.markSent(r.drafts[0].id);
    expect((await sync(t.hub, 9001))[0]).toMatchObject({ logged: true, outcome: "past" });
    expect(t.cards).toEqual([]);
    expect(t.homebase.writes).toEqual([]);
  });

  it("doesn't log a revised send-off until that one goes out, and then with its own date", async () => {
    const t = setup(() => ({ yes: true }));
    const v1 = await drafted(t);
    t.gmail.markSent(v1.drafts[0].id, "2026-12-01T16:00:00Z");
    await sync(t.hub, 9001);
    await t.homebase.setProposal(9001, { amount: 5, submittedAt: "2026-12-01" });
    const v2 = await sendoff(t.hub, 9001, { to: ["homeowner"], writer: new TemplateWriter(), yes: true });
    t.homebase.writes.length = 0; t.cards.length = 0;
    expect(reminders(t.hub).filter((r) => r.kind === "log")).toEqual([]);
    await sync(t.hub, 9001);
    expect([t.cards, t.homebase.writes]).toEqual([[], []]);
    t.gmail.markSent(v2.drafts[0].id, "2026-12-18T16:00:00Z");
    await sync(t.hub, 9001);
    expect(t.homebase.writes[0].args).toEqual({ amount: v2.proposalAmount, submittedAt: "2026-12-18" });
  }, 30_000);

  it("a failure on one job while another is still being checked doesn't take Keystone down", async () => {
    const t = setup(() => ({ yes: true })), loose: unknown[] = [];
    const onLoose = (e: unknown) => void loose.push(e);
    process.on("unhandledRejection", onLoose);
    try {
      for (const n of [9001, 9002]) {
        await pullJob(t.hub, n);
        t.hub.jobs.upsert(n, { sendoff: { proposalAmount: 900, drafts: [{ id: `d${n}`, kind: "homeowner", to: [], subject: "", messageId: "", attachments: [], createdAt: "2026-12-18T15:00:00Z" }] } });
      }
      t.hub.gmail.draftStatus = async () => { await new Promise((r) => setTimeout(r, 60)); return { state: "sent", sentAt: "2026-12-18T16:00:00.000Z" }; };
      t.homebase.getJob = async () => { throw new Error("Homebase is down"); };
      await expect(sync(t.hub)).rejects.toThrow("Homebase is down");
      expect(loose).toEqual([]);
    } finally { process.off("unhandledRejection", onLoose); }
  });

  it("doesn't take silence for a No", async () => {
    const t = setup((_a, _d, i) => (i ? { yes: true } : { yes: false, expired: true }));
    const r = await drafted(t);
    t.gmail.markSent(r.drafts[0].id);
    expect((await checkProposalsSent(t.hub))[0].result).toBe("waiting");
    expect((await checkProposalsSent(t.hub))[0].result).toBe("updated");
  });
});
