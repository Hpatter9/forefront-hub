import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { askAmount, CHANGED, claimCard, declineSendoff, pastProposal, rememberAsked, sameAmount, sendoffDeclined } from "./proposalSent.js";

export interface SyncResult {
  jobNumber: number;
  sent: string[];
  logged: boolean;
  note?: string;
  /** How the Homebase card ended: "waiting" when it wasn't answered (or the job already has one open). */
  outcome?: "updated" | "already" | "past" | "skipped" | "waiting";
  amount?: number;
}

const PROPOSAL_SUBMITTED = "Proposal Submitted";

/** The send-off emails that went out and aren't in Homebase yet: not those of an earlier send-off, logged before this one was drafted. */
export const unlogged = (s: Job["sendoff"]) => (s.homebaseLoggedAt ? [] : s.drafts.filter((d) => d.sentAt && !d.logged && !(s.sentAt && d.sentAt <= s.sentAt)));

/**
 * For every job with send-off drafts: check Gmail for which ones went out. Once one has, ask, then set the proposal
 * amount AND submitted date (the real send date) in Homebase and move the job to Proposal Submitted if it's earlier
 * in the pipeline. Nothing is written to Homebase until a draft has actually been sent. A job past Proposal Submitted
 * is only marked as logged. The Sent-mail check (proposalSent.ts) calls this as soon as it sees a send-off go out.
 *
 * `auto`: nobody pressed anything, so a send-off he already said No to isn't asked about again. `claimed`: the caller
 * holds the job's card.
 */
export async function sync(hub: Hub, only?: number, opts: { checkOnly?: boolean; auto?: boolean; claimed?: boolean } = {}): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  const cards: Promise<void>[] = [];
  for (const job of hub.jobs.active()) {
    if (only !== undefined && job.jobNumber !== only) continue;
    const pending = job.sendoff.drafts.filter((d) => !d.sentAt);
    if (!job.sendoff.drafts.length) continue;

    const sent: string[] = [];
    for (const d of pending) {
      const s = await hub.gmail.draftStatus({ id: d.id, messageId: d.messageId });
      if (s.state === "sent") {
        d.sentAt = s.sentAt;
        // Only this draft's line, on the job as it is now: something else may have been drafted meanwhile.
        const cur = hub.jobs.get(job.jobNumber).sendoff;
        hub.jobs.upsert(job.jobNumber, { sendoff: { ...cur, drafts: cur.drafts.map((x) => (x.id === d.id ? { ...x, sentAt: s.sentAt } : x)) } });
        sent.push(`${d.kind} (${s.sentAt?.slice(0, 10)})`);
      } else if (s.state === "gone" && !opts.checkOnly) hub.say(`#${job.jobNumber}: the ${d.kind} draft was deleted without sending.`);
    }

    const res: SyncResult = { jobNumber: job.jobNumber, sent, logged: !!job.sendoff.homebaseLoggedAt };
    results.push(res);
    const sentDrafts = unlogged(job.sendoff);
    if (!sentDrafts.length) continue;
    if (opts.checkOnly) {
      res.note = "sent; ready to log in Homebase";
      continue;
    }

    if (!job.sendoff.proposalAmount) {
      res.note = "sent, but no proposal amount on file; set it with `hub job set --total`";
      continue;
    }
    const gone = sentDrafts.map((d) => d.id).join();
    if (opts.auto && sendoffDeclined(hub, job.jobNumber, gone)) { res.outcome = "skipped"; res.note = "skipped"; continue; }
    const release = opts.claimed ? () => {} : claimCard(hub, job.jobNumber);
    if (!release) { res.outcome = "waiting"; res.note = "a card about this job's proposal is already in To review"; continue; }
    // (Another check may have logged it while this one was asking Gmail.)
    if (hub.jobs.get(job.jobNumber).sendoff.homebaseLoggedAt) { release(); res.logged = true; continue; }
    // The proposal date is when the homeowner got it (or the first email that went, if no homeowner email).
    const proposalDraft = sentDrafts.find((d) => d.kind === "homeowner") ?? sentDrafts.sort((a, b) => a.sentAt!.localeCompare(b.sentAt!))[0];
    // Each job's card on its own: one left unanswered doesn't hold up the rest.
    const card = logSendoff(hub, job, proposalDraft.sentAt!, proposalDraft.attachments[0] ?? "", res).then(() => { if (res.outcome === "skipped") declineSendoff(hub, job.jobNumber, gone); }).finally(release);
    card.catch(() => {}); // passed on below; one failing while the next job is still being read mustn't stop Keystone
    cards.push(card);
  }
  // Every card is seen through before a failure on one of them is passed on.
  const failed = (await Promise.allSettled(cards)).find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
  return results;
}

