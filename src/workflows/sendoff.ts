import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createGeneratedDraft } from "./generated.js";
import path from "node:path";
import { intakeAddress } from "../connectors/homebase/types.js";
import type { SendoffDraft } from "../core/job.js";
import { isForInsurance, latestSupplement } from "../core/estimateNames.js";
import type { Hub } from "../hub.js";
import { downloadPhotos } from "./pull.js";
import type { EmailWriter, PhotoInfo, Recipient } from "./writer.js";
import { applyCarrierRule, ruleForJob } from "./carriers.js";

export interface SendoffOptions {
  to: Recipient[];
  writer: EmailWriter;
  cc?: string[];
  /** Skip the "create these drafts?" question. Drafts are never sent either way. */
  yes?: boolean;
  /** Reuse an existing photo report in estimate/ instead of building a new one. */
  reusePhotoReport?: boolean;
}

export interface SendoffResult {
  drafts: SendoffDraft[];
  proposalAmount?: number;
  skipped?: string;
}

export function estimateFiles(hub: Hub, jobNumber: number) {
  const pdfs = hub.jobs.files(jobNumber, "estimate", /\.pdf$/i);
  // The carrier's own copy ("<Last> - For Insurance - ...") is never the customer's document.
  const find = (suffix: string) => pdfs.find((f) => f.endsWith(suffix) && !isForInsurance(f));
  const forInsurance = pdfs.find((f) => f.endsWith("- Itemized Estimate.pdf") && isForInsurance(f));
  const json = hub.jobs.path(jobNumber, "estimate", "estimate.json");
  return {
    estimate: find("- Reconstruction Estimate.pdf"),
    agreement: find("- Reconstruction Agreement.pdf"),
    xactimate: find("- Xactimate Estimate.pdf"),
    itemized: find("- Itemized Estimate.pdf"),
    /** The line-item document that goes to adjusters: the carrier's own copy when one was made, the Itemized Estimate (Hunter, 2026-12), else the Xactimate one. */
    lineItems: forInsurance ?? find("- Itemized Estimate.pdf") ?? find("- Xactimate Estimate.pdf"),
    /** The newest "<Last> - Supplement Request <n>.pdf". Not the estimate, and never the job's amount. */
    supplement: latestSupplement(pdfs),
    photoReport: find("- Photo Report.pdf"),
    estimateJson: existsSync(json) ? json : undefined,
  };
}

/**
 * Send-off: Gmail drafts (never sent) for the homeowner and/or adjuster with the right PDFs attached and the job's
 * Homebase log address BCC'd. Homebase is NOT touched here: `hub sync` sets the proposal amount + date and the
 * stage once Gmail shows the drafts actually went out, so the follow-up sequence starts on the real send date.
 */
