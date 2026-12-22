import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readJson, writeJson } from "../core/jsonFile.js";
import path from "node:path";
import type { Message, ThreadSummary } from "../connectors/gmail/types.js";
import { confirmOrReply } from "../core/approval.js";
import { AT_OR_PAST_PROPOSAL } from "../core/job.js";
import { HUB_ROOT } from "../core/config.js";
import { isCustomerDoc, isForInsurance, isProductionHandoff, isSupplementRequest } from "../core/estimateNames.js";
import { EstimateWrong } from "../connectors/skill/index.js";
import type { Hub } from "../hub.js";
import { runPython } from "../agent/geminiEstimator.js";
import { allSigns, jobOfMail } from "./jobMail.js";
import { estimateFiles } from "./sendoff.js";
import { sync, toLocalDate } from "./sync.js";

/**
 * "I sent the estimate, so the job is at Proposal Submitted." However the email went out (Keystone's compose box, an
 * AI draft Hunter sent, Gmail itself, his phone), Keystone finds it in Sent mail: an email from him, to anyone but
 * the office logging copy (the customer, the adjuster, or a coworker for their customer), on a job, with an estimate
 * / proposal / agreement PDF attached (or an email about one, with a PDF). It then asks once, on a card,
 * and on Yes writes the proposal amount and date to Homebase (always together) and moves the job to Proposal
 * Submitted if it's earlier in the pipeline. A job already at Proposal Submitted only gets its amount brought up to
 * date (a revised estimate); a job past it is left alone.
 */
const PROPOSAL_SUBMITTED = "Proposal Submitted";
/** Never the proposal, whatever else the name says: a supplement asks the carrier for more, the entry sheet and the hand-off are Forefront's own. */
const notProposal = (name: string) => /supplement|entry sheet/i.test(name) || isProductionHandoff(name);
/** PDFs that are the proposal itself (a photo report, a work order or a supplement alone isn't one). */
export const isProposalFile = (name: string) => /\.pdf$/i.test(name) && /(estimate|proposal|agreement|xactimate|\bbid\b|quote)/i.test(name) && !/(photo report|work order|invoice)/i.test(name) && !notProposal(name);
/** PDFs in an email about an estimate that may be it under any name (Xactimate exports: "NAME-CITY-RC.pdf"). */
export const maybeProposalFile = (name: string) => isProposalFile(name) || (/\.pdf$/i.test(name) && !/photo|itel|invoice|work order|report/i.test(name) && !notProposal(name));

interface State {
  /** Sent emails already dealt with (asked about, or nothing to do), by Gmail message id. */
  handled: Record<string, { job: number; at: string; result: string; /** When the email went out: an older one for the job is out of date. */ sentAt?: string }>;
  /** Send-offs Hunter said No to logging (job -> the drafts that had gone out), so they aren't asked about again. */
  sendoffNo?: Record<string, string>;
  /** Threads looked through, with the version looked at, so an unchanged thread isn't fetched again. */
  threads: Record<string, string>;
}
const file = (hub: Hub) => path.join(hub.cfg.stateDir, "proposals-sent.json");
function load(hub: Hub): State {
  return { handled: {}, threads: {}, ...readJson(file(hub), {}) };
}
function save(hub: Hub, s: State) {
  // Sent mail is only searched two weeks back, so older entries can go.
  const cut = Date.now() - 60 * 86_400_000;
  for (const [k, v] of Object.entries(s.handled)) if (Date.parse(v.at) < cut) delete s.handled[k];
  if (Object.keys(s.threads).length > 600) s.threads = Object.fromEntries(Object.entries(s.threads).slice(-300));
  writeJson(file(hub), s, 1);
}
/** Changes the state as it is on disk now: other cards may have been answered since this run read it. */
function change(hub: Hub, fn: (s: State) => void) { const s = load(hub); fn(s); save(hub, s); }
export const sendoffDeclined = (hub: Hub, n: number, drafts: string): boolean => load(hub).sendoffNo?.[n] === drafts;
export const declineSendoff = (hub: Hub, n: number, drafts: string) => change(hub, (s) => { s.sendoffNo = { ...s.sendoffNo, [n]: drafts }; });

