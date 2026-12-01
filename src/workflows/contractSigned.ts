import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STAGES, type Job } from "../core/job.js";
import type { Message, ThreadSummary } from "../connectors/gmail/types.js";
import type { Hub } from "../hub.js";
import { createGeneratedDraft } from "./generated.js";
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
 * When both are true and no hand-off has gone to (or is drafted for) the homeowner, Keystone drafts it, word for word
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
  /** Hand-offs found in Gmail, by the homeowner's address: sent or still a draft. Refreshed with each check. */
  handoffs: Record<string, { state: "sent" | "draft"; at: string; threadId: string }>;
  /** Jobs Keystone has drafted a hand-off for (never drafted twice). */
  drafted: Record<string, string>;
  /** When the confirmations were last searched back a long way (the first run looks back a year). */
  backfilledAt: string;
  checkedAt: string;
}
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
}

/** Where one job's hand-off stands, from what Keystone already knows (no Gmail or Homebase calls). */
export function handoffLine(hub: Hub, j: Job, s: State = load(hub)): HandoffLine {
  const sig = s.signed[String(j.jobNumber)];
  const to = sig?.to || j.customer.email.toLowerCase();
  const pm = pmFor(hub, j);
  const day = (iso: string) => (Date.parse(iso) ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" }) : "");
  const signedHow = sig ? `signed ${day(sig.at)} (confirmation email)` : j.contract.signedAt ? `signed${day(j.contract.signedAt) ? ` ${day(j.contract.signedAt)}` : ""} (Homebase)` : pastSigning(j.stage) ? `signed (Homebase has it at ${j.stage})` : "";
  const paidHow = j.contract.depositPaid ? `deposit paid${day(j.contract.depositPaidAt) ? ` ${day(j.contract.depositPaidAt)}` : ""} (Homebase)` : pastSigning(j.stage) ? `deposit paid (Homebase has it at ${j.stage})` : "";
  const found = to ? s.handoffs[to] : undefined;
  const base = { jobNumber: j.jobNumber, name: j.name, stage: j.stage, to, pm: pm.first };
  if (found?.state === "sent") return { ...base, status: "sent", why: `hand-off sent ${day(found.at)}`, threadId: found.threadId };
  if (found?.state === "draft" || s.drafted[String(j.jobNumber)]) return { ...base, status: "drafted", why: [signedHow, paidHow].filter(Boolean).join(" · ") || "drafted earlier", threadId: found?.threadId };
  if (signedHow && paidHow) return { ...base, status: "ready", why: `${signedHow} · ${paidHow}` };
  if (signedHow) return { ...base, status: "waiting-deposit", why: `${signedHow} · deposit not paid yet` };
  return { ...base, status: "waiting-signature", why: j.stage === "Proposal Submitted" ? "proposal out, not signed yet" : "agreement not signed yet" };
}

/** Every job from Proposal Submitted to Job Prep, the ones needing Hunter first. */
export function handoffReview(hub: Hub): HandoffLine[] {
  const s = load(hub);
  const order: Record<HandoffStage, number> = { ready: 0, drafted: 1, "waiting-deposit": 2, "waiting-signature": 3, sent: 4 };
  return hub.jobs
    .active()
    .filter((j) => REVIEW_STAGES.includes(j.stage) || (s.signed[String(j.jobNumber)] && !pastSigning(j.stage)))
    .map((j) => handoffLine(hub, j, s))
    .sort((a, b) => order[a.status] - order[b.status] || b.jobNumber - a.jobNumber);
}

/** The hand-offs already in Gmail (sent or drafted), by the homeowner's address. */
async function findHandoffs(hub: Hub): Promise<State["handoffs"]> {
  const out: State["handoffs"] = {};
  const q = `(subject:"Project Handoff" OR subject:"Project handoff" OR "will be your Project Manager") newer_than:400d`;
  let list: ThreadSummary[] = [];
  if (hub.gmail.kind === "google") list = await hub.gmail.search(`${q} (in:sent OR in:draft)`, 80).catch(() => []);
  else list = (await hub.gmail.search(HANDOFF_SUBJECT, 80).catch((): ThreadSummary[] => [])).concat(((await hub.gmail.listThreads?.({ label: "DRAFT" }).catch(() => ({ threads: [] })))?.threads ?? []).filter((t) => /project hand-?off/i.test(t.subject)));
  for (const t of list) {
    const draft = (t.labelIds ?? []).includes("DRAFT") && !(t.labelIds ?? []).includes("SENT");
    for (const a of (t.to ?? "").split(/[,;]/).map(addr).filter((x) => x && !x.endsWith("@forefrontteam.com"))) {
      const had = out[a];
      if (!had || (had.state === "draft" && !draft)) out[a] = { state: draft ? "draft" : "sent", at: t.date, threadId: t.id };
    }
  }
  // Keystone's own unsent drafts count too (the mock mailbox and a draft Gmail hasn't indexed yet).
  for (const d of (hub.gmail as any).drafts?.() ?? []) {
    if (d.input?.subject !== HANDOFF_SUBJECT || d.sentAt) continue;
    for (const a of (d.input.to ?? []).map(addr).filter(Boolean)) if (!out[a]) out[a] = { state: "draft", at: d.createdAt ?? new Date().toISOString(), threadId: d.ref?.threadId ?? "" };
  }
  return out;
}

export interface HandoffResult { jobNumber: number; result: "drafted"; to: string; name: string }

let running = false;
/**
 * Reads new signed-agreement confirmations, refreshes which hand-offs are in Gmail, and drafts the hand-off for every
 * job that's signed and paid and has none. Safe to call often (with each inbox check and after each sync).
 */
export async function checkContractsSigned(hub: Hub): Promise<HandoffResult[]> {
  if (running || !hub.cfg.handoff.on) return [];
  running = true;
  const out: HandoffResult[] = [];
  try {
    const state = load(hub);
    // 1. Signed-agreement confirmations: the first time back a year, then the last two weeks.
    const backfill = !state.backfilledAt;
    let list: ThreadSummary[];
    if (hub.gmail.kind === "google") list = await hub.gmail.search(`from:office@forefrontteam.com subject:"Your signed" newer_than:${backfill ? "365d" : "14d"}`, backfill ? 100 : 30).catch(() => []);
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
    if (backfill) state.backfilledAt = new Date().toISOString();

    // 2. Which hand-offs are already in Gmail.
    state.handoffs = await findHandoffs(hub);

    // 3. Signed and paid, nothing sent or drafted: draft it.
    // Only the stages Hunter reviews: jobs further along were handed off long ago, however that was done.
    for (const j of hub.jobs.active().filter((x) => REVIEW_STAGES.includes(x.stage))) {
      const line = handoffLine(hub, j, state);
      if (line.status !== "ready" || !line.to) continue;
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
      state.handoffs[line.to] = { state: "draft", at: new Date().toISOString(), threadId: ref.threadId ?? "" };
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
