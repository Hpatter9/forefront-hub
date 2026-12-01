import { describe, expect, it } from "vitest";
import { contractOf } from "../src/connectors/homebase/api.js";
import { checkContractsSigned, handoffBody, handoffReview, parseSigning } from "../src/workflows/contractSigned.js";
import { reminders } from "../src/workflows/reminders.js";
import { pullJob } from "../src/workflows/pull.js";
import { testHub } from "./helpers.js";

const confirmation = (o: Partial<{ id: string; subject: string; to: string; name: string }> = {}) => ({
  id: o.id ?? "sig1", from: "Forefront <office@forefrontteam.com>", to: [o.to ?? "sam@example.com"], cc: ["hunter@forefrontteam.com"], date: "2026-11-20T16:00:00Z",
  subject: o.subject ?? "Your signed sample - reconstruction agreement — 123 Main St, Denver",
  body: `Signed and on file\n\n*Document:* Reconstruction agreement\n\n*Property:* 123 Main St, Denver\n\n*Signed by:* ${o.name ?? "Sam Example"}\n\n*Signed on:* Nov 20, 2026\nHello ${o.name ?? "Sam Example"},\n\nThank you.`,
  attachments: [{ id: "a", filename: "Reconstruction Agreement.pdf", mimeType: "application/pdf" }], labelIds: ["INBOX"],
});

/** The test mailbox, with these confirmations sitting in it. */
function withMail(hub: any, msgs: any[]) {
  const list = hub.gmail.listThreads.bind(hub.gmail), get = hub.gmail.getThread.bind(hub.gmail);
  hub.gmail.listThreads = async (o: any) => {
    const r = await list(o);
    return { threads: [...msgs.filter(() => /signed/i.test(o?.q ?? "")).map((m) => ({ id: m.id, subject: m.subject, from: m.from, to: m.to.join(", "), date: m.date, snippet: "", messageCount: 1 })), ...r.threads] };
  };
  hub.gmail.getThread = async (id: string) => { const m = msgs.find((x) => x.id === id); return m ? { id, messages: [m] } : get(id); };
}

