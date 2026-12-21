import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STAGES, type Job } from "../core/job.js";
import type { Message, ThreadSummary } from "../connectors/gmail/types.js";
import type { Hub } from "../hub.js";
import { createGeneratedDraft, generatedDrafts } from "./generated.js";
import { allSigns, jobOfMail } from "./jobMail.js";

/**
 * The project hand-off: once a homeowner has SIGNED the agreement AND PAID the deposit, Hunter emails them that the
 * project manager (Shannon, or whoever Homebase names as PM) takes it from here, with the PM copied.
 *
 *  - Signed: Homebase's "Your signed ... agreement — <address>" confirmation from office@ (Hunter is copied), or a
 *    signed date in the Homebase job, or the job already at Job Prep or later.
 *  - Deposit paid: the deposit marked paid in the Homebase job (`job.contract`, read at each sync), or the job already
 *    at Job Prep or later (Homebase moves it there once both are done).
 *
 * Hand-offs are tracked by job: by the office+<job#> copy on the email, or Keystone's own record of the draft. One with
 * neither counts by the customer's address, but only when it can't be about another of their jobs. A customer with
 * several jobs gets one for each.
 *
 * When both are true and no hand-off has gone (or is drafted) for the job, Keystone drafts it, word for word
 * Hunter's own (`handoffBody`), and the brief reminds him until it's sent. It never sends. `handoffReview` is the
 * dashboard's list of every job from Proposal Submitted to Job Prep with where its hand-off stands.
 */
export const HANDOFF_SUBJECT = "Project Handoff";

/**
 * Hunter's own hand-off email, word for word (the ones he sent in September and November 2026), with the names
 * filled in. `pronoun` is used for a PM Hunter's own emails refer to that way (Shannon); anyone else is named.
 */
export function handoffBody(first: string, pm: string, pronoun: { she: string; her: string } | null = { she: "She", her: "her" }): string {
  return [
    `Hi ${first || "there"},`,
    `Your project is officially set up and ready to move into the next phase. From here, ${pm} will be your Project Manager and main point of contact.`,
    `${pm} will review your contract, get your materials ordered, and handle scheduling. ${pronoun ? pronoun.she : pm}'ll keep you updated on timing as things come together.`,
    `I've copied ${pronoun ? pronoun.her : pm} on this email. Feel free to reply directly to ${pronoun ? pronoun.her : pm} with any questions going forward.`,
    `Thanks again for trusting us with your project!`,
    `Thank you,`,
  ].join("\n\n");
}

export interface Signing { messageId: string; to: string; signedBy: string; property: string; document: string; at: string }

const addr = (s: string) => s.match(/[\w.+-]+@[\w.-]+/)?.[0]?.toLowerCase() ?? "";
// "Your signed clarry - reconstruction agreement — 2830 South Vine Street, Denver": the long dash comes before the address.
const SUBJECT = /^Your signed (.+?)\s+[—–]\s+(.+)$/i;

/** Reads a "Signed and on file" confirmation; null for anything else (and for a re-signed, updated agreement). */
export function parseSigning(m: Message): Signing | null {
  if (!/^office@/i.test(addr(m.from))) return null;
  const s = m.subject.match(SUBJECT);
  if (!s || !/agreement|contract|work authorization/i.test(s[1])) return null;
  // An updated agreement is a change on a job that was already handed off.
  if (/\bupdated\b|change order|supplement/i.test(s[1])) return null;
  const line = (k: string) => m.body.match(new RegExp(`\\*?${k}:\\*?\\s*(.+)`, "i"))?.[1]?.trim() ?? "";
  const to = m.to.map(addr).find((a) => a && !a.endsWith("@forefrontteam.com")) ?? "";
  if (!to) return null;
  return { messageId: m.id, to, signedBy: line("Signed by") || m.body.match(/Hello ([^,\n]+),/)?.[1]?.trim() || "", property: line("Property") || s[2].trim(), document: s[1].trim(), at: isNaN(Date.parse(m.date)) ? new Date().toISOString() : new Date(m.date).toISOString() };
}

