import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { applyCarrierRule, ruleForJob } from "./carriers.js";
import { HANDOFF_SUBJECT, handoffBody, pmFor } from "./contractSigned.js";
import { estimateFiles } from "./sendoff.js";

/**
 * The emails Hunter writes over and over, as starters on the job page's "Email" menu: picked, they open in the
 * compose window already addressed (the job's Homebase log address in Bcc as always), with the subject, his usual
 * wording filled in from the job (first names, address, claim number, PM) and the right PDFs from the job folder
 * attached. Nothing is sent: it's a Gmail draft he reads, edits and sends himself.
 *
 * The wording is his ("Hi Blake," ... "Thanks,"; Gmail adds the signature). Any of them can be reworded without a
 * code change in <data>/email-templates.json: { "<id>": { "subject": "...", "body": "..." } }, using the same
 * {first}, {address}, {street}, {claim}, {carrier}, {pm}, {adjusterFirst} and {amount} blanks.
 */
export interface EmailTemplate {
  id: string;
  label: string;
  /** Who it goes to. */
  to: "customer" | "adjuster";
  /** The stages it's most useful in (shown first on the menu); empty means any. */
  stages: string[];
  subject: string;
  body: string;
  /** PDFs from the job's estimate folder to attach when they're there. */
  attach?: ("estimate" | "agreement" | "xactimate" | "itemized" | "lineItems" | "supplement" | "photoReport")[];
}

export const TEMPLATES: EmailTemplate[] = [
  {
    id: "walk", label: "Set up the scope walk", to: "customer", stages: ["Qualify", "Lead", "FDA", "Scope Walk"],
    subject: "Scheduling a walkthrough – {street}",
    body: "Hi {first},\n\nI'm the estimator with Forefront for the repairs at {address}. I'd like to come out and walk the damage so I can put your estimate together. It usually takes about 30 to 45 minutes.\n\nWhat days and times work best for you this week?\n\nThanks,",
  },
  {
    id: "homeownerFollowup", label: "Follow up on the estimate (homeowner)", to: "customer", stages: ["Proposal Submitted", "Proposal Review"],
    subject: "Your Reconstruction Estimate – {street}",
    body: "Hi {first},\n\nJust checking in on the estimate I sent over for {address}. Do you have any questions, or anything you'd like me to change?\n\nOnce you're ready, I can send over the agreement and get you on the schedule.\n\nThanks,",
  },
  {
    id: "adjusterFollowup", label: "Follow up with the adjuster", to: "adjuster", stages: ["Proposal Submitted", "Proposal Review", "Supplement"],
    subject: "{claimSubject}",
    body: "Hi {adjusterFirst},\n\nI wanted to check in on the estimate I sent over for {address}{claimNote}. Have you had a chance to review it?\n\nLet me know if you need anything else from me to keep it moving (photos, measurements, or a quick call).\n\nThanks,",
  },
  {
    id: "adjusterApproval", label: "Ask the adjuster for their approved estimate", to: "adjuster", stages: ["Proposal Submitted", "Supplement", "Job Won"],
    subject: "{claimSubject}",
    body: "Hi {adjusterFirst},\n\nCould you send over your approved estimate for {address}{claimNote} when you have it? I'd like to match our scope to it so we're all working from the same number.\n\nThanks,",
  },
  {
    id: "supplement", label: "Send a supplement to the adjuster", to: "adjuster", stages: ["Supplement", "Job Won", "Job Prep", "In Progress"],
    subject: "{claimSubject}",
    body: "Hi {adjusterFirst},\n\nAttached is a supplement for {address}{claimNote}. Once we got into it we found [what was found], so I've added [what was added]. The photo report shows what we found.\n\nPlease let me know if you have any questions or need anything else from me.\n\nThanks,",
    attach: ["supplement", "photoReport"],
  },
  {
    id: "agreement", label: "Send the agreement and deposit request", to: "customer", stages: ["Proposal Submitted", "Job Won", "WA/Contract Sent"],
    subject: "Reconstruction Agreement – {street}",
    body: "Hi {first},\n\nAttached is the reconstruction agreement for {address}{amountNote}. Once it's signed and the deposit is in, we'll get you on the schedule and {pmFirst} will reach out to plan the work.\n\nLet me know if you have any questions.\n\nThanks,",
    attach: ["agreement"],
  },
];

const custom = (hub: Hub): Record<string, { subject?: string; body?: string }> => {
  const f = path.join(hub.cfg.stateDir, "email-templates.json");
  try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; } catch { return {}; }
};