export async function sendoff(hub: Hub, jobNumber: number, o: SendoffOptions): Promise<SendoffResult> {
  const job = hub.jobs.get(jobNumber);
  const files = estimateFiles(hub, jobNumber);
  const problems: string[] = [];
  let broken = false; // the skill found something wrong with the estimate

  // ---- totals, from the skill's own math
  let total = job.estimate.total;
  let xactimateTotal: number | undefined;
  if (files.estimateJson) {
    // The estimate on file or nothing: an older total the job remembers must not go out with a new estimate.
    const t = await hub.skill.jobTotal(files.estimateJson).catch((e: Error) => { broken = true; problems.push(e.message); return undefined; });
    total = t?.customerTotal;
    // (The carrier's own copy leaves out the owner's options, so its total isn't this one.)
    xactimateTotal = files.lineItems && isForInsurance(files.lineItems) ? undefined : t?.xactimateTotal;
  }
  const est = files.estimateJson ? JSON.parse(readFileSync(files.estimateJson, "utf8")) : {};

  // ---- who gets what
  const plan: { kind: Recipient; to: string; attachments: string[] }[] = [];
  const rule = ruleForJob(hub, job);
  for (const kind of o.to) {
    if (kind === "homeowner") {
      if (!job.customer.email) problems.push(job.customer.company ? `No email for ${job.customer.company} (the management company) in Homebase: add their contact or billing email.` : "No homeowner email (Homebase contact or `hub job set` it).");
      if (!files.estimate) problems.push("No '<Last Name> - Reconstruction Estimate.pdf' in estimate/.");
      plan.push({ kind, to: job.customer.email, attachments: [files.estimate ?? ""] });
    } else {
      // A carrier with its own rule (State Farm's claims inbox) is where the adjuster email goes.
      if (!rule && !job.adjuster.email) problems.push("No adjuster email (Homebase contact or `hub job set --adjuster-email`).");
      if (rule && !job.claimNumber.trim()) problems.push(`${rule.carrier} needs the claim number as the subject, and this job has none in Homebase.`);
      if (!files.lineItems) problems.push("No '<Last Name> - Itemized Estimate.pdf' in estimate/.");
      plan.push({ kind, to: rule?.to ?? job.adjuster.email, attachments: [files.lineItems ?? ""] }); // + photo report below
    }
  }
  if (total === undefined && o.to.includes("homeowner") && !broken) problems.push(files.estimateJson ? "Keystone couldn't add up the total of the estimate in estimate/estimate.json." : "No estimate total (no estimate/estimate.json).");
  if (problems.length) throw new Error(`Can't draft the send-off for #${jobNumber}:\n  - ${problems.join("\n  - ")}`);

  const bcc = intakeAddress(jobNumber);
  // The carrier's copy is made on its own, so a later change to the estimate doesn't reach it by itself.
  const copy = o.to.includes("adjuster") && files.lineItems && isForInsurance(files.lineItems) ? files.lineItems : undefined;
  const newer = copy && [files.itemized, files.estimateJson].some((f) => f && statSync(f).mtimeMs > statSync(copy).mtimeMs + 5 * 60_000);
  const stale = newer ? `Check first: ${path.basename(copy)} is older than the estimate now on the job, so its numbers may be out of date.` : "";
  if (stale && o.yes) hub.say(stale);
  const lines = plan.map((p) => `${p.kind.padEnd(9)} -> ${p.to}  [${p.attachments.map((a) => path.basename(a)).join(", ")}${p.kind === "adjuster" ? ", photo report" : ""}]`);
  if (!o.yes) {
    const ok = await hub.approver.confirm(`Draft the send-off for #${jobNumber} ${job.name}? (drafts only; nothing is sent)`, [
      ...lines,
      stale,
      `bcc ${bcc}`,
      total !== undefined ? `total ${usd(total)}${xactimateTotal !== undefined ? `  (Xactimate ${usd(xactimateTotal)})` : ""}` : "",
    ].filter(Boolean));
    if (!ok) return { drafts: [], skipped: "cancelled" };
  }

  // ---- photo report for the adjuster
  const adj = plan.find((p) => p.kind === "adjuster");
  if (adj) {
    let report = o.reusePhotoReport ? files.photoReport : undefined;
    if (!report) report = await buildPhotoReport(hub, jobNumber, o.writer, files.estimateJson);
    adj.attachments.push(report);
  }

  // ---- drafts
  const drafts: SendoffDraft[] = [];
  for (const p of plan) {
    const written = await o.writer.writeEmail({
      job,
      kind: p.kind,
      total,
      xactimateTotal,
      attachments: p.attachments.map((a) => path.basename(a)),
      priceList: est.price_list,
    });
    const body = written.body;
    // The adjuster's copy follows the carrier's rule: its address, and the subject it files by (the claim number).
    const addressed = p.kind === "adjuster" && rule ? applyCarrierRule(rule, job, { to: [p.to, job.adjuster.email].filter(Boolean), cc: o.cc, subject: written.subject }) : { to: [p.to], cc: o.cc, subject: written.subject };
    const subject = addressed.subject;
    const ref = await createGeneratedDraft(hub, { to: addressed.to, cc: addressed.cc, bcc: [bcc], subject, body, attachments: p.attachments }, { jobNumber, source: "Send-off", toInsurance: p.kind === "adjuster" });
    const d: SendoffDraft = { id: ref.id, kind: p.kind, to: addressed.to, subject, messageId: ref.messageId, attachments: p.attachments.map((a) => path.basename(a)), createdAt: new Date().toISOString() };
    drafts.push(d);
    writeFileSync(hub.jobs.path(jobNumber, "email", `${d.createdAt.slice(0, 10)}-${p.kind}.txt`), `To: ${p.to}\nBcc: ${bcc}\nSubject: ${subject}\nAttachments: ${d.attachments.join(", ")}\n\n${body}\n`);
    hub.say(`Draft for ${p.kind}: "${subject}" -> ${p.to} (bcc ${bcc})`);
  }

  const latest = hub.jobs.get(jobNumber);
  hub.jobs.upsert(jobNumber, {
    estimate: { ...latest.estimate, total: total ?? latest.estimate.total },
    sendoff: { drafts: [...latest.sendoff.drafts.map((d) => (latest.sendoff.homebaseLoggedAt ? { ...d, logged: true } : d)), ...drafts], proposalAmount: o.to.includes("homeowner") || latest.sendoff.proposalAmount === undefined ? total : latest.sendoff.proposalAmount, homebaseLoggedAt: null },
  });
  hub.jobs.log(jobNumber, `Send-off drafted: ${drafts.map((d) => d.kind).join(" + ")}`);
  hub.say("Review the drafts and send them. Within a minute or so of sending, a card asks to put the proposal in Homebase.");
  return { drafts, proposalAmount: total };
}

async function buildPhotoReport(hub: Hub, jobNumber: number, writer: EmailWriter, estimateJson?: string): Promise<string> {
  // Photos live in CompanyCam. Claude picks from small preview copies; only the picked ones download full size.
  const photosDir = hub.jobs.path(jobNumber, "photos");
  const previewDir = path.join(photosDir, "previews");
  const all = await downloadPhotos(hub, jobNumber, { size: "web", dir: previewDir });
  const photos: PhotoInfo[] = JSON.parse(readFileSync(path.join(previewDir, "index.json"), "utf8"));
  if (!all.length) throw new Error("No photos for the photo report (the CompanyCam project is empty).");
  const job = hub.jobs.get(jobNumber);
  const picks = await writer.pickPhotos(job, photos, previewDir);
  await downloadPhotos(hub, jobNumber, { size: "original", dir: photosDir, only: picks.map((p) => p.file) });
  const picksFile = path.join(photosDir, "report-picks.json");
  writeFileSync(
    picksFile,
    JSON.stringify({ customer: job.customer.name || undefined, address: job.address || undefined, claim_number: job.claimNumber || undefined, date_of_loss: job.dateOfLoss || undefined, photos: picks }, null, 2),
  );
  const out = await hub.skill.photoReport({ picks: picksFile, photosDir, estimateJson, outDir: hub.jobs.path(jobNumber, "estimate") });
  hub.say(`Photo report: ${out} (${picks.length} photos)`);
  return out;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
