import { handoffReview } from "./contractSigned.js";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { noteAuthor } from "../connectors/homebase/types.js";
import { AT_OR_PAST_PROPOSAL, type Job, type JobStore } from "../core/job.js";
import type { Hub } from "../hub.js";
import { STANDARD_FILES } from "./files.js";
import { allSigns, jobMailQuery, summaryBelongs } from "./jobMail.js";

/**
 * The Today screen: what needs Hunter's attention, worked out from each job folder's job.json (kept fresh by the
 * background sync). Nothing here writes anywhere.
 */
export type ReminderKind = "reply" | "adjuster" | "walk" | "estimate" | "followup" | "stale" | "log" | "upload" | "draft" | "fix" | "handoff" | "send";

export interface Reminder {
  kind: ReminderKind;
  jobNumber: number;
  name: string;
  stage: string;
  title: string;
  detail: string;
  /** Days since the thing that started the clock. */
  days: number;
  threadId?: string;
  /** Where the job is, in plain words: the one next step for its stage (a Lead's is the scope walk, not the estimate). */
  step: string;
  /** When the brief last asked for this job's follow-up (so it comes up about twice a week, not daily). */
  nudgedAt?: string;
  /** For a "Fix in Homebase" item: the stage the job should be in (the brief offers a one-click move, which asks first). */
  toStage?: string;
  /** For a "Fix in Homebase" item Keystone can fix itself ("adjuster": find them in the job's emails). */
  fix?: "adjuster";
  /** For a reply: when the email or text came in. */
  at?: string;
  /** For a reply: why it's on the list, in a sentence (who wrote, when, what they said). */
  why?: string;
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Denver" });
const later = (a: string | undefined, b: string) => !!a && Date.parse(a) > Date.parse(b);
const sameName = (a: string, b: string) => { const k = (s: string) => s.toLowerCase().match(/[a-z]+/g)?.sort().join(" ") ?? ""; return !!k(a) && k(a) === k(b); };
type WaitingText = Job["texts"]["waitingAll"][number];
/**
 * What's waiting on Hunter for a job, if anything: an email or a text from someone on the job with nothing from him
 * after it, unless he's said it's handled or wasn't for him (that clears everything up to that moment; a newer
 * message brings it back). A text from him answers only the person he texted. `texts` has one per person waiting;
 * `text` is the newest.
 */
export function waitingOn(j: Job): { email: NonNullable<Job["pulse"]["waiting"]> | null; text: WaitingText | null; texts: WaitingText[] } {
  const p = j.pulse, tx = j.texts, cleared = j.waitingCleared?.at || "";
  const gone = (at: string) => !!cleared && !later(at, cleared);
  // An email waits on a reply unless you texted that person after it; a text waits unless you emailed, called or noted after it.
  const noAnswerNeeded = !!p.waiting && j.replyCheck?.key === `${p.waiting.at}|${p.waiting.subject}` && j.replyCheck.needsReply === false;
  const w = p.waiting;
  const texted = !!w && (tx?.toWhom ?? []).some((t) => later(t.at, w.at) && ((w.email && t.emails.includes(w.email)) || sameName(t.who, w.from)));
  const email = w && !noAnswerNeeded && !texted && !gone(w.at) ? w : null;
  const all = tx?.waitingAll?.length ? tx.waitingAll : tx?.waiting ? [tx.waiting] : [];
  const texts = all.filter((t) => days(t.at) <= SIT_DAYS && !later(p.lastMineAt, t.at) && !gone(t.at));
  return { email, text: texts[0] ?? null, texts };
}
/** Why a job says it's waiting on you, in plain words. */
export function waitingWhy(j: Job): string {
  const w = waitingOn(j);
  const parts: string[] = [];
  if (w.email) parts.push(`${w.email.from} emailed you ${when(w.email.at)} (“${w.email.subject || "no subject"}”) and nothing has gone back from you since${w.email.snippet ? `. It says: “${w.email.snippet.slice(0, 220)}”` : "."}`);
  for (const t of w.texts) parts.push(`${t.from} texted you ${when(t.at)} and you haven't answered: “${t.text}”`);
  return parts.join(" ");
}

/** The next step for each stage, in order: walk first, then the estimate, then the proposal. */
export const STAGE_STEP: Record<string, string> = {
  Qualify: "Qualify the lead, then set up the scope walk",
  Lead: "Set up the scope walk (the estimate comes after the walk)",
  FDA: "Finish the site visit, then write the estimate",
  "Scope Walk": "Do the scope walk (book it if it isn't on the calendar), then write the estimate",
  Adjustment: "Settle the scope with the adjuster, then write the estimate",
  Estimating: "Write the estimate",
  "Proposal Review": "Review the proposal and send it",
  "Proposal Submitted": "Follow up on the proposal",
  Supplement: "Work the supplement with the adjuster",
};
export const stepFor = (stage: string) => STAGE_STEP[stage] ?? "Check on the job";

/** Customer follow-ups come up about twice a week: this many days after the last contact or the last nudge. */
export const FOLLOWUP_EVERY = Number(process.env.HUB_FOLLOWUP_DAYS || 3);

export const REMINDER_GROUPS: { kind: ReminderKind; label: string; hint: string }[] = [
  { kind: "fix", label: "Fix in Homebase", hint: "Homebase is missing something or shows the wrong stage (checked every morning against your email)" },
  { kind: "handoff", label: "Hand off to the PM", hint: "Signed and deposit paid: send the hand-off email introducing the project manager (drafted for you)" },
  { kind: "reply", label: "Reply needed", hint: "Someone on the job emailed and there's no answer from you after it" },
  { kind: "adjuster", label: "Check in with the adjuster", hint: "Estimate is with the adjuster and you haven't been in touch for 7+ days" },
  { kind: "log", label: "Sent, log it in Homebase", hint: "Send-offs that went out; log the proposal" },
  { kind: "walk", label: "Set up a scope walk", hint: "Leads that need their walk before the estimate" },
  { kind: "estimate", label: "Needs an estimate", hint: "Walk stage through Estimating with no proposal yet" },
  { kind: "send", label: "Finished, not sent", hint: "The estimate is written and hasn't gone out yet" },
  { kind: "followup", label: "Follow up on proposals", hint: "Proposal Submitted and no contact for 3+ days (about twice a week)" },
  { kind: "draft", label: "Drafts waiting to send", hint: "Send-off drafts still sitting in Gmail" },
  { kind: "upload", label: "Files Homebase doesn't have", hint: "Estimate PDFs to upload" },
  { kind: "stale", label: "Not touched this week", hint: "No call, email or note in 7+ days" },
];

const PRE_ESTIMATE = new Set(["Qualify", "Lead", "FDA", "Scope Walk", "Adjustment", "Estimating", "Proposal Review"]);
const DONE = new Set(["Payment Received", "Closed Lost", "Invoiced", "Sent To Insurance", "Lien/Collections"]);
const days = (iso: string) => (iso && !Number.isNaN(Date.parse(iso)) ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 864e5)) : 999);