interface State {
  /** Signed-agreement confirmations already read (message id -> the job and who signed). */
  handled: Record<string, { at: string; result: string; job?: number }>;
  /** Per job: when it was signed, by whom, at which address. */
  signed: Record<string, { at: string; to: string; name: string }>;
  /** The older record, by address only: read until the first check fills `found`. */
  handoffs: Record<string, { state: "sent" | "draft"; at: string; threadId: string }>;
  /** Hand-offs found in Gmail, with the jobs their office+<job#> copy names. Refreshed with each check Gmail answers. */
  found?: Found[];
  /** Jobs Keystone has drafted a hand-off for (never drafted twice on its own). */
  drafted: Record<string, string>;
  /** Jobs whose draft Hunter deleted: ready again, but only drafted when he presses the button. */
  discarded?: Record<string, string>;
  /** When the confirmations were last searched back a long way (the first run looks back a year). */
  backfilledAt: string;
  checkedAt: string;
}
/** One hand-off email. `v`: the thread as it was when read, so an unchanged one isn't fetched again. */
interface Found { state: "sent" | "draft"; at: string; threadId: string; to: string[]; jobs: number[]; v?: string }
const file = (hub: Hub) => path.join(hub.cfg.stateDir, "contract-signed.json");
function load(hub: Hub): State {
  const empty: State = { handled: {}, signed: {}, handoffs: {}, drafted: {}, backfilledAt: "", checkedAt: "" };
  try { if (existsSync(file(hub))) return { ...empty, ...JSON.parse(readFileSync(file(hub), "utf8")) }; } catch { /* start fresh */ }
  return empty;
}
function save(hub: Hub, s: State) {
  mkdirSync(hub.cfg.stateDir, { recursive: true });
  const cut = Date.now() - 400 * 86_400_000;
  for (const [k, v] of Object.entries(s.handled)) if (Date.parse(v.at) < cut) delete s.handled[k];
  writeFileSync(file(hub), JSON.stringify(s, null, 1));
}

const JOB_PREP = STAGES.indexOf("Job Prep");
/** At Job Prep or later (not lost): Homebase has it as signed and paid. */
const pastSigning = (stage: string) => STAGES.indexOf(stage as (typeof STAGES)[number]) >= JOB_PREP;
/** The stages the review covers: the proposal is out, up to Job Prep. */
export const REVIEW_STAGES = ["Proposal Submitted", "Job Won", "Waitlist", "WA/Contract Sent", "Job Prep"];

/** Who the project manager is for a job: Homebase's PM, else the usual one (HANDOFF_PM_NAME). */
export function pmFor(hub: Hub, j: Job): { name: string; first: string; email: string; usual: boolean } {
  const usualName = hub.cfg.handoff.pmName;
  const name = j.team?.projectManager?.trim() || usualName;
  const first = name.split(/\s+/)[0];
  const usual = first.toLowerCase() === usualName.split(/\s+/)[0].toLowerCase();
  return { name, first, usual, email: usual ? hub.cfg.handoff.pmEmail : `${first.toLowerCase()}@forefrontteam.com` };
}

export type HandoffStage = "sent" | "drafted" | "ready" | "waiting-deposit" | "waiting-signature";
export interface HandoffLine {
  jobNumber: number;
  name: string;
  stage: string;
  status: HandoffStage;
  /** How Keystone knows, in a few words: "signed Nov 30 (confirmation email) · deposit paid (Homebase)". */
  why: string;
  to: string;
  pm: string;
  threadId?: string;
  /** Not drafted by itself: there may be a hand-off already, or he threw the draft away. The button still drafts it. */
  onRequest?: boolean;
}

const foundIn = (s: State): Found[] => s.found ?? Object.entries(s.handoffs).map(([to, h]) => ({ ...h, to: [to], jobs: [] }));
/** The address a job's hand-off goes to. */
const handoffTo = (s: State, j: Job) => s.signed[String(j.jobNumber)]?.to || j.customer.email.toLowerCase();
const newestFirst = (a: Found, b: Found) => (a.state === b.state ? Date.parse(b.at) - Date.parse(a.at) || 0 : a.state === "sent" ? -1 : 1);

/** The hand-off for this job, and one to the same customer that names no job and may have been for another. */
function handoffFor(j: Job, s: State, jobs: Job[]): { mine?: Found; maybe?: Found } {
  const all = foundIn(s);
  const mine = all.filter((f) => f.jobs.includes(j.jobNumber)).sort(newestFirst)[0];
  if (mine) return { mine };
  const to = handoffTo(s, j);
  if (!to) return {};
  // Sent before this job was signed: that was an earlier job of theirs.
  const signedAt = s.signed[String(j.jobNumber)]?.at || j.contract.signedAt;
  const day = Date.parse(signedAt) ? new Date(signedAt).toISOString().slice(0, 10) : "";
  const unnamed = all.filter((f) => !f.jobs.length && f.to.includes(to)).filter((f) => !day || !Date.parse(f.at) || new Date(f.at).toISOString().slice(0, 10) >= day).sort(newestFirst)[0];
  if (!unnamed) return {};
  // Another job of theirs it could be about: once a signing date tells them apart, one that was signed by then, is at
  // the hand-off point and has no hand-off of its own.
  const sentOn = Date.parse(unnamed.at) ? new Date(unnamed.at).toISOString().slice(0, 10) : "";
  const other = jobs.some((x) => {
    if (x.jobNumber === j.jobNumber || (handoffTo(s, x) !== to && x.customer.email.toLowerCase() !== to)) return false;
    if (!day) return true;
    if (!REVIEW_STAGES.includes(x.stage) || all.some((f) => f.jobs.includes(x.jobNumber))) return false;
    const signed = s.signed[String(x.jobNumber)]?.at || x.contract.signedAt;
    return Date.parse(signed) ? !sentOn || new Date(signed).toISOString().slice(0, 10) <= sentOn : pastSigning(x.stage);
  });
  return other ? { maybe: unnamed } : { mine: unnamed };
}