const firstName = (s: string) => (s || "").replace(/\(.*?\)/g, "").trim().split(/[\s,]+/).filter(Boolean)[0] ?? "";
const usd = (n: number | null | undefined) => (n == null ? "" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const mailbox = (name: string, email: string) => (email ? (name ? `${name} <${email}>` : email) : "");

/** The blanks a template can use, from the job. */
export function blanks(hub: Hub, j: Job): Record<string, string> {
  const pm = pmFor(hub, j);
  const street = (j.address || "").split(",")[0].trim() || j.name;
  const amount = j.money?.contract ?? j.money?.proposal ?? j.estimate.total ?? null;
  return {
    first: firstName(j.customer.attention || j.customer.name) || "there",
    address: j.address ? j.address.replace(/,\s*(CO|Colorado)\b.*$/i, "").trim() : j.name,
    street,
    claim: j.claimNumber,
    claimNote: j.claimNumber ? ` (claim ${j.claimNumber})` : "",
    claimSubject: j.claimNumber ? `Claim ${j.claimNumber} – ${street}` : `${street} – Reconstruction Estimate`,
    carrier: j.carrier,
    pm: pm.name,
    pmFirst: pm.first,
    adjusterFirst: firstName(j.adjuster.name) || "there",
    amount: usd(amount),
    amountNote: amount != null ? ` (${usd(amount)})` : "",
  };
}

/** A management company with no person's name on file isn't "Hi Westward,": the email opens with "Hello,". */
const greet = (j: Job, body: string) => (j.customer.company && !j.customer.attention ? body.replace(/^(?:hi|hello|hey|dear)\s+[^,\n]{1,60},/i, "Hello,") : body);
const fill = (s: string, b: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k) => (k in b ? b[k] : m));

export interface TemplateDraft { to: string[]; cc: string[]; subject: string; body: string; attach: string[]; note: string }

/** One starter filled in for a job: who it's to, the subject, the body and the files to attach. */
export function templateDraft(hub: Hub, n: number, id: string): TemplateDraft {
  const j = hub.jobs.get(n);
  const b = blanks(hub, j);
  if (id === "handoff") {
    const pm = pmFor(hub, j);
    return {
      to: [mailbox(j.customer.attention || j.customer.name, j.customer.email)].filter(Boolean),
      cc: [mailbox(pm.name, pm.email)].filter(Boolean),
      subject: HANDOFF_SUBJECT,
      body: greet(j, handoffBody(firstName(j.customer.attention || j.customer.name), pm.first, pm.usual ? { she: "She", her: "her" } : null)),
      attach: [],
      note: j.customer.email ? "" : "There's no homeowner email in Homebase: add who it goes to.",
    };
  }
  const t = TEMPLATES.find((x) => x.id === id);
  if (!t) throw new Error(`No email called "${id}".`);
  const own = custom(hub)[id] ?? {};
  let d = {
    to: [t.to === "customer" ? mailbox(j.customer.attention || j.customer.name, j.customer.email) : mailbox(j.adjuster.name, j.adjuster.email)].filter(Boolean),
    cc: [] as string[],
    subject: fill(own.subject ?? t.subject, b),
    body: t.to === "customer" ? greet(j, fill(own.body ?? t.body, b)) : fill(own.body ?? t.body, b),
  };
  const notes: string[] = [];
  // Carriers that want email at one claims address, with the claim number as the subject, get it that way.
  if (t.to === "adjuster") {
    const rule = ruleForJob(hub, j);
    if (rule) {
      const r = applyCarrierRule(rule, j, d);
      d = { to: r.to, cc: r.cc ?? [], subject: r.subject, body: d.body };
      if (r.missing) notes.push(r.missing);
    }
    if (!d.to.length) notes.push("There's no adjuster email on this job: Fix it on the dashboard, or type it in.");
  } else if (!d.to.length) notes.push("There's no homeowner email in Homebase: type who it goes to.");
  const files = estimateFiles(hub, n);
  const attach = (t.attach ?? []).map((k) => files[k]).filter((f): f is string => !!f).map((f) => path.basename(f));
  const missing = (t.attach ?? []).filter((k) => !files[k]);
  if (missing.length) notes.push(`Not in the job's estimate folder yet: ${missing.map((k) => ({ estimate: "the estimate", agreement: "the agreement", xactimate: "the Xactimate estimate", itemized: "the itemized estimate", lineItems: "the itemized estimate", supplement: "the supplement request", photoReport: "the photo report" })[k]).join(", ")}. Attach it with the folder button.`);
  return { ...d, attach, note: notes.join(" ") };
}

/** The menu for a job: the ones that fit its stage first. */
export function templateMenu(j: Job): { id: string; label: string; fits: boolean }[] {
  const list = [{ id: "handoff", label: "Project hand-off to the PM", stages: ["Job Won", "Waitlist", "WA/Contract Sent", "Job Prep"] }, ...TEMPLATES];
  return list
    .map((t) => ({ id: t.id, label: t.label, fits: !t.stages.length || t.stages.includes(j.stage) }))
    .sort((a, b) => Number(b.fits) - Number(a.fits));
}