describe("project hand-off once it's signed and the deposit is paid", () => {
  it("waits for the deposit after the signature, then drafts Hunter's hand-off once and reminds him", async () => {
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { stage: "WA/Contract Sent" });
    withMail(hub, [confirmation()]);
    // Signed, deposit not paid: nothing yet.
    expect(await checkContractsSigned(hub)).toEqual([]);
    expect(handoffReview(hub).find((x) => x.jobNumber === 9001)).toMatchObject({ status: "waiting-deposit", to: "sam@example.com" });
    expect(hub.jobs.get(9001).log.map((l) => l.what)).toContain("Agreement signed by Sam Example (2026-11-20)");
    // Homebase shows the deposit paid: the hand-off is drafted, with the PM copied and Homebase's logging copy.
    hub.jobs.upsert(9001, { contract: { signedAt: "", depositPaid: true, depositPaidAt: "2026-11-30", fields: ["money.depositPaidOn=2026-11-30"] } });
    const r = await checkContractsSigned(hub);
    expect(r).toEqual([{ jobNumber: 9001, result: "drafted", to: "sam@example.com", name: "Sam Example" }]);
    const d = (hub.gmail as any).drafts()[0].input;
    expect(d.subject).toBe("Project Handoff");
    expect(d.to).toEqual(["Sam Example <sam@example.com>"]);
    expect(d.cc).toEqual(["Shannon Hoag <shannon@forefrontteam.com>"]);
    expect(d.bcc).toEqual(["office+9001@forefrontteam.com"]);
    expect(d.body).toBe(handoffBody("Sam", "Shannon"));
    expect(d.body).toContain("From here, Shannon will be your Project Manager and main point of contact.");
    expect(d.body.endsWith("Thank you,")).toBe(true);
    expect(handoffReview(hub).find((x) => x.jobNumber === 9001)?.status).toBe("drafted");
    expect(reminders(hub).filter((x) => x.kind === "handoff").map((x) => x.title)).toEqual(["Send the hand-off: Shannon is the PM (draft ready in Gmail)"]);
    // Never drafted twice.
    expect(await checkContractsSigned(hub)).toEqual([]);
    expect((hub.gmail as any).drafts()).toHaveLength(1);
  });

  it("counts Job Prep as signed and paid, names Homebase's PM, and leaves sent hand-offs and later jobs alone", async () => {
    const { hub } = testHub();
    await pullJob(hub, 9001);
    hub.jobs.upsert(9001, { stage: "Job Prep", team: { projectManager: "Chris Ortiz", estimator: "", owner: "" } });
    hub.jobs.upsert(9101, { name: "Later", stage: "Ordering Materials", customer: { name: "Pat Later", email: "pat@example.com", phone: "", company: "", attention: "" } });
    hub.jobs.upsert(9102, { name: "Sent", stage: "Job Prep", customer: { name: "Lee Sent", email: "lee@example.com", phone: "", company: "", attention: "" } });
    hub.jobs.upsert(9103, { name: "Open", stage: "Proposal Submitted", customer: { name: "Ann Open", email: "ann@example.com", phone: "", company: "", attention: "" } });
    hub.gmail.search = async () => [{ id: "t-sent", subject: "Project Handoff", from: "hunter@forefrontteam.com", to: "Lee Sent <lee@example.com>", date: "2026-11-10T16:00:00Z", snippet: "", messageCount: 1, labelIds: ["SENT"] }];
    const r = await checkContractsSigned(hub);
    expect(r.map((x) => x.jobNumber)).toEqual([9001]);
    const d = (hub.gmail as any).drafts()[0].input;
    expect(d.cc).toEqual(["Chris Ortiz <chris@forefrontteam.com>"]);
    expect(d.body).toBe(handoffBody("Jane", "Chris", null));
    expect(d.body).toContain("I've copied Chris on this email.");
    const review = Object.fromEntries(handoffReview(hub).map((x) => [x.jobNumber, x.status]));
    expect(review).toEqual({ 9001: "drafted", 9102: "sent", 9103: "waiting-signature" });
  });

  it("reads the confirmation, and ignores mail that isn't one", () => {
    expect(parseSigning(confirmation() as any)).toMatchObject({ to: "sam@example.com", signedBy: "Sam Example", property: "123 Main St, Denver" });
    expect(parseSigning({ ...confirmation(), from: "someone@example.com" } as any)).toBeNull();
    expect(parseSigning({ ...confirmation(), subject: "Your signed photo release — 123 Main St" } as any)).toBeNull();
    expect(parseSigning({ ...confirmation(), subject: "Your signed updated reconstruction agreement — 123 Main St" } as any)).toBeNull();
  });

  it("finds a signature and a paid deposit in the Homebase job, wherever they're kept", () => {
    expect(contractOf({ money: { depositPaidOn: "2026-11-30", contractAmount: 100 }, dates: { contractSignedAt: "2026-11-28T10:00:00Z" } })).toMatchObject({ depositPaid: true, depositPaidAt: "2026-11-30", signedAt: "2026-11-28T10:00:00Z" });
    expect(contractOf({ deposit: { amount: 5000, status: "Paid", paidAt: "2026-12-01" } })).toMatchObject({ depositPaid: true, depositPaidAt: "2026-12-01" });
    expect(contractOf({ invoices: [{ number: "0449-2285 DP", status: "open" }] }).depositPaid).toBeUndefined();
    expect(contractOf({ invoices: [{ title: "Deposit invoice", status: "paid", paidOn: "2026-12-02" }] })).toMatchObject({ depositPaid: true, depositPaidAt: "2026-12-02" });
    expect(contractOf({ money: { proposalAmount: 100 } })).toEqual({ fields: [] });
  });
});