/** Where one job's hand-off stands, from what Keystone already knows (no Gmail or Homebase calls). */
export function handoffLine(hub: Hub, j: Job, s: State = load(hub), jobs: Job[] = hub.jobs.list()): HandoffLine {
  const sig = s.signed[String(j.jobNumber)];
  const to = sig?.to || j.customer.email.toLowerCase();
  const pm = pmFor(hub, j);
  const day = (iso: string) => (Date.parse(iso) ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" }) : "");
  const signedHow = sig ? `signed ${day(sig.at)} (confirmation email)` : j.contract.signedAt ? `signed${day(j.contract.signedAt) ? ` ${day(j.contract.signedAt)}` : ""} (Homebase)` : pastSigning(j.stage) ? `signed (Homebase has it at ${j.stage})` : "";
  const paidHow = j.contract.depositPaid ? `deposit paid${day(j.contract.depositPaidAt) ? ` ${day(j.contract.depositPaidAt)}` : ""} (Homebase)` : pastSigning(j.stage) ? `deposit paid (Homebase has it at ${j.stage})` : "";
  const { mine: found, maybe } = handoffFor(j, s, jobs);
  const base = { jobNumber: j.jobNumber, name: j.name, stage: j.stage, to, pm: pm.first };
  if (found?.state === "sent") return { ...base, status: "sent", why: `hand-off sent ${day(found.at)}`, threadId: found.threadId };
  if (found?.state === "draft" || s.drafted[String(j.jobNumber)]) return { ...base, status: "drafted", why: [signedHow, paidHow].filter(Boolean).join(" · ") || "drafted earlier", threadId: found?.threadId };
  if (signedHow && paidHow) {
    const other = maybe ? `a hand-off ${maybe.state === "sent" ? `went to this customer ${day(maybe.at)}` : "to this customer is in your drafts"}, maybe for another job` : "";
    const thrown = s.discarded?.[String(j.jobNumber)] ? "you deleted the draft" : "";
    return { ...base, status: "ready", why: [signedHow, paidHow, other, thrown].filter(Boolean).join(" · "), ...(other || thrown ? { onRequest: true } : {}) };
  }
  if (signedHow) return { ...base, status: "waiting-deposit", why: `${signedHow} · deposit not paid yet` };
  return { ...base, status: "waiting-signature", why: j.stage === "Proposal Submitted" ? "proposal out, not signed yet" : "agreement not signed yet" };
}

/** Every job from Proposal Submitted to Job Prep, the ones needing Hunter first. */
export function handoffReview(hub: Hub): HandoffLine[] {
  const s = load(hub), jobs = hub.jobs.list();
  const order: Record<HandoffStage, number> = { ready: 0, drafted: 1, "waiting-deposit": 2, "waiting-signature": 3, sent: 4 };
  return hub.jobs
    .active()
    .filter((j) => REVIEW_STAGES.includes(j.stage) || (s.signed[String(j.jobNumber)] && !pastSigning(j.stage)))
    .map((j) => handoffLine(hub, j, s, jobs))
    .sort((a, b) => order[a.status] - order[b.status] || b.jobNumber - a.jobNumber);
}

const isHandoff = (m: Message, me: string) => addr(m.from) === me && (/project hand-?off/i.test(m.subject) || /will be your Project Manager/i.test(m.body));

/** The hand-offs already in Gmail (sent or drafted), with the jobs they're for. Throws when Gmail can't be searched. */
async function findHandoffs(hub: Hub, known: Found[]): Promise<Found[]> {
  const out: Found[] = [];
  const me = hub.cfg.gmail.address.toLowerCase();
  const q = `(subject:"Project Handoff" OR subject:"Project handoff" OR "will be your Project Manager") newer_than:400d`;
  let list: ThreadSummary[] = [];
  if (hub.gmail.kind === "google") list = await hub.gmail.search(`${q} (in:sent OR in:draft)`, 80);
  else list = (await hub.gmail.search(HANDOFF_SUBJECT, 80)).concat(((await hub.gmail.listThreads?.({ label: "DRAFT" }))?.threads ?? []).filter((t) => /project hand-?off/i.test(t.subject)));
  for (const t of list) {
    const v = `${t.messageCount}:${t.date}`;
    const same = known.filter((f) => f.threadId === t.id && f.v === v);
    // (A draft is read again: sending it can leave the thread looking the same.)
    if (same.length && same.every((f) => f.state === "sent")) { out.push(...same); continue; }
    const th = await hub.gmail.getThread(t.id).catch(() => null);
    // Can't be read just now: what was known about it stands.
    if (!th && known.some((f) => f.threadId === t.id)) { out.push(...known.filter((f) => f.threadId === t.id)); continue; }
    const mails = (th?.messages ?? []).filter((m) => isHandoff(m, me));
    // Hunter's later replies in the conversation are about the same job, and the hand-off is as old as its first email.
    const jobsOf = (m: Message) => [...`${m.to.join(" ")} ${m.cc.join(" ")} ${(m.bcc ?? []).join(" ")}`.matchAll(/office\+(\d{3,6})@/gi)].map((x) => Number(x[1]));
    const named = [...new Set(mails.flatMap(jobsOf))];
    let first = "";
    for (const m of mails) {
      const own = [...new Set(jobsOf(m))], draft = !!m.labelIds?.includes("DRAFT");
      const at = isNaN(Date.parse(m.date)) ? t.date : new Date(m.date).toISOString();
      if (!draft && !first) first = at;
      out.push({ state: draft ? "draft" : "sent", at: draft ? at : first, threadId: t.id, to: outside(m.to), jobs: own.length ? own : named, v });
    }
    // The email itself couldn't be read: go by what the list says.
    if (!th) out.push({ state: (t.labelIds ?? []).includes("DRAFT") && !(t.labelIds ?? []).includes("SENT") ? "draft" : "sent", at: t.date, threadId: t.id, to: outside((t.to ?? "").split(/[,;]/)), jobs: [] });
  }
  return out;
}
const outside = (list: string[]) => list.map(addr).filter((a) => a && !a.endsWith("@forefrontteam.com"));

/**
 * Jobs marked as drafted with no hand-off found in Gmail: what became of the draft Keystone made. Sent counts as sent;
 * deleted clears the mark, so the dashboard offers to draft it again instead of saying "Draft waiting" for good.
 */
async function checkDrafted(hub: Hub, s: State): Promise<void> {
  const made = generatedDrafts(hub);
  for (const [job, at] of Object.entries(s.drafted)) {
    if (foundIn(s).some((f) => f.jobs.includes(Number(job)))) continue;
    const g = made.filter((x) => String(x.jobNumber) === job && x.subject === HANDOFF_SUBJECT).at(-1);
    const st = g ? await hub.gmail.draftStatus({ id: g.draftId, messageId: g.messageId, threadId: g.threadId }).catch(() => null)
      // No record of the draft itself any more, and a day on Gmail has nothing for this job.
      : Date.now() - Date.parse(at) > 86_400_000 ? ({ state: "gone" } as const) : null;
    if (st?.state === "sent") s.found = [...foundIn(s), { state: "sent", at: st.sentAt ?? at, threadId: g?.threadId ?? "", to: g ? outside(g.to) : [], jobs: [Number(job)] }];
    else if (st?.state === "gone") { delete s.drafted[job]; s.discarded = { ...s.discarded, [job]: new Date().toISOString() }; }
  }
}

export interface HandoffResult { jobNumber: number; result: "drafted"; to: string; name: string }

let running = false;
/**
 * Reads new signed-agreement confirmations, refreshes which hand-offs are in Gmail, and drafts the hand-off for every
 * job that's signed and paid and has none. Safe to call often (with each inbox check and after each sync).
 * `draftFor`: the job whose "Draft it now" Hunter pressed; that one is drafted even when an earlier hand-off may exist.
 */
export async function checkContractsSigned(hub: Hub, o: { draftFor?: number } = {}): Promise<HandoffResult[]> {
  // "Draft it now" pressed during a background check: his turn comes when that one is done.
  for (let i = 0; o.draftFor && running && i < 120; i++) await new Promise((r) => setTimeout(r, 500));
  if (running || !hub.cfg.handoff.on) return [];
  running = true;
  const out: HandoffResult[] = [];
  try {
    const state = load(hub);
    // 1. Signed-agreement confirmations: the first time back a year, then the last two weeks.
    const backfill = !state.backfilledAt;
    let list: ThreadSummary[], unread = false;
    if (hub.gmail.kind === "google") list = await hub.gmail.search(`from:office@forefrontteam.com subject:"Your signed" newer_than:${backfill ? "365d" : "14d"}`, backfill ? 100 : 30).catch(() => { unread = true; return []; });
    else list = ((await hub.gmail.listThreads?.({ q: "signed" }).catch(() => ({ threads: [] })))?.threads ?? []);
    const all = allSigns(hub);
    for (const t of list) {
      if (!/^Your signed /i.test(t.subject)) continue;
      const th = await hub.gmail.getThread(t.id, t.historyId).catch(() => null);
      for (const m of th?.messages ?? []) {
        if (state.handled[m.id]) continue;
        const s = parseSigning(m);
        if (!s) { state.handled[m.id] = { at: new Date().toISOString(), result: "not-a-signing" }; continue; }
        const n = jobOfMail(all, `${m.subject}\n${m.body}`, [...m.to, ...m.cc]) ?? undefined;
        state.handled[m.id] = { at: new Date().toISOString(), result: n ? "signed" : "no-job", job: n };
        if (n && (!state.signed[String(n)] || state.signed[String(n)].at < s.at)) {
          state.signed[String(n)] = { at: s.at, to: s.to, name: s.signedBy };
          if (hub.jobs.exists(n)) hub.jobs.log(n, `Agreement signed by ${s.signedBy || s.to} (${s.at.slice(0, 10)})`);
        }
      }
    }
    if (backfill && !unread) state.backfilledAt = new Date().toISOString();

    // 2. Which hand-offs are already in Gmail. When Gmail can't say, what was known stays and nothing is drafted.
    try {
      state.found = await findHandoffs(hub, state.found ?? []);
      await checkDrafted(hub, state);
    } catch (e) {
      save(hub, state);
      if (o.draftFor) hub.say(`Gmail couldn't be checked for hand-offs just now (${(e as Error).message}), so nothing was drafted. Try again in a minute.`);
      return out;
    }

    // 3. Signed and paid, nothing sent or drafted: draft it.
    // Only the stages Hunter reviews: jobs further along were handed off long ago, however that was done.
    const jobs = hub.jobs.list();
    for (const j of hub.jobs.active().filter((x) => REVIEW_STAGES.includes(x.stage))) {
      const line = handoffLine(hub, j, state, jobs);
      if (line.status !== "ready" || !line.to || (line.onRequest && o.draftFor !== j.jobNumber)) continue;
      if (!/[^\s<@]+@[^\s>@]+\.\w+/.test(line.to)) { hub.say(`#${j.jobNumber}: the homeowner's email in Homebase ("${line.to}") isn't a real address, so the hand-off wasn't drafted. Fix it in Homebase and press Draft it now again.`); continue; }
      const pm = pmFor(hub, j);
      const sig = state.signed[String(j.jobNumber)];
      const name = sig?.name || j.customer.attention || j.customer.name || "";
      const first = name.trim().split(/\s+/)[0] ?? "";
      const ref = await createGeneratedDraft(hub, {
        to: [name ? `${name} <${line.to}>` : line.to],
        cc: [`${pm.name} <${pm.email}>`],
        bcc: [`office+${j.jobNumber}@forefrontteam.com`],
        subject: HANDOFF_SUBJECT,
        body: handoffBody(first, pm.first, pm.usual ? { she: "She", her: "her" } : null),
        attachments: [],
      }, { jobNumber: j.jobNumber, source: "Signed and deposit paid" });
      state.drafted[String(j.jobNumber)] = new Date().toISOString();
      delete state.discarded?.[String(j.jobNumber)];
      state.found = [...foundIn(state), { state: "draft", at: new Date().toISOString(), threadId: ref.threadId ?? "", to: [line.to], jobs: [j.jobNumber] }];
      save(hub, state); // each as it's made, so a problem with the next one never drafts this one twice
      hub.jobs.log(j.jobNumber, `Draft (handoff) "${HANDOFF_SUBJECT}" to ${line.to}: ${line.why}`);
      out.push({ jobNumber: j.jobNumber, result: "drafted", to: line.to, name });
    }
    state.checkedAt = new Date().toISOString();
    save(hub, state);
  } finally {
    running = false;
  }
  return out;
}