/** One job's send-off into Homebase: amount, date and stage on one card. Fills in `res`. */
async function logSendoff(hub: Hub, job: Job, sentAt: string, file: string, res: SyncResult): Promise<void> {
  const n = job.jobNumber, offered = job.sendoff.proposalAmount!, date = toLocalDate(sentAt);
  const logged = (outcome: "already" | "past", note: string) => {
    hub.jobs.upsert(n, { sendoff: { ...hub.jobs.get(n).sendoff, sentAt, homebaseLoggedAt: new Date().toISOString() } });
    Object.assign(res, { logged: true, outcome, note });
  };
  let moved = "";
  for (let tries = 0; tries < 3; tries++) {
    const hb = await hub.homebase.getJob(n);
    // Past Proposal Submitted the contract governs: a revised estimate sent then doesn't touch the original proposal.
    if (pastProposal(hb.stage)) return logged("past", `the job is at ${hb.stage}, so its proposal was left alone`);
    const needProposal = !(sameAmount(hb.proposalAmount, offered) && hb.proposalSubmittedAt);
    const needStage = hb.stage !== PROPOSAL_SUBMITTED;
    if (!needProposal && !needStage) return logged("already", "Homebase already up to date");
    // The real Homebase API stamps the proposal date as the day of the write; it can't be backdated.
    const today = toLocalDate(new Date().toISOString());
    const stampsToday = hub.homebase.kind === "api" && date !== today;
    const ans = await askAmount(hub, `Update Homebase for #${n} ${job.name}?`, [
      moved,
      needProposal ? `Proposal amount ${usd(offered)} (Homebase now: ${hb.proposalAmount !== undefined ? usd(hb.proposalAmount) : "blank"})` : "",
      needProposal ? `Proposal submitted ${date} (Homebase now: ${hb.proposalSubmittedAt || "blank"}); this starts the Day 2/5/10/21 follow-ups` : "",
      needProposal && stampsToday ? `Note: Homebase records today's date (${today}) for the proposal, not ${date}; it can't be backdated. Fix the date on the job page if it matters.` : "",
      needStage ? `Stage ${hb.stage || "?"} -> ${PROPOSAL_SUBMITTED}` : `Stage stays ${hb.stage}`,
    ].filter(Boolean), offered);
    if (ans.answer === "waiting") { Object.assign(res, { outcome: "waiting", note: "not answered yet" }); return; }
    rememberAsked(hub, n, file, offered);
    if (ans.answer === "no") { Object.assign(res, { outcome: "skipped", note: "skipped" }); return; }
    // The card may have waited days: look again before writing, and ask afresh if Homebase isn't what it showed.
    const now = await hub.homebase.getJob(n);
    if (pastProposal(now.stage) || !sameAmount(now.proposalAmount, hb.proposalAmount)) { moved = CHANGED; continue; }
    const amount = ans.amount ?? offered, stageToo = now.stage !== PROPOSAL_SUBMITTED;
    if (needProposal || ans.typed) await hub.homebase.setProposal(n, { amount, submittedAt: date });
    // Kept right away: if the stage move fails, the next card offers the amount he chose.
    if (amount !== offered) hub.jobs.upsert(n, { sendoff: { ...hub.jobs.get(n).sendoff, proposalAmount: amount } });
    if (stageToo) await hub.homebase.setStage(n, PROPOSAL_SUBMITTED, now.stage);
    const latest = hub.jobs.get(n);
    hub.jobs.upsert(n, {
      stage: PROPOSAL_SUBMITTED,
      estimate: { ...latest.estimate, status: "sent" },
      sendoff: { ...latest.sendoff, proposalAmount: amount, sentAt, homebaseLoggedAt: new Date().toISOString() },
    });
    hub.jobs.log(n, `Homebase: proposal ${usd(amount)} on ${date}${stageToo ? `, stage -> ${PROPOSAL_SUBMITTED}` : ""}`);
    Object.assign(res, { logged: true, outcome: "updated", amount });
    hub.say(`#${n}: Homebase updated.`);
    return;
  }
  Object.assign(res, { outcome: "waiting", note: "not answered yet" });
}

/** Homebase dates are local (Colorado) calendar dates. */
export function toLocalDate(iso: string, tz = "America/Denver"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