export function reminders(hub: Hub, extras: { needsUpload?: Set<number> } = {}): Reminder[] {
  const out: Reminder[] = [];
  const notSent = new Map(finishedNotSent(hub.jobs).map((x) => [x.jobNumber, x]));
  for (const j of hub.jobs.active()) {
    if (DONE.has(j.stage)) continue;
    const base = { jobNumber: j.jobNumber, name: j.name, stage: j.stage, step: stepFor(j.stage), nudgedAt: j.followups?.nudgedAt || undefined };
    const p = j.pulse;
    const tx = j.texts;
    const { email: emailWaiting, texts: textsWaiting } = waitingOn(j);
    if (emailWaiting) out.push({ ...base, kind: "reply", title: emailWaiting.subject || "(no subject)", detail: `from ${emailWaiting.from}`, days: days(emailWaiting.at), threadId: emailWaiting.threadId || undefined, at: emailWaiting.at, why: `${emailWaiting.from} emailed you ${when(emailWaiting.at)} and nothing has gone back from you since${emailWaiting.snippet ? `. It says: “${emailWaiting.snippet.slice(0, 220)}”` : "."}` });
    for (const textWaiting of textsWaiting) out.push({ ...base, kind: "reply", title: `Text: ${textWaiting.text}`, detail: `text from ${textWaiting.from} (answer on your phone)`, days: days(textWaiting.at), at: textWaiting.at, why: `${textWaiting.from} texted you ${when(textWaiting.at)} and you haven't answered.` });
    const waitingOnMe = !!(emailWaiting || textsWaiting.length);

    const sent = j.sendoff.drafts.filter((d) => d.sentAt);
    if (sent.length && !j.sendoff.homebaseLoggedAt) out.push({ ...base, kind: "log", title: "Send-off went out", detail: sent.map((d) => d.kind).join(" + "), days: days(sent[0].sentAt!) });
    const unsent = j.sendoff.drafts.filter((d) => !d.sentAt);
    if (unsent.length) out.push({ ...base, kind: "draft", title: unsent.map((d) => d.subject).join("; "), detail: `to ${unsent.flatMap((d) => d.to).join(", ")}`, days: days(unsent[0].createdAt) });

    // The clock for "quiet" starts at the last touch, else when the job entered its stage.
    // A follow-up you ticked off in the brief counts as contact too.
    // ...and so does a text either way.
    // ...and so does a visit on his calendar.
    const touchedAt = [p.lastTouchAt, j.followups?.doneAt, tx?.lastAt, j.calendar?.lastVisitAt].filter(Boolean).sort().at(-1) ?? "";
    const quiet = days(touchedAt || j.stageSince);
    const needsEstimate = PRE_ESTIMATE.has(j.stage) && !p.proposalAmount && !estimateFiles(hub.jobs, j).length;
    // Written but never sent: said in the brief (the dashboard has its own group for these). A send-off already
    // drafted is on the list as a draft while it's fresh.
    const finished = notSent.get(j.jobNumber);
    if (finished && !(unsent.length && days(unsent[0].createdAt) <= SIT_DAYS)) out.push({ ...base, kind: "send", title: "Estimate is written: review and send it", detail: finished.files.join(", "), days: days(finished.finishedAt), step: "Review the estimate and send it" });
    const booked = !!j.calendar?.nextAt && Date.parse(j.calendar.nextAt) > Date.now();
    const walked = !!j.calendar?.walkedAt;
    if (needsEstimate && (j.stage === "Lead" || j.stage === "Qualify") && (walked || booked)) { /* walked or booked: nothing to set up */ }
    else if (needsEstimate && ["FDA", "Scope Walk"].includes(j.stage) && booked && !walked) { /* the walk is booked: the estimate comes after it */ }
    else if (needsEstimate && (j.stage === "Lead" || j.stage === "Qualify")) out.push({ ...base, kind: "walk", title: `${j.stage}: set up the scope walk`, detail: j.address, days: days(j.stageSince) });
    else if (needsEstimate) out.push({ ...base, kind: "estimate", title: `${j.stage}: ${stepFor(j.stage).toLowerCase()}`, detail: j.address, days: days(j.stageSince) });
    // The adjuster check-in: a claim whose estimate is with the adjuster, and a week since you were last in touch.
    const adj = adjusterReview(j);
    if (adj && !waitingOnMe && adj.days >= ADJUSTER_DAYS) {
      out.push({ ...base, kind: "adjuster", title: `Check in with ${adj.who} on the review status`, detail: adj.since, days: adj.days });
    } else if (j.stage === "Proposal Submitted" && quiet >= FOLLOWUP_EVERY && !waitingOnMe) {
      out.push({ ...base, kind: "followup", title: p.proposalAmount ? `$${p.proposalAmount.toLocaleString("en-US", { minimumFractionDigits: 2 })} proposal` : "Proposal out", detail: p.lastTouch ? `last: ${p.lastTouch}` : `in stage since ${j.stageSince}`, days: quiet });
    } else if (!needsEstimate && !finished && !waitingOnMe && p.checkedAt && quiet >= 7 && quiet < 999) {
      out.push({ ...base, kind: "stale", title: p.lastTouch ? `Last: ${p.lastTouch}` : "No activity on record", detail: j.stage, days: quiet });
    }
    if (extras.needsUpload?.has(j.jobNumber)) out.push({ ...base, kind: "upload", title: "Estimate files not in Homebase", detail: "", days: 0 });
    for (const f of homebaseFixes(j)) out.push({ ...base, kind: "fix", title: f.title, detail: f.detail, days: f.days, ...(f.toStage ? { toStage: f.toStage } : {}), ...(f.fix ? { fix: f.fix } : {}) });
  }
  // Signed and deposit paid: the hand-off to the project manager (drafted by contractSigned.ts) waits on Hunter.
  for (const h of handoffReview(hub)) {
    if (h.status !== "ready" && h.status !== "drafted") continue;
    out.push({
      jobNumber: h.jobNumber, name: h.name, stage: h.stage, step: stepFor(h.stage), kind: "handoff",
      title: h.status === "drafted" ? `Send the hand-off: ${h.pm} is the PM (draft ready in Gmail)` : `Signed and deposit paid: send the hand-off (${h.pm} is the PM)`,
      detail: h.why, days: 0, ...(h.threadId ? { threadId: h.threadId } : {}),
    });
  }
  return out.sort((a, b) => b.days - a.days);
}

