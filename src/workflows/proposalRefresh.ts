import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { runPython } from "../agent/geminiEstimator.js";
import { asLater, confirmOrReply } from "../core/approval.js";
import type { Job } from "../core/job.js";
import { HUB_ROOT } from "../core/config.js";
import type { Hub } from "../hub.js";
import { isProposalFile, pdfTotal, typedAmount } from "./proposalSent.js";

/**
 * Keeping Homebase's proposal amount true to the newest estimate. For a job at Proposal Submitted, the newest
 * estimate / agreement PDF either put on the job in Homebase (its Documents tab) or sent to the customer (saved from
 * Sent mail into estimate/sent) is read; when its total differs from Homebase's proposal amount, a card (To review)
 * offers to update it. Each file is asked about once. Past Proposal Submitted nothing changes (the contract governs).
 */
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface ProposalFile { file: string; at: string; where: string }

/** The proposal PDFs Keystone has for a job, newest first: Homebase's Documents and what was sent to the customer. */
export function proposalFiles(hub: Hub, n: number): ProposalFile[] {
  const out: ProposalFile[] = [];
  const hb = hub.jobs.path(n, "homebase");
  try {
    const index: Record<string, { file: string; createdAt?: string; title?: string }> = JSON.parse(readFileSync(path.join(hb, "index.json"), "utf8"));
    for (const e of Object.values(index)) {
      if (!isProposalFile(e.file) && !isProposalFile(`${e.title ?? ""}.pdf`)) continue;
      if (!/\.pdf$/i.test(e.file)) continue;
      const f = path.join(hb, e.file);
      if (existsSync(f)) out.push({ file: f, at: e.createdAt || statSync(f).mtime.toISOString(), where: "on the job in Homebase" });
    }
  } catch { /* no Homebase documents read yet */ }
  const sent = hub.jobs.path(n, "estimate", "sent");
  if (existsSync(sent)) for (const f of readdirSync(sent).filter(isProposalFile)) out.push({ file: path.join(sent, f), at: statSync(path.join(sent, f)).mtime.toISOString(), where: "sent to the customer" });
  // Newest first; on the same day the customer's own estimate / agreement before an Xactimate export.
  const customer = (f: string) => (/reconstruction|agreement/i.test(path.basename(f)) ? 0 : 1);
  return out.sort((a, b) => b.at.slice(0, 10).localeCompare(a.at.slice(0, 10)) || customer(a.file) - customer(b.file) || b.at.localeCompare(a.at));
}

/** The newest proposal PDF that has a readable total, with the total. */
export async function newestProposal(hub: Hub, n: number): Promise<(ProposalFile & { amount: number }) | null> {
  for (const p of proposalFiles(hub, n).slice(0, 4)) {
    const text = await runPython(hub, path.join(HUB_ROOT, "scripts", "pdf_text.py"), [p.file, "--max-pages", "12"], hub.jobs.folder(n)).catch(() => "");
    const amount = pdfTotal(text);
    if (amount !== undefined) return { ...p, amount };
  }
  return null;
}

/** Checks one job (only at Proposal Submitted). Returns what happened. */
export async function refreshProposal(hub: Hub, n: number): Promise<"updated" | "same" | "skipped" | "none" | "not-at-stage"> {
  const j: Job = hub.jobs.get(n);
  if (j.stage !== "Proposal Submitted") return "not-at-stage";
  const newest = await newestProposal(hub, n);
  if (!newest) return "none";
  const current = j.money.proposal;
  // (What Keystone itself just wrote counts too: Homebase's figure is only re-read at the next pull.)
  if ([current, j.sendoff.proposalAmount].some((v) => v !== null && v !== undefined && Math.abs(v - newest.amount) < 1)) return "same";
  const key = `${path.basename(newest.file)}|${newest.at}|${newest.amount}`;
  if (j.proposalRefresh?.key === key) return "skipped"; // asked about this file already
  const day = new Date(newest.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" });
  const ans = await asLater(() => confirmOrReply(hub.approver, `Update #${n} ${j.name}'s proposal amount in Homebase?`, [
    `Homebase now: ${current !== null ? usd(current) : "blank"}`,
    `Newest estimate: ${usd(newest.amount)}, ${path.basename(newest.file)} (${newest.where}, ${day})`,
    "Homebase records today as the proposal date when the amount changes.",
    "Not the right number? Type the amount in the box.",
  ]));
  const typed = typedAmount(ans.reply);
  const amount = typed ?? newest.amount;
  hub.jobs.upsert(n, { proposalRefresh: { key, answeredAt: new Date().toISOString() } });
  if (!(ans.yes || typed !== undefined)) return "skipped";
  await hub.homebase.setProposal(n, { amount, submittedAt: new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" }) });
  const latest = hub.jobs.get(n);
  hub.jobs.upsert(n, { money: { ...latest.money, proposal: amount }, sendoff: { ...latest.sendoff, proposalAmount: amount } });
  hub.jobs.log(n, `Homebase: proposal updated to ${usd(amount)} (newest estimate: ${path.basename(newest.file)})`);
  hub.say(`#${n} ${j.name}: Homebase's proposal is now ${usd(amount)}.`);
  return "updated";
}

/** Every job at Proposal Submitted, one at a time (after the sync; started, not waited on: cards can wait days). */
let running = false;
export async function refreshProposals(hub: Hub): Promise<number> {
  if (running) return 0;
  running = true;
  try { return await refreshAll(hub); } finally { running = false; }
}
async function refreshAll(hub: Hub): Promise<number> {
  let n = 0;
  for (const j of hub.jobs.active().filter((x) => x.stage === "Proposal Submitted")) {
    try { if ((await refreshProposal(hub, j.jobNumber)) === "updated") n++; } catch (e) { hub.say(`#${j.jobNumber}: couldn't check the proposal amount (${(e as Error).message}).`); }
  }
  return n;
}