export interface SentProposal { jobNumber: number; messageId: string; header?: string; sentAt: string; to: string[]; subject: string; files: string[]; /** Earlier estimate emails on the same job this one replaces. */ older: { id: string; sentAt: string }[] }
export interface ProposalResult { jobNumber: number; messageId: string; result: "updated" | "already" | "skipped" | "past" | "no-amount" | "waiting" | "error"; amount?: number; note?: string }

const addr = (s: string) => s.match(/[\w.+-]+@[\w.-]+/)?.[0]?.toLowerCase() ?? "";
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const FIGURE = String.raw`(\$\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?![\d.,]*\d)\s*(k\b)?`;
const LEAD_IN = String.raw`(?:yes|yep|yeah|ok|okay|actually|it|the|total|amount|price|proposal|is|was|it'?s|that'?s|should|be|to|make|use|put|change|set|for|just|only|sent|correct|right|number|estimate)`;
/**
 * The amount typed on a card: "$7,188.14", "7188.14", "yes, 12.5k", "it was $950", or a sentence with exactly one
 * dollar figure in it. Anything else ("no, hold off until Friday the 19th", "option 2 only") is not an amount.
 */
export function typedAmount(reply: string | undefined): number | undefined {
  // "No, it's $8,100" is an amount; what follows the "no" is held to the strict form.
  const text = String(reply ?? "").replace(/’/g, "'").trim();
  const said = text.replace(/^(?:no|nope)\b[\s,.:;-]*/i, "");
  const value = (m: RegExpMatchArray) => { const n = Number(m[2].replace(/,/g, "")) * (m[3] ? 1000 : 1); return n > 0 ? Math.round(n * 100) / 100 : undefined; };
  const alone = said.match(new RegExp(`^(?:${LEAD_IN}\\b[\\s,:-]*)*${FIGURE}\\s*(?:dollars)?[\\s.!]*$`, "i"));
  if (alone) return value(alone);
  // "Hold off", or a change to the price rather than the price ("take $1,500 off", "$500 more than that").
  if (said !== text || /\b(?:not|don'?t|do not|hold|wait|skip|never|later|until|cancel|stop|leave|off|more|less|add|plus|minus|extra|deduct|subtract|discount|reduce|deposit|old|previous|earlier)\b/i.test(text)) return undefined;
  const money = [...text.matchAll(new RegExp(`(?<![\\d.,])${FIGURE}`, "gi"))].filter((m) => m[1] || (/\.\d{2}$/.test(m[2]) && Number(m[2].replace(/,/g, "")) >= 100));
  return money.length === 1 ? value(money[0]) : undefined;
}

/**
 * One card open per job at a time, whichever check raised it (the send-off, an estimate found in Sent mail, a newer
 * estimate in Homebase). The other jobs' cards aren't held up by it. claimCard returns null when the job has one open.
 */
const openCards = new WeakMap<object, Set<number>>();
export const cardOpen = (hub: Hub, n: number) => !!openCards.get(hub.jobs)?.has(n);
export function claimCard(hub: Hub, n: number): (() => void) | null {
  const set = openCards.get(hub.jobs) ?? new Set<number>();
  openCards.set(hub.jobs, set);
  if (set.has(n)) return null;
  set.add(n);
  return () => void set.delete(n);
}

/**
 * A card about a proposal amount, answered: yes (with the amount to write, his own if he typed one), no, or `waiting`
 * (nobody answered, or the answer wasn't clear), which must not be remembered as an answer.
 */
export async function askAmount(hub: Hub, action: string, details: string[], offered: number | undefined): Promise<{ answer: "yes" | "no" | "waiting"; amount?: number; typed?: boolean }> {
  let note = "";
  for (let tries = 0; tries < 3; tries++) {
    const ans = await confirmOrReply(hub.approver, action, note ? [note, ...details] : details);
    if (ans.expired) return { answer: "waiting" };
    if (!ans.reply) return ans.yes ? { answer: "yes", amount: offered } : { answer: "no" };
    if (/^(?:no|nope|no thanks?|don'?t|skip(?: it)?)[.!]?$/i.test(ans.reply.trim())) return { answer: "no" };
    if (/^(?:yes|yep|yeah|ok|okay|sure)[.!]?$/i.test(ans.reply.trim())) return { answer: "yes", amount: offered };
    const typed = typedAmount(ans.reply);
    if (typed === undefined) { note = `Keystone couldn't read "${ans.reply.slice(0, 80)}" as an amount, so nothing was changed. Press Yes or No, or type just the amount (for example 7188.14).`; continue; }
    // Far off the estimate (or tiny, with no estimate to go by), or the job's own number: most likely a typo or another number.
    if ((offered ? typed < offered * 0.2 || typed > offered * 5 : typed < 100) || action.includes(`#${typed} `)) {
      const sure = await confirmOrReply(hub.approver, `Save ${usd(typed)} as the proposal amount?`, [`You typed "${ans.reply.slice(0, 80)}".${offered ? ` The estimate is ${usd(offered)}.` : ""}`, action]);
      if (sure.expired) return { answer: "waiting" };
      if (!sure.yes) { note = `${usd(typed)} wasn't saved. Press Yes or No, or type the right amount.`; continue; }
    }
    return { answer: "yes", amount: typed, typed: true };
  }
  hub.say(`${note} The question will come up again.`);
  return { answer: "waiting" };
}

/** Remembers that this estimate's total was asked about, so the newest-estimate check doesn't ask about it again. */
export function rememberAsked(hub: Hub, n: number, file: string, amount: number) {
  hub.jobs.upsert(n, { proposalRefresh: { key: `${file}|${amount}`, answeredAt: new Date().toISOString() } });
}

interface Looked { id: string; version: string; /** The estimate emails in it still to be dealt with. */ waiting: string[] }
/** Estimates Hunter has sent lately that haven't been dealt with: the newest one per job, with the older ones it replaces. */
export async function sentProposals(hub: Hub, state = load(hub), only?: number): Promise<{ found: SentProposal[]; looked: Looked[] }> {
  const me = hub.cfg.gmail.address.toLowerCase();
  const domain = me.split("@")[1] ?? "";
  let list: ThreadSummary[] = [];
  if (hub.gmail.kind === "google") list = await hub.gmail.search("in:sent has:attachment filename:pdf newer_than:14d", 60);
  else list = (await hub.gmail.listThreads?.({ label: "SENT" }).catch(() => ({ threads: [] })))?.threads ?? [];
  const all = allSigns(hub);
  const perJob = new Map<number, SentProposal[]>();
  const looked: Looked[] = [];
  // The newest estimate already dealt with per job: anything sent before it is out of date.
  const latest = new Map<number, number>();
  const seen = (n: number, at?: string) => { const t = Date.parse(at ?? ""); if (t > (latest.get(n) ?? 0)) latest.set(n, t); };
  for (const h of Object.values(state.handled)) seen(h.job, h.sentAt);
  for (const t of list) {
    const version = t.historyId ?? `${t.messageCount}:${t.date}`;
    if (only === undefined && state.threads[t.id] === version) continue;
    const th = await hub.gmail.getThread(t.id, t.historyId).catch(() => null);
    if (!th) continue;
    const look: Looked = { id: t.id, version, waiting: [] };
    looked.push(look);
    const text = th.messages.map((m) => `${m.subject}\n${m.body}\n${m.to.join(" ")} ${m.cc.join(" ")} ${(m.bcc ?? []).join(" ")}`).join("\n");
    const people = th.messages.flatMap((m) => [m.from, ...m.to, ...m.cc]);
    for (const m of th.messages) {
      if (state.handled[m.id] || !isSentProposal(m, me, domain)) continue;
      // The email's own office+<job#> Bcc settles which job; otherwise the conversation has to point at one job only.
      const own = [...`${m.to.join(" ")} ${m.cc.join(" ")} ${(m.bcc ?? []).join(" ")}`.matchAll(/office\+(\d{3,6})@/gi)].map((x) => Number(x[1])).filter((n) => hub.jobs.exists(n));
      const n = own.length === 1 ? own[0] : jobOfMail(all, text, people);
      if (!n || !hub.jobs.exists(n)) continue;
      const sentAt = isNaN(Date.parse(m.date)) ? new Date().toISOString() : new Date(m.date).toISOString();
      seen(n, hub.jobs.get(n).sendoff.sentAt);
      if (Date.parse(sentAt) < (latest.get(n) ?? 0)) continue;
      look.waiting.push(m.id);
      if (only !== undefined && n !== only) continue;
      const names = m.attachments.map((a) => a.filename);
      const named = names.filter(isProposalFile);
      perJob.set(n, [...(perJob.get(n) ?? []), { jobNumber: n, messageId: m.id, header: m.messageIdHeader, sentAt, to: [...m.to, ...m.cc].filter((a) => !/^office\+\d+@/i.test(addr(a))), subject: m.subject, files: named.length ? named : names.filter(maybeProposalFile), older: [] }]);
    }
  }
  const found = [...perJob.values()].map((ps) => {
    const [newest, ...rest] = ps.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
    return { ...newest, older: rest.map((p) => ({ id: p.messageId, sentAt: p.sentAt })) };
  });
  return { found, looked };
}

function isSentProposal(m: Message, me: string, _domain: string): boolean {
  if (addr(m.from) !== me || m.labelIds?.includes("DRAFT")) return false;
  const pdfs = m.attachments.map((a) => a.filename).filter((f) => /\.pdf$/i.test(f));
  // A supplement to the carrier isn't the proposal, whatever else is attached (their estimate, our itemized one).
  if (pdfs.some(isSupplementRequest) && !pdfs.some((f) => isCustomerDoc(f) && /reconstruction/i.test(f))) return false;
  // The PDF is called an estimate / proposal / agreement, or the email is about one and carries a PDF that isn't a
  // photo report, ITEL report or invoice (Xactimate exports have names like "YOUNG-COSPRINGS-RC.pdf").
  const named = pdfs.some(isProposalFile);
  const about = /estimate|proposal|agreement|\bbid\b|\bquote\b/i.test(m.subject) && !/^(fwd?|fw):/i.test(m.subject.trim()) && pdfs.some(maybeProposalFile);
  if (!named && !about) return false;
  // Sent to (or for) the customer: someone besides the office copy that only logs it in Homebase. A coworker counts
  // (an estimate sent to Kari or Jen for their customer); the card lets Hunter say no to one that was only a review.
  return [...m.to, ...m.cc].map(addr).some((a) => a && a !== me && !/^office(\+\d+)?@/i.test(a));
}

/**
 * The total printed on an estimate / agreement PDF's text: Forefront's own ("Total Job Price (Base Scope)", "Total
 * Job Price", "Total Agreement Amount") first, then an Xactimate one ("Total Estimate", "Replacement Cost Value",
 * "Grand Total"). Undefined when none is there.
 */
export function pdfTotal(text: string): number | undefined {
  // A supplement's total is what's being added to the carrier's estimate, never the job's price.
  if (/Total Supplement Requested|Supplement Request \d/i.test(text)) return undefined;
  const money = String.raw`\$?\s*([\d,]+\.\d{2})`;
  // Forefront's Itemized Estimate ends "Total Estimate <amount> <O&P> <total>": the last figure is the total.
  const itemized = text.match(new RegExp(String.raw`Total Estimate[ \t]+\$?[\d,]+\.\d{2}[ \t]+\$?[\d,]+\.\d{2}[ \t]+${money}`, "i"));
  if (itemized && Number(itemized[1].replace(/,/g, "")) > 0) return Number(itemized[1].replace(/,/g, ""));
  const labels = [
    String.raw`Total Job Price \(Base Scope\)`,
    String.raw`Total Job Price(?! with)`,
    String.raw`Total Agreement Amount`,
    String.raw`Total Estimate:?`,
    String.raw`Replacement Cost Value`,
    String.raw`Grand Total`,
  ];
  for (const l of labels) {
    const m = text.match(new RegExp(`${l}[^\\d$\\n]{0,20}${money}`, "i"));
    if (m) {
      const v = Number(m[1].replace(/,/g, ""));
      if (v > 0) return v;
    }
  }
  return undefined;
}

/** The total printed in a PDF: from its first pages, else from its last ones (a long estimate totals at the end). */
export async function readPdfTotal(hub: Hub, n: number, file: string): Promise<number | undefined> {
  const read = (...args: string[]) => runPython(hub, path.join(HUB_ROOT, "scripts", "pdf_text.py"), [file, ...args], hub.jobs.folder(n));
  const total = pdfTotal(await read("--max-pages", "12")) ?? pdfTotal(await read("--last-pages", "4"));
  if (total === undefined || !/xactimate|itemized/i.test(path.basename(file))) return total;
  // A line-item estimate's total takes in the optional sections too; the proposal is the base scope.
  const json = estimateFiles(hub, n).estimateJson;
  const job = json ? await hub.skill.jobTotal(json).catch(() => undefined) : undefined;
  return job && Math.abs(job.xactimateWithOptions - total) < 0.02 ? job.xactimateTotal : total;
}

/** The total on the PDF that actually went out: saved from the sent email into <job>/estimate/sent, then read. */
async function sentPdfAmount(hub: Hub, p: { jobNumber: number; messageId: string; files: string[] }): Promise<{ amount: number; file: string } | undefined> {
  if (hub.gmail.kind !== "google" || !p.files.length) return undefined;
  try {
    const dir = hub.jobs.path(p.jobNumber, "estimate", "sent");
    const saved = await hub.gmail.saveAttachments(p.messageId, dir, /\.pdf$/i);
    // The customer's estimate / agreement first, then any other proposal PDF (an Xactimate export).
    const customer = (f: string) => /reconstruction|agreement/i.test(path.basename(f));
    // (The carrier's own copy isn't the customer's price: then the estimate on file is.)
    const ours = saved.filter((f) => !isForInsurance(f));
    const rest = ours.filter((f) => !customer(f));
    for (const f of [...ours.filter(customer), ...rest.filter((x) => isProposalFile(path.basename(x))), ...rest.filter((x) => !isProposalFile(path.basename(x)) && maybeProposalFile(path.basename(x)))]) {
      const amount = await readPdfTotal(hub, p.jobNumber, f);
      if (amount !== undefined) return { amount, file: path.basename(f) };
    }
  } catch { /* fall back to the estimate on file */ }
  return undefined;
}

/** What the estimate on file adds up to (the skill's own math); what the job folder remembers only when there's none. */
async function estimateAmount(hub: Hub, n: number): Promise<number | undefined> {
  const job = hub.jobs.get(n);
  const f = estimateFiles(hub, n);
  // An estimate that's there but can't be added up isn't swapped for an older total: he's asked for the number.
  if (f.estimateJson) return (await hub.skill.jobTotal(f.estimateJson).catch((e: Error) => {
    if (e instanceof EstimateWrong) hub.say(`#${n} ${job.name}: ${e.message}`);
    return undefined;
  }))?.customerTotal;
  return job.estimate.total ?? job.sendoff.proposalAmount;
}

/** Whether a job is further along than Proposal Submitted: its proposal is left alone (the contract governs). */
export const pastProposal = (stage: string) => AT_OR_PAST_PROPOSAL.has(stage) && stage !== PROPOSAL_SUBMITTED;
export const sameAmount = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? a === b : Math.abs(a - b) < 0.005);

/** Deals with one estimate email: asks on a card if Homebase needs it, and writes what he OKs. */
async function settle(hub: Hub, p: SentProposal): Promise<ProposalResult> {
  const n = p.jobNumber;
  const out = (result: ProposalResult["result"], extra: Partial<ProposalResult> = {}): ProposalResult => ({ jobNumber: n, messageId: p.messageId, result, ...extra });
  const job = hub.jobs.get(n);
  // A send-off Keystone drafted itself is logged by `sync`, with the amount it was drafted for: right away, from here.
  const draft = p.header ? job.sendoff.drafts.find((d) => d.messageId === p.header) : undefined;
  if (draft) {
    if (job.sendoff.homebaseLoggedAt || draft.logged) return out("already");
    if (job.sendoff.proposalAmount) {
      const r = (await sync(hub, n, { auto: true, claimed: true }))[0];
      return out(r?.outcome ?? "waiting", { amount: r?.amount });
    }
  }
  let fromPdf: { amount: number; file: string } | undefined, offered: number | undefined, read = false, moved = "";
  for (let tries = 0; tries < 3; tries++) {
    const hb = await hub.homebase.getJob(n);
    if (pastProposal(hb.stage)) {
      if (moved) hub.say(`#${n} ${job.name} is at ${hb.stage} now, so its proposal amount was left alone.`);
      return out("past");
    }
    // The PDF that went out is the truth; the estimate on file (or what the job remembers) when it can't be read.
    if (!read) { read = true; fromPdf = await sentPdfAmount(hub, p); offered = fromPdf?.amount ?? (await estimateAmount(hub, n)); }
    const needStage = hb.stage !== PROPOSAL_SUBMITTED;
    const needProposal = !(offered !== undefined && sameAmount(hb.proposalAmount, offered) && hb.proposalSubmittedAt);
    if (!needStage && (!needProposal || offered === undefined)) return out("already");
    const date = toLocalDate(p.sentAt), today = toLocalDate(new Date().toISOString());
    const details = [
      moved,
      `You sent ${p.files.join(", ")} to ${p.to.map((a) => a.replace(/<.*>/, "").replace(/"/g, "").trim() || addr(a)).slice(0, 4).join(", ")} on ${date}.`,
      offered !== undefined
        ? `Proposal amount ${usd(offered)} (${fromPdf ? `read from ${fromPdf.file}` : "from the estimate on file, not the PDF you sent"}) (Homebase now: ${hb.proposalAmount !== undefined ? usd(hb.proposalAmount) : "blank"}), submitted ${date}. This starts the Day 2/5/10/21 follow-ups.`
        : `Keystone doesn't know this estimate's total. Type the amount you sent in the box (for example 7188.14) and it will be saved with the date ${date}.`,
      hub.homebase.kind === "api" && date !== today && needProposal ? `Note: Homebase records today's date (${today}) for the proposal; it can't be backdated.` : "",
      needStage ? `Stage ${hb.stage || "?"} -> ${PROPOSAL_SUBMITTED}` : `Stage stays ${hb.stage}`,
      offered !== undefined ? "If that's not the number you sent, type the right amount in the box." : "",
    ].filter(Boolean);
    const ans = await askAmount(hub, `Estimate sent for #${n} ${job.name}. Update Homebase?`, details, offered);
    if (ans.answer === "waiting") return out("waiting");
    if (offered !== undefined) rememberAsked(hub, n, fromPdf?.file ?? p.files[0] ?? "", offered);
    if (ans.answer === "no") return out("skipped");
    const amount = ans.amount;
    if (amount === undefined) {
      hub.say(`#${n}: no proposal amount, so Homebase wasn't changed. Say "set the proposal for #${n} to $..." when you have it.`);
      return out("no-amount", { note: "No amount, so the proposal wasn't written." });
    }
    // The card may have waited days: look again before writing, and ask afresh if Homebase isn't what it showed.
    const now = await hub.homebase.getJob(n);
    if (pastProposal(now.stage) || !sameAmount(now.proposalAmount, hb.proposalAmount)) { moved = CHANGED; continue; }
    const stageToo = now.stage !== PROPOSAL_SUBMITTED;
    if (needProposal || ans.typed) await hub.homebase.setProposal(n, { amount, submittedAt: date });
    let stuck = "";
    if (stageToo) {
      try { await hub.homebase.setStage(n, PROPOSAL_SUBMITTED, now.stage); }
      catch (e) {
        // His own amount is in already: asking again would offer the PDF's amount over it.
        if (!ans.typed) throw e;
        stuck = `the stage didn't change (${(e as Error).message}). Move the job to ${PROPOSAL_SUBMITTED} on its page`;
      }
    }
    const latest = hub.jobs.get(n);
    hub.jobs.upsert(n, {
      ...(stuck ? {} : { stage: PROPOSAL_SUBMITTED }),
      estimate: { ...latest.estimate, status: "sent" },
      sendoff: { ...latest.sendoff, proposalAmount: amount, sentAt: p.sentAt, homebaseLoggedAt: new Date().toISOString() },
    });
    hub.jobs.log(n, `Homebase: proposal ${usd(amount)} on ${date}${stageToo && !stuck ? `, stage -> ${PROPOSAL_SUBMITTED}` : ""}`);
    hub.say(`#${n} ${job.name}: Homebase now shows the proposal at ${usd(amount)}${stuck ? `, but ${stuck}` : stageToo ? ` and the job is at ${PROPOSAL_SUBMITTED}` : ""}.`);
    return out("updated", { amount });
  }
  return out("waiting");
}
/** First line of a card asked again because the job moved while the last one waited. */
export const CHANGED = "Nothing was written yet: this job changed in Homebase while the last card waited. This is how it stands now.";

/**
 * Looks for estimates that went out and, for each job that needs it, asks to bring Homebase up to date. Every job gets
 * its own card at once; a job whose card is still open is passed over until it's answered, and each answer is saved
 * as it's given.
 */
export async function checkProposalsSent(hub: Hub, only?: number): Promise<ProposalResult[]> {
  const { found, looked } = await sentProposals(hub, load(hub), only);
  // A thread is only marked as looked at when every estimate in it was dealt with; otherwise it's read again next time.
  const mark = (s: State) => { for (const t of looked) if (t.waiting.every((id) => s.handled[id])) s.threads[t.id] = t.version; };
  change(hub, mark);
  const one = async (p: SentProposal): Promise<ProposalResult | null> => {
    const release = claimCard(hub, p.jobNumber);
    if (!release) return null;
    try {
      if (load(hub).handled[p.messageId]) return null; // answered while this check was reading the mail
      const r = await settle(hub, p);
      if (r.result !== "error" && r.result !== "waiting") {
        change(hub, (s) => {
          const at = new Date().toISOString();
          s.handled[p.messageId] = { job: p.jobNumber, at, result: r.result, sentAt: p.sentAt };
          for (const o of p.older) s.handled[o.id] ??= { job: p.jobNumber, at, result: "superseded", sentAt: o.sentAt };
          mark(s);
        });
      }
      return r;
    } catch (e) {
      hub.say(`#${p.jobNumber}: couldn't update Homebase after the estimate was sent (${(e as Error).message}). Keystone will ask again.`);
      return { jobNumber: p.jobNumber, messageId: p.messageId, result: "error", note: (e as Error).message };
    } finally {
      release();
    }
  };
  return (await Promise.all(found.map(one))).filter((r): r is ProposalResult => !!r);
}