/**
 * What Homebase has wrong or missing on a job, judged from what Keystone knows (its emails, the send-offs, the signed
 * agreement): an insurance job with no adjuster email, a proposal that went out while the stage still says it hasn't,
 * a signed agreement on a job not yet marked won. Listed in the brief under "Fix in Homebase".
 */
export function homebaseFixes(j: Job): { title: string; detail: string; days: number; toStage?: string; fix?: "adjuster" }[] {
  const out: { title: string; detail: string; days: number; toStage?: string; fix?: "adjuster" }[] = [];
  const claim = j.insurance === "claim" || !!j.claimNumber || !!j.carrier;
  const guess = j.pulse.adjusterGuess;
  if (claim && !DONE.has(j.stage) && j.stage !== "Job Won") {
    // What Homebase itself has decides it (the job's own copy may have been filled from the emails). A job pulled
    // before Homebase's adjuster was recorded counts its Homebase-sourced adjuster as there.
    const inHomebase = !!j.homebaseAdjuster || (!!j.adjuster.email && !guess);
    if (inHomebase) { /* nothing to fix */ }
    else if (!j.adjuster.email) out.push({ title: "Adjuster email missing", detail: `${j.carrier || "Insurance"}${j.claimNumber ? ` claim ${j.claimNumber}` : ""}: add the adjuster on the job's contacts`, days: days(j.stageSince), fix: "adjuster" });
    else out.push({ title: "Adjuster isn't in Homebase", detail: `Keystone found ${j.adjuster.name || j.adjuster.email} <${j.adjuster.email}> in the emails${guess?.why ? ` (${guess.why})` : ""}; Fix it adds them in Homebase`, days: days(j.stageSince), fix: "adjuster" });
  }
  if (j.calendar?.walkedAt && ["Qualify", "Lead", "FDA", "Scope Walk"].includes(j.stage)) {
    const day = new Date(j.calendar.walkedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" });
    out.push({ title: `Walked ${day}, stage still ${j.stage}`, detail: "the walk is on your calendar: move it to Estimating", days: days(j.calendar.walkedAt), toStage: "Estimating" });
  }
  const sentAt = j.sendoff.sentAt || j.sendoff.drafts.find((d) => d.sentAt)?.sentAt || "";
  if (PRE_ESTIMATE.has(j.stage) && (sentAt || j.estimate.status === "sent" || j.pulse.proposalAmount)) {
    out.push({ title: `Stage says ${j.stage}, but the proposal went out`, detail: sentAt ? `sent ${sentAt.slice(0, 10)}: move it to Proposal Submitted` : "Homebase has a proposal amount: move it to Proposal Submitted", days: days(sentAt || j.stageSince), toStage: "Proposal Submitted" });
  }
  const signed = [...j.log].reverse().map((l) => l.what.match(/agreement signed(?: by [^(]*)? \(?(\d{4}-\d{2}-\d{2})/i)?.[1]).find(Boolean);
  if (signed && (PRE_ESTIMATE.has(j.stage) || j.stage === "Proposal Submitted")) {
    out.push({ title: `Agreement signed, stage still ${j.stage}`, detail: `signed ${signed}: move it to Job Won`, days: days(signed), toStage: "Job Won" });
  }
  return out;
}

/** Drafts, tasks and texts waiting on an answer drop off after this many days of sitting (HUB_SIT_DAYS): by then
 *  they were handled some other way (Hunter's call). */
export const SIT_DAYS = Number(process.env.HUB_SIT_DAYS || 10);
/** An email waits on a reply only for this long (HUB_REPLY_DAYS); after that it was dealt with some other way. */
export const REPLY_DAYS = Number(process.env.HUB_REPLY_DAYS || 21);

/**
 * Whether the newest email in a thread is written to Hunter: he's on the To line. Cc'd only, or sent just to the
 * office or someone else, it's for his information and not a reply he owes. (No To line known: counts.)
 */
export function addressedToMe(t: { to?: string; cc?: string }, me: string): boolean {
  if (t.to === undefined || !t.to.trim()) return true;
  return t.to.toLowerCase().includes(me.toLowerCase());
}

/** Stages where the work is Hunter's (estimating through the proposal and supplements); later stages belong to the PM. */
const ESTIMATOR_STAGES = new Set([...PRE_ESTIMATE, "Proposal Submitted", "Supplement"]);
/** How recent each kind of item has to be for the brief (days since its clock started). */
export const BRIEF_MAX_DAYS: Record<ReminderKind, number> = { reply: REPLY_DAYS, adjuster: 45, followup: 45, stale: 30, walk: 60, estimate: 60, send: 60, log: 30, draft: SIT_DAYS, upload: 30, fix: 999, handoff: 999 };

/**
 * The reminders that belong in Hunter's brief: his own action items, and recent ones. Leaves out quiet jobs that
 * are in someone else's stage (production, billing), and anything old enough that it's no longer today's work
 * (it still shows on the dashboard). Returns what was left out, so the brief can say so.
 */
/**
 * The dashboard's "Needs you": the brief's own filter (his stages, recent enough), without the things that aren't
 * his to act on there: "not touched this week" (information, not a task) and the Homebase steps that already come as
 * Yes/No cards (log the send-off, upload the files), and finished estimates, which have their own group there
 * (`finishedNotSent`).
 */
export function dashboardItems(list: Reminder[], o: { coveringPm?: boolean } = {}): Reminder[] {
  return briefItems(list, o).items.filter((r) => !["stale", "log", "upload", "send"].includes(r.kind));
}

export function briefItems(list: Reminder[], o: { coveringPm?: boolean } = {}): { items: Reminder[]; left: Reminder[] } {
  const items: Reminder[] = [];
  const left: Reminder[] = [];
  for (const r of list) {
    const notMine = !o.coveringPm && (r.kind === "stale" || r.kind === "followup") && !ESTIMATOR_STAGES.has(r.stage);
    const old = r.days > (BRIEF_MAX_DAYS[r.kind] ?? 30);
    // Follow-ups twice a week: if the brief already asked in the last few days, it waits.
    const askedLately = (r.kind === "followup" || r.kind === "stale") && !!r.nudgedAt && days(r.nudgedAt) < FOLLOWUP_EVERY;
    (notMine || old || askedLately ? left : items).push(r);
  }
  return { items, left };
}

/** Days without contact before the adjuster check-in shows (HUB_ADJUSTER_DAYS to change it). */
export const ADJUSTER_DAYS = Number(process.env.HUB_ADJUSTER_DAYS || 7);
/** Stages where the estimate is sitting with the adjuster. */
const WITH_ADJUSTER = new Set(["Adjustment", "Proposal Review", "Proposal Submitted", "Supplement"]);

/** When a job's estimate is with the adjuster: who, and how long since you were last in touch with them. */
export function adjusterReview(j: Job): { who: string; days: number; since: string } | null {
  if (!j.adjuster.email && !j.adjuster.name) return null;
  if (j.insurance === "oop") return null;
  const sentToAdjuster = j.sendoff.drafts.filter((d) => d.kind === "adjuster" && d.sentAt).map((d) => d.sentAt!).sort().at(-1);
  if (!WITH_ADJUSTER.has(j.stage) && !(sentToAdjuster && !DONE.has(j.stage) && !["Job Won", "Closed Lost"].includes(j.stage))) return null;
  const p = j.pulse;
  // A text with the adjuster counts as being in touch.
  const adjText = j.texts?.last.endsWith(j.adjuster.name) && j.adjuster.name ? j.texts.lastAt : "";
  const clocks = [p.adjusterTouchAt, sentToAdjuster, adjText, j.stageSince].filter((x): x is string => !!x && !Number.isNaN(Date.parse(x)));
  if (!clocks.length) return null;
  const last = clocks.sort().at(-1)!;
  const who = (j.adjuster.name || j.adjuster.email).split(/\s+/)[0] || "the adjuster";
  const since = p.adjusterTouchAt === last && p.adjusterTouch ? `last: ${p.adjusterTouch}` : sentToAdjuster === last ? "estimate sent, no word since" : `in ${j.stage} since ${j.stageSince}`;
  return { who: who.includes("@") ? "the adjuster" : who, days: days(last), since };
}

/**
 * Waiting on insurance: every claim job whose estimate is with the adjuster (or carrier), quietest first, so Hunter can
 * see who to nudge without Keystone drafting anything. Out-of-pocket jobs and jobs past the insurance stages aren't in it.
 */
export interface InsuranceWait {
  jobNumber: number;
  name: string;
  stage: string;
  carrier: string;
  claimNumber: string;
  adjuster: { name: string; email: string; phone: string };
  days: number;
  since: string;
  amount: number | null;
}
export function waitingOnInsurance(hub: Hub): InsuranceWait[] {
  const out: InsuranceWait[] = [];
  for (const j of hub.jobs.active()) {
    const r = adjusterReview(j);
    if (!r) continue;
    out.push({
      jobNumber: j.jobNumber,
      name: j.name,
      stage: j.stage,
      carrier: j.carrier,
      claimNumber: j.claimNumber,
      adjuster: { name: j.adjuster.name, email: j.adjuster.email, phone: j.adjuster.phone },
      days: r.days,
      since: r.since,
      amount: j.money?.proposal ?? j.pulse.proposalAmount ?? null,
    });
  }
  return out.sort((a, b) => b.days - a.days);
}

const fileName = (f: string) => path.basename(f);
/** The finished estimates in a job's estimate folder (not the agreement or a photo report on its own), newest first. */
function estimateFiles(jobs: JobStore, j: Job): string[] {
  return jobs.files(j.jobNumber, "estimate", /\.pdf$/i).filter((f) => STANDARD_FILES.some((s) => s.kind === "estimate" && fileName(f).endsWith(s.suffix)));
}

/**
 * Finished estimates that never went out: open jobs with a customer estimate in the estimate folder and no sign it was
 * sent (a send-off, a copy in estimate/sent, a proposal amount, or a stage past the proposal). Longest waiting first.
 */
export function finishedNotSent(jobs: JobStore): { jobNumber: number; name: string; files: string[]; finishedAt: string }[] {
  const out: { jobNumber: number; name: string; files: string[]; finishedAt: string }[] = [];
  for (const j of jobs.active()) {
    if (j.closedSince || AT_OR_PAST_PROPOSAL.has(j.stage)) continue;
    if (j.sendoff.sentAt || j.sendoff.homebaseLoggedAt || j.sendoff.drafts.some((d) => d.sentAt) || j.estimate.status === "sent") continue;
    if (j.pulse.proposalAmount || j.money.proposal || j.money.proposalAt) continue;
    try {
      const files = estimateFiles(jobs, j);
      if (!files.length || sentCopies(jobs, j)) continue;
      out.push({ jobNumber: j.jobNumber, name: j.name, files: files.map(fileName), finishedAt: statSync(files[0]).mtime.toISOString() });
    } catch { /* a file being replaced or synced right now: there again next time */ }
  }
  return out.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
}
/** Whether a PDF that went out is on file in estimate/sent. */
function sentCopies(jobs: JobStore, j: Job): boolean {
  try { return readdirSync(jobs.path(j.jobNumber, "estimate", "sent")).some((f) => /\.pdf$/i.test(f)); } catch { return false; }
}

/** Keystone's own summary of a day's texts, posted as a note under Hunter's name: not him answering anyone. */
const TEXT_SUMMARY = /^Texts with .+ \(.*\), \w{3}, \w{3} \d+: /;

/**
 * Works out a job's pulse: when it was last touched (Homebase notes, Activity, filed emails, Gmail) and whether the
 * newest email from someone else is still waiting on an answer from Hunter.
 */
export async function pulse(hub: Hub, j: Job): Promise<Job["pulse"]> {
  const me = hub.cfg.gmail.address.toLowerCase();
  // `mine`: Hunter's own call, note or email. `to`: who a coworker's email went to (it answers only them).
  const touches: { at: string; what: string; mine?: boolean; to?: string[] }[] = [];
  const myName = hub.cfg.homebase.me;
  const isMe = (by: string) => { const who = noteAuthor(by).person; return sameName(who, myName) || sameName(who, myName.split(/\s+/)[0]) || (!!me && who.toLowerCase().includes(me)); };
  const [detail, activity, emails] = await Promise.all([
    hub.homebase.getJob(j.jobNumber).catch(() => null),
    hub.homebase.activity?.(j.jobNumber).catch(() => []) ?? Promise.resolve([]),
    hub.homebase.emails?.(j.jobNumber).catch(() => []) ?? Promise.resolve([]),
  ]);
  // Who wrote each note comes from the Notes tab; without it, from the "Name: ..." the note starts with.
  if (detail?.noteFeed) for (const n of detail.noteFeed) touches.push({ at: n.postedAt, what: "note", mine: isMe(n.author) && !TEXT_SUMMARY.test(n.body) });
  for (const n of detail?.notes ?? []) {
    if (detail?.noteFeed?.some((x) => x.postedAt === n.at)) continue;
    const [, by = "", body = ""] = n.body.match(/^([^:]{3,80}): ([\s\S]*)$/) ?? [];
    touches.push({ at: n.at, what: "note", mine: isMe(by) && !TEXT_SUMMARY.test(body) });
  }
  // An email in the Activity log could be either way; the filed emails below say which.
  for (const a of activity) touches.push({ at: a.on, what: `${a.type.toLowerCase()}: ${a.subject}`, mine: !/^email$/i.test(a.type) && (!a.owner || isMe(a.owner)) });
  // Contact with the adjuster: an email to or from them (filed in Homebase or in Gmail), or a call logged with them.
  const adjEmail = j.adjuster.email.toLowerCase();
  const adjLast = (j.adjuster.name.split(/\s+/).at(-1) ?? "").toLowerCase();
  const adjTouches: { at: string; what: string }[] = [];
  for (const e of emails) {
    const people = [e.from, ...e.to].map((x) => x.toLowerCase());
    if (adjEmail && people.some((x) => x.includes(adjEmail))) adjTouches.push({ at: e.sentAt, what: `${e.direction === "out" ? "you emailed" : "they emailed"}: ${e.subject}` });
  }
  for (const a of activity) {
    const who = `${a.who ?? ""} ${a.subject ?? ""}`.toLowerCase();
    if ((adjLast.length >= 3 && who.includes(adjLast)) || (adjEmail && who.includes(adjEmail))) adjTouches.push({ at: a.on, what: `${a.type.toLowerCase()}: ${a.subject}` });
  }
  for (const e of emails) {
    if (e.direction === "in" && isAutomated(e.from, e.fromName ?? "", e.subject)) continue; // a receipt isn't a touch
    touches.push({ at: e.sentAt, what: `${e.direction === "out" ? "emailed" : "email from"} ${e.direction === "out" ? e.to[0] ?? "" : e.fromName || e.from}`, ...(e.direction === "out" ? { mine: !!me && e.from.toLowerCase().includes(me), to: [...e.to, ...(e.cc ?? [])].map((x) => x.toLowerCase()) } : {}) });
  }

  let waiting: Job["pulse"]["waiting"] = null;
  // Gmail is asked about each job at most once an hour (Google limits requests per minute); in between, the last
  // answer stands.
  const gmailFresh = j.pulse.gmailCheckedAt && Date.now() - Date.parse(j.pulse.gmailCheckedAt) < 60 * 60_000;
  if (hub.gmail.kind === "google" && gmailFresh) {
    waiting = j.pulse.waiting;
  } else if (hub.gmail.kind === "google") {
    const people = [j.customer.email, j.adjuster.email].filter(Boolean);
    // Which mail is this job's: jobMail.ts decides. An adjuster or company address that's on several jobs isn't
    // enough on its own; the email has to say which job (street, claim, job number, the customer's name).
    const all = allSigns(hub);
    const mine = <T extends { subject: string; snippet?: string; from: string; to?: string; cc?: string }>(list: T[]) => list.filter((t) => summaryBelongs(all, j.jobNumber, t));
    const q = jobMailQuery(all, j.jobNumber);
    const threads = q ? mine(await hub.gmail.search(`(${q}) newer_than:60d -from:me`, 8).catch(() => [])).slice(0, 5) : [];
    if (adjEmail) {
      const [last] = mine(await hub.gmail.search(`(from:${adjEmail} OR to:${adjEmail} OR cc:${adjEmail}) newer_than:180d`, all.shared.has(adjEmail) ? 8 : 1).catch(() => []));
      if (last) adjTouches.push({ at: new Date(last.date).toISOString(), what: `${last.from.toLowerCase().includes(me) ? "you emailed" : "they emailed"}: ${last.subject}` });
    }
    // Emails you sent yourself (a new email, not a reply) count as contact too: the search above skips them.
    if (people.length) {
      const sent = mine(await hub.gmail.search(`from:me (${people.map((p) => `to:${p} OR cc:${p}`).join(" OR ")}) newer_than:60d`, 8).catch(() => [])).slice(0, 3);
      for (const t of sent) touches.push({ at: new Date(t.date).toISOString(), what: `you emailed: ${t.subject}`, mine: true });
    }
    for (const t of threads) {
      // search() summarises each thread by its newest message: if that one isn't from Hunter, it's waiting on him.
      const at = new Date(t.date).toISOString();
      touches.push({ at, what: `email: ${t.subject}`, mine: t.from.toLowerCase().includes(me) });
      if (!t.from.toLowerCase().includes(me) && !isAutomated(t.from, "", t.subject) && addressedToMe(t, me) && days(at) <= REPLY_DAYS && (!waiting || at > waiting.at)) {
        waiting = { from: t.from.replace(/<.*>/, "").trim() || t.from, subject: t.subject, at, threadId: t.id, snippet: (t.snippet || "").replace(/\s+/g, " ").trim().slice(0, 240), email: address(t.from) };
      }
    }
  } else {
    // Without Gmail: the newest filed email from a person (not a system notice).
    const [last] = emails.filter((e) => e.direction === "in" && days(e.sentAt) <= REPLY_DAYS && !isAutomated(e.from, e.fromName ?? "", e.subject)).sort((a, b) => b.sentAt.localeCompare(a.sentAt));
    if (last) waiting = { from: last.fromName || last.from, subject: last.subject, at: last.sentAt, threadId: "", snippet: "", email: address(last.from) };
  }
  // A note, call or email from Hunter after it answers it, and so does a coworker's email to that same person. A
  // coworker's note, or their email to someone else, doesn't.
  if (waiting) {
    const w = waiting;
    if (touches.some((t) => later(t.at, w.at) && (t.mine || (!!w.email && !!t.to?.some((x) => x.includes(w.email!)))))) waiting = null;
  }
  touches.sort((a, b) => b.at.localeCompare(a.at));
  const gmailCheckedAt = hub.gmail.kind === "google" && !gmailFresh ? new Date().toISOString() : j.pulse.gmailCheckedAt ?? "";
  if (gmailFresh && j.pulse.lastTouchAt && (!touches[0] || j.pulse.lastTouchAt > touches[0].at)) touches.unshift({ at: j.pulse.lastTouchAt, what: j.pulse.lastTouch });
  const lastMineAt = touches.filter((t) => t.mine).map((t) => t.at).concat(gmailFresh ? j.pulse.lastMineAt : "").filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? "";
  // Homebase rarely names the adjuster: work it out from who writes about the claim.
  // (Once Homebase has the adjuster, the guess from the emails is done with.)
  let adjusterGuess: Job["pulse"]["adjusterGuess"] = j.homebaseAdjuster ? null : j.pulse.adjusterGuess ?? null;
  if (!adjEmail && j.insurance !== "oop" && (j.claimNumber || j.carrier || j.insurance === "claim")) {
    const people = emails.flatMap((e) => (e.direction === "in" ? [{ addr: e.from, name: e.fromName ?? "", text: `${e.subject} ${e.preview ?? ""}`, at: e.sentAt }] : e.to.map((t) => ({ addr: t, name: "", text: `${e.subject} ${e.preview ?? ""}`, at: e.sentAt }))));
    if (hub.gmail.kind === "google" && j.claimNumber && !gmailFresh) {
      for (const t of await hub.gmail.search(`"${j.claimNumber}" newer_than:365d`, 10).catch(() => [])) people.push({ addr: t.from, name: "", text: `${t.subject} ${t.snippet}`, at: t.date });
    }
    adjusterGuess = guessAdjuster(j, people, me) ?? adjusterGuess;
  }
  adjTouches.sort((a, b) => b.at.localeCompare(a.at));
  // Between hourly Gmail checks, keep the newer of what Homebase shows now and what Gmail showed last time.
  const adjNow = adjTouches[0] && (!j.pulse.adjusterTouchAt || adjTouches[0].at > j.pulse.adjusterTouchAt) ? adjTouches[0] : { at: j.pulse.adjusterTouchAt, what: j.pulse.adjusterTouch };
  return { lastTouchAt: touches[0]?.at ?? "", lastTouch: touches[0]?.what ?? "", lastMineAt, waiting, proposalAmount: detail?.proposalAmount ?? null, checkedAt: new Date().toISOString(), gmailCheckedAt, adjusterTouchAt: adjNow.at ?? "", adjusterTouch: adjNow.what ?? "", adjusterGuess };
}

const address = (from: string) => from.match(/[\w.+-]+@[\w.-]+/)?.[0]?.toLowerCase() ?? "";

/** Insurers' and independent adjusting firms' mail domains (an adjuster writing from one of these is evidence enough). */
const INSURER = /(statefarm|allstate|usaa|farmers|libertymutual|safeco|travelers|amfam|americanfamily|nationwide|progressive|chubb|thehartford|hartford|cinfin|auto-owners|autoowners|erie|homesite|assurant|metlife|kemper|mercury|amica|countryfinancial|shelter|westfield|acuity|grange|pemco|encompass|plymouthrock|hanover|selective|qbe|aig|zurich|crawco|crawford|sedgwick|seibels|eberl|pilotcat|alacrity|cunningham|lindsey|ncaclaims|claimsolutions|claims|adjust|insurance|ins\.)/i;
const PERSONAL = /@(gmail|yahoo|hotmail|outlook|icloud|me|aol|comcast|msn|live|att|protonmail|mac)\./i;
/**
 * The job's adjuster, worked out from the people on its emails: someone outside Forefront who isn't the customer,
 * writing from a company address, best of all about this claim number or from the carrier's own domain.
 */
export function guessAdjuster(j: Job, people: { addr: string; name: string; text: string; at: string }[], me: string): { name: string; email: string; why: string } | null {
  const norm = (s: string) => s.replace(/[\s-]/g, "").toLowerCase();
  const claim = j.claimNumber && norm(j.claimNumber).length >= 5 ? norm(j.claimNumber) : "";
  const carrier = j.carrier.toLowerCase().replace(/insurance|ins\.?|company|co\.?|group|mutual|\W/g, "");
  const customer = j.customer.email.toLowerCase();
  const score = new Map<string, { name: string; email: string; s: number; why: Set<string> }>();
  for (const p of people) {
    const email = p.addr.match(/[\w.+-]+@[\w.-]+\.\w+/)?.[0]?.toLowerCase() ?? "";
    if (!email || email === me || email === customer || email.endsWith("@forefrontteam.com") || isAutomated(p.addr, p.name, p.text)) continue;
    const name = p.name || p.addr.replace(/<.*>/, "").replace(/"/g, "").trim();
    const x = score.get(email) ?? { name: name.includes("@") ? "" : name, email, s: 0, why: new Set<string>() };
    if (!x.name && name && !name.includes("@")) x.name = name;
    x.s += 1;
    if (claim && norm(p.text).includes(claim)) { x.s += 3; x.why.add("writes about the claim number"); }
    if (carrier.length >= 4 && email.split("@")[1].replace(/\W/g, "").includes(carrier.slice(0, 8))) { x.s += 3; x.why.add(`${j.carrier} address`); }
    else if (INSURER.test(email.split("@")[1])) { x.s += 3; x.why.add("an insurance or adjusting company's address"); }
    if (/\b(adjust|claim|estimate|supplement|xactimate|scope)/i.test(p.text)) x.s += 1;
    if (PERSONAL.test(email)) x.s -= 3; // homeowners and family write from personal addresses
    score.set(email, x);
  }
  const best = [...score.values()].sort((a, b) => b.s - a.s)[0];
  // Only with real evidence: they write about this claim number, or from the carrier's own domain. Lots of email
  // alone isn't enough (designers, contractors and family email a lot too).
  return best && best.why.size && best.s >= 4 ? { name: best.name || (j.carrier ? `${j.carrier} claims` : ""), email: best.email, why: [...best.why].join(", ") } : null;
}

/** System notices nobody answers: payment receipts, portals, no-reply senders. */
export function isAutomated(from: string, fromName: string, subject: string): boolean {
  return /no-?reply|do-?not-?reply|notifications?@|quickbooks|intuit|docusketch|companycam|mailer-daemon|postmaster/i.test(`${from} ${fromName}`) || /payment received|invoice #|receipt|delivery status notification|out of office|automatic reply/i.test(subject);
}
