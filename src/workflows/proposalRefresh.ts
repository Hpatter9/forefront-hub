import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { asLater } from "../core/approval.js";
import type { Job } from "../core/job.js";
import { isForInsurance } from "../core/estimateNames.js";
import type { Hub } from "../hub.js";
import { askAmount, cardOpen, CHANGED, claimCard, isProposalFile, maybeProposalFile, readPdfTotal, rememberAsked } from "./proposalSent.js";

/**
 * Keeping Homebase's proposal amount true to the newest estimate. For a job at Proposal Submitted, the newest
 * estimate / agreement PDF either put on the job in Homebase (its Documents tab) or sent to the customer (saved from
 * Sent mail into estimate/sent) is read; when its total differs from Homebase's proposal amount, a card (To review)
 * offers to update it. Each total is asked about once (here or on the "Estimate sent" card). Past Proposal Submitted nothing changes (the contract governs).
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
      // A supplement, or the copy made for the carrier, isn't the customer's price (either name may say so).
      if ([e.file, `${e.title ?? ""}.pdf`].some((x) => /supplement/i.test(x) || isForInsurance(x))) continue;
      const f = path.join(hb, e.file);
      if (existsSync(f)) out.push({ file: f, at: e.createdAt || statSync(f).mtime.toISOString(), where: "on the job in Homebase" });
    }
  } catch { /* no Homebase documents read yet */ }
  const sent = hub.jobs.path(n, "estimate", "sent");
  if (existsSync(sent)) for (const f of readdirSync(sent).filter((x) => maybeProposalFile(x) && !isForInsurance(x))) out.push({ file: path.join(sent, f), at: statSync(path.join(sent, f)).mtime.toISOString(), where: "sent to the customer" });
  // Newest first; on the same day the customer's own estimate / agreement before an Xactimate export.
  const customer = (f: string) => (/reconstruction|agreement/i.test(path.basename(f)) ? 0 : 1);
  return out.sort((a, b) => b.at.slice(0, 10).localeCompare(a.at.slice(0, 10)) || customer(a.file) - customer(b.file) || b.at.localeCompare(a.at));
}

/** The newest proposal PDF that has a readable total, with the total. */
export async function newestProposal(hub: Hub, n: number): Promise<(ProposalFile & { amount: number }) | null> {
  for (const p of proposalFiles(hub, n).slice(0, 4)) {
    const amount = await readPdfTotal(hub, n, p.file).catch(() => undefined);
    if (amount !== undefined) return { ...p, amount };
  }
  return null;
}

type Refreshed = "updated" | "same" | "skipped" | "none" | "not-at-stage" | "waiting" | "failed";
/** Checks one job (only at Proposal Submitted). Returns what happened. */
export async function refreshProposal(hub: Hub, n: number): Promise<Refreshed> {
  const r = await look(hub, n);
  return typeof r === "string" ? r : r.ask();
}

/** Reads the job's newest estimate; when Homebase's amount differs, `ask` puts up the card and writes what he OKs. */
async function look(hub: Hub, n: number): Promise<Refreshed | { ask: () => Promise<Refreshed> }> {
  const j: Job = hub.jobs.get(n);
  if (j.stage !== "Proposal Submitted") return "not-at-stage";
  if (cardOpen(hub, n)) return "waiting"; // a card about this job's proposal is already up
  const newest = await newestProposal(hub, n);
  if (!newest) return "none";
  // (What Keystone itself just wrote counts too: Homebase's figure is only re-read at the next pull.)
  if ([j.money.proposal, j.sendoff.proposalAmount].some((v) => v !== null && v !== undefined && Math.abs(v - newest.amount) < 1)) return "same";
  // Asked about this total already, by either check (the key ends in the total it was asked about).
  const asked = Number(j.proposalRefresh?.key.split("|").at(-1) || NaN);
  if (Math.abs(asked - newest.amount) < 0.005) return "skipped";
  return { ask: () => ask(hub, j, newest) };
}

async function ask(hub: Hub, j: Job, newest: ProposalFile & { amount: number }): Promise<Refreshed> {
  const n = j.jobNumber, file = path.basename(newest.file);
  const release = claimCard(hub, n);
  if (!release) return "waiting";
  try {
    const day = new Date(newest.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" });
    let moved = "";
    for (let tries = 0; tries < 3; tries++) {
      const hb = await hub.homebase.getJob(n);
      const shown = hb.proposalAmount;
      if (hb.stage !== "Proposal Submitted") {
        if (moved) hub.say(`#${n} ${j.name} is at ${hb.stage} now, so its proposal amount was left alone.`);
        return "not-at-stage";
      }
      if (shown !== undefined && Math.abs(shown - newest.amount) < 1) return "same";
      const ans = await asLater(() => askAmount(hub, `Update #${n} ${j.name}'s proposal amount in Homebase?`, [
        moved,
        `Homebase now: ${shown !== undefined ? usd(shown) : "blank"}`,
        `Newest estimate: ${usd(newest.amount)}, ${file} (${newest.where}, ${day})`,
        "Homebase records today as the proposal date when the amount changes.",
        "Not the right number? Type the amount in the box.",
      ].filter(Boolean), newest.amount));
      if (ans.answer === "waiting") return "waiting";
      if (ans.answer === "no") { rememberAsked(hub, n, file, newest.amount); return "skipped"; }
      const amount = ans.amount ?? newest.amount;
      try {
        // The card may have waited days: look again before writing, and ask afresh if Homebase isn't what it showed.
        const now = await hub.homebase.getJob(n);
        if (now.stage !== hb.stage || (now.proposalAmount ?? null) !== (shown ?? null)) { moved = CHANGED; continue; }
        await hub.homebase.setProposal(n, { amount, submittedAt: new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" }) });
      } catch (e) {
        hub.say(`#${n} ${j.name}: the proposal update to ${usd(amount)} didn't go through (${(e as Error).message}). Keystone will ask again.`);
        return "failed";
      }
      rememberAsked(hub, n, file, newest.amount);
      const latest = hub.jobs.get(n);
      hub.jobs.upsert(n, { money: { ...latest.money, proposal: amount }, sendoff: { ...latest.sendoff, proposalAmount: amount } });
      hub.jobs.log(n, `Homebase: proposal updated to ${usd(amount)} (newest estimate: ${file})`);
      hub.say(`#${n} ${j.name}: Homebase's proposal is now ${usd(amount)}.`);
      return "updated";
    }
    return "waiting";
  } finally {
    release();
  }
}

/**
 * Every job at Proposal Submitted (after the sync; started, not waited on: cards can wait days). The estimates are
 * read one job at a time; the cards go up side by side, so one left waiting never holds up another job.
 */
let running = false;
export async function refreshProposals(hub: Hub): Promise<number> {
  if (running) return 0;
  running = true;
  const cards: Promise<Refreshed>[] = [];
  const failed = (n: number, e: unknown): Refreshed => { hub.say(`#${n}: couldn't check the proposal amount (${(e as Error).message}).`); return "failed"; };
  try {
    for (const j of hub.jobs.active().filter((x) => x.stage === "Proposal Submitted")) {
      try {
        const r = await look(hub, j.jobNumber);
        if (typeof r !== "string") cards.push(r.ask().catch((e) => failed(j.jobNumber, e)));
      } catch (e) { failed(j.jobNumber, e); }
    }
  } finally { running = false; }
  return (await Promise.all(cards)).filter((r) => r === "updated").length;
}
