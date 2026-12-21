import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readJson, writeJson } from "../core/jsonFile.js";
import path from "node:path";
import type { TextMessage } from "../connectors/texts/index.js";
import { safeFileName } from "../core/fileName.js";
import { asLater, confirmOrReply } from "../core/approval.js";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { allContacts, isCoworker } from "./contacts.js";
import { allSigns, sureSign } from "./jobMail.js";

/**
 * Texts from Hunter's iPhone (a work phone: every text is work). Keystone reads the phone's backup and files each
 * conversation whose number belongs to someone on a job (customer, adjuster, on-site contact, or a contact tied to the
 * job) into that job folder: notes/texts.json for the timeline and notes/texts.md to read (any Claude chat that sees
 * the job folder in Drive). A short summary goes in job.json for the reminders: a text you sent counts as contact; a
 * text from them with no answer after it is waiting on you. EVERY conversation, on a job or not (subs, suppliers, new
 * numbers), is also written as one file per person in <Jobs>/Texts/, with Texts/README.md listing them newest first.
 */
export interface JobText {
  at: string;
  fromMe: boolean;
  who: string; // the person's name on the job
  role: string;
  text: string;
  /** The number(s) it's from or to (last 10 digits). */
  nums?: string[];
  /** A group text: everyone in it. `who` is who wrote it (everyone, for Hunter's own). */
  group?: string;
}

/** A phone number's last 10 digits ("+1 (303) 555-0100" -> "3035550100"); "" when it isn't a phone number. */
export const phoneKey = (s: string) => {
  const d = (s || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
};

/** Everyone with a phone number on a job: number -> the jobs and people it belongs to. Jobs closed long ago are left
 *  out (an adjuster's or property manager's new texts are about the open one) unless `jobs` includes them. */
export function jobPhones(hub: Hub, jobs: Job[] = hub.jobs.active()): Map<string, { jobNumber: number; who: string; role: string }[]> {
  const out = new Map<string, { jobNumber: number; who: string; role: string }[]>();
  const add = (phone: string, jobNumber: number, who: string, role: string) => {
    const k = phoneKey(phone);
    if (!k) return;
    const list = out.get(k) ?? out.set(k, []).get(k)!;
    if (!list.some((x) => x.jobNumber === jobNumber)) list.push({ jobNumber, who, role });
  };
  const open = new Set<number>();
  for (const j of jobs) {
    open.add(j.jobNumber);
    add(j.customer.phone, j.jobNumber, j.customer.attention || j.customer.name, "customer");
    add(j.adjuster.phone, j.jobNumber, j.adjuster.name, "adjuster");
    if (j.occupant) add(j.occupant.phone, j.jobNumber, j.occupant.name, "on-site contact");
  }
  for (const p of allContacts(hub)) for (const ph of p.phones) for (const job of p.jobs) if (open.has(job.jobNumber)) add(ph.number, job.jobNumber, p.name, job.role || "contact");
  return out;
}

/** Coworkers' numbers -> their name. Their texts are only filed when the conversation names a job. */
export function coworkerPhones(hub: Hub): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of allContacts(hub)) if (isCoworker(hub, p)) for (const ph of p.phones) if (phoneKey(ph.number)) out.set(phoneKey(ph.number), p.name || "Coworker");
  return out;
}

const file = (hub: Hub, n: number) => hub.jobs.path(n, "notes", "texts.json");
export function jobTexts(hub: Hub, n: number): JobText[] {
  try {
    return existsSync(file(hub, n)) ? JSON.parse(readFileSync(file(hub, n), "utf8")) : [];
  } catch {
    return [];
  }
}

/** The texts already filed on a job, for adding to: a damaged file is set aside, and one that can't be read just now
 *  (Google Drive has it) is null, so the older texts only it has are never written over. */
function filedTexts(hub: Hub, n: number): JobText[] | null {
  const f = file(hub, n);
  let text: string;
  try { text = readFileSync(f, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : null; }
  try { const list = JSON.parse(text); if (Array.isArray(list)) return list; } catch { /* damaged */ }
  try { renameSync(f, `${f}.damaged-${Date.now()}`); return []; } catch { return null; }
}

export interface TextsSync {
  connected: boolean;
  problem?: string;
  backupAt?: string;
  read: number;
  matched: number;
  /** Texts with someone who's on several jobs, where nothing said which job. */
  unassigned?: number;
  jobs: number[];
}

/** One conversation: a person's number, or everyone in a group text. */
const convKey = (m: TextMessage) => (m.group ? `g:${m.group.map((h) => phoneKey(h) || h.toLowerCase()).sort().join("+")}` : phoneKey(m.handle));
const phoneText = (h: string) => { const k = phoneKey(h); return k ? `(${k.slice(0, 3)}) ${k.slice(3, 6)}-${k.slice(6)}` : h; };

/**
 * Reads the last `days` of texts and files the ones that belong to a job. Read-only toward the phone and backup.
 * Texts already on a job from before those days (or from before the oldest text a new phone still has) are kept;
 * within them the files follow the phone, so a text filed to the wrong job can be taken back out.
 */
export async function syncTexts(hub: Hub, days = 90): Promise<TextsSync> {
  const st = hub.texts.status();
  if (!st.connected) return { connected: false, problem: st.problem, backupAt: st.backupAt, read: 0, matched: 0, jobs: [] };
  const all = await hub.texts.messages(new Date(Date.now() - days * 864e5));
  // An empty backup (a new or reset phone) says nothing about the texts already filed.
  if (!all.length) return { connected: true, backupAt: st.backupAt, read: 0, matched: 0, unassigned: 0, jobs: [] };
  const from = all.reduce((a, m) => (m.at < a ? m.at : a), all[0].at);
  const active = hub.jobs.active();
  const activeJobs = new Map(active.map((j) => [j.jobNumber, j]));
  const phones = jobPhones(hub, active);
  const coworkers = coworkerPhones(hub);
  const people = new Map<string, { name: string; emails: string[] }>();
  for (const p of allContacts(hub)) for (const ph of p.phones) if (phoneKey(ph.number) && !people.has(phoneKey(ph.number))) people.set(phoneKey(ph.number), { name: p.name, emails: p.emails });
  const byJob = new Map<number, JobText[]>();
  let matched = 0, unassigned = 0;
  // A number on several jobs (the same adjuster or property manager): a day's texts with them go to the job that
  // day's texts name (street, job number, the customer's name). If nothing says which job, they aren't filed to any.
  const signs = allSigns(hub, true).signs;
  const dayText = new Map<string, string>();
  const dayKey = (m: TextMessage) => `${convKey(m)}|${dayOf(m.at)}`;
  for (const m of all) if (m.text) dayText.set(dayKey(m), `${dayText.get(dayKey(m)) ?? ""}\n${m.text}`);
  const namedIn = (jobNumber: number, text: string) => {
    const s = signs.get(jobNumber);
    if (!s) return false;
    const t = text.toLowerCase();
    return !!sureSign(s, text) || s.names.some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t));
  };
  const closed = (n: number) => { const j = activeJobs.get(n); return !j || !!j.closedSince || ["Payment Received", "Closed Lost"].includes(j.stage); };
  /** The jobs some people's texts belong to, or null when they're on several and nothing that day says which. */
  const jobsFor = (nums: string[], text: string): { jobs: number[] } | null => {
    const each = nums.filter((n) => !coworkers.has(n)).map((n) => [...new Set((phones.get(n) ?? []).map((h) => h.jobNumber))]).filter((x) => x.length);
    if (each.length) {
      // Someone in the group who's on only one job settles it.
      const sure = each.filter((x) => x.length === 1);
      const jobs = [...new Set((sure.length ? sure : each).flat())];
      if (jobs.length === 1) return { jobs };
      const named = jobs.filter((n) => namedIn(n, text));
      if (named.length) return { jobs: named };
      const open = jobs.filter((n) => !closed(n));
      return open.length === 1 ? { jobs: open } : null;
    }
    // A coworker talks about every job and plenty that isn't one: a day's texts with them are filed only to
    // the jobs that day's texts plainly name, whichever jobs they're listed on. Otherwise they aren't brought in.
    if (!nums.some((n) => coworkers.has(n))) return { jobs: [] }; // not someone on a job: never kept
    const jobs = [...activeJobs.keys()].filter((n) => namedIn(n, text));
    return jobs.length ? { jobs } : null;
  };
  for (const m of all) {
    if (!m.text) continue;
    const nums = (m.group ?? [m.handle]).map(phoneKey).filter(Boolean);
    const at = jobsFor(nums, dayText.get(dayKey(m)) ?? "");
    if (!at) { unassigned++; continue; }
    if (!at.jobs.length) continue;
    matched++;
    for (const jobNumber of at.jobs) {
      const onJob = (h: string) => phones.get(phoneKey(h))?.find((x) => x.jobNumber === jobNumber);
      const nameOf = (h: string) => coworkers.get(phoneKey(h)) || onJob(h)?.who || people.get(phoneKey(h))?.name || phoneText(h);
      const group = m.group ? m.group.map(nameOf).join(", ") : undefined;
      const t: JobText = {
        at: m.at, fromMe: m.fromMe, who: group && m.fromMe ? group : nameOf(m.handle),
        role: coworkers.has(phoneKey(m.handle)) ? "Coworker" : onJob(m.handle)?.role ?? (group ? "in a group text" : "contact"),
        text: m.text, nums: group && m.fromMe ? nums : [phoneKey(m.handle)], ...(group ? { group } : {}),
      };
      (byJob.get(jobNumber) ?? byJob.set(jobNumber, []).get(jobNumber)!).push(t);
    }
  }
  /** The addresses a number's owner writes from, so a text to them answers their email (and no one else's). */
  const emailsOf = (j: Job, num: string) => [...new Set([...[j.customer, j.adjuster, j.occupant].filter((p) => p && phoneKey(p.phone) === num).map((p) => p!.email), ...(people.get(num)?.emails ?? [])].map((e) => e.toLowerCase()).filter(Boolean))];
  for (const j of active) {
    const filed = filedTexts(hub, j.jobNumber);
    if (!filed) continue;
    const old = filed.filter((t) => t.at < from);
    const list = [...(byJob.get(j.jobNumber) ?? []), ...old].sort((a, b) => b.at.localeCompare(a.at));
    if (!list.length && !j.texts.lastAt) continue;
    // (Also when it's now empty: texts filed here earlier by a shared number are taken back out.)
    if (list.length || existsSync(file(hub, j.jobNumber))) writeIfChanged(file(hub, j.jobNumber), JSON.stringify(list, null, 2));
    const md = hub.jobs.path(j.jobNumber, "notes", "texts.md");
    if (list.length || existsSync(md)) writeIfChanged(md, jobTextsMd(j.name, j.jobNumber, list, st.backupAt ?? ""));
    hub.jobs.upsert(j.jobNumber, { texts: summarize(list, st.backupAt ?? "", (num) => emailsOf(j, num)) });
  }
  try { writeAllTexts(hub, all, st.backupAt ?? ""); } catch { /* the job files above are what matter most */ }
  return { connected: true, backupAt: st.backupAt, read: all.length, matched, unassigned, jobs: [...byJob.keys()] };
}

/** Asks for something even though it opens with a thanks or an okay ("Ok, call me when you're close"). */
const ASKS = /\?|\b(can|could|would) you\b|\b(please|need|call|text|send|let me know|but|when|what|where|why|how|still|again|leak\w*|water|problem|issue|wrong|broke\w*|not|never|cancel\w*|reschedul\w*|can.?t|won.?t|didn.?t|isn.?t)\b/i;
/** Opens like a thanks or an okay. Looser than the rule for emails, which have the AI's check behind them; texts don't. */
const THANKS = /^(thanks?|thank you|thx|ty|sounds good|perfect|great|awesome|ok(ay)?|got it|will do|appreciate (it|you|that)|you too|have a (great|good|nice)|received|confirmed)\b/i;
/** Texts nobody answers: a thumbs-up, a reaction an older or Android phone spells out, a plain thanks or okay. */
export function textNeedsNoAnswer(text: string): boolean {
  const t = text.trim();
  if (/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\s]+$/u.test(t)) return true;
  if (/^(liked|loved|disliked|laughed at|emphasi[sz]ed|questioned|reacted .{1,8} to) ([“"]|an? (image|photo|video|attachment|message)\b)/i.test(t)) return true;
  if (/^removed an? .{1,20} from ([“"]|an? )/i.test(t)) return true;
  return t.length < 140 && THANKS.test(t) && !ASKS.test(t);
}

/**
 * The job's texting state: the last text either way, your last text (to anyone, and to each person), and whose texts
 * you haven't answered: one per conversation, their newest that needs an answer with none from you to them after it.
 */
export function summarize(list: JobText[], backupAt: string, emailsOf: (num: string) => string[] = () => []): Job["texts"] {
  const newest = list[0];
  const keysOf = (t: JobText) => (t.nums?.length ? t.nums : [t.who]);
  const toWhom = new Map<string, { who: string; emails: string[]; at: string }>();
  for (const t of list) if (t.fromMe) for (const [i, k] of keysOf(t).entries()) if (!toWhom.has(k)) {
    // A group text was to each of them: the names are in the same order as the numbers.
    const names = t.group && t.nums ? t.group.split(", ") : [];
    toWhom.set(k, { who: names.length === t.nums?.length ? names[i] : t.who, emails: emailsOf(k), at: t.at });
  }
  const waitingAll: Job["texts"]["waitingAll"] = [];
  const asked = new Set<string>();
  for (const t of list) {
    const conv = t.group ? `g:${t.group}` : keysOf(t)[0];
    if (t.fromMe || asked.has(conv) || textNeedsNoAnswer(t.text)) continue;
    if ((toWhom.get(keysOf(t)[0])?.at ?? "") > t.at) continue;
    asked.add(conv);
    waitingAll.push({ from: t.who, text: t.text.slice(0, 160), at: t.at });
  }
  return { lastAt: newest?.at ?? "", lastFromMeAt: list.find((t) => t.fromMe)?.at ?? "", last: newest ? `${newest.fromMe ? "you texted" : "text from"} ${newest.who}` : "", waiting: waitingAll[0] ?? null, waitingAll, toWhom: [...toWhom.values()], checkedAt: backupAt };
}

// ---------------------------------------------------------------------------------------------------------------
// One summary per day for Homebase (not a line per text)

const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
const niceDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

/** A job's texts by day and person, newest day first: one conversation per person per day. */
export function textDays(hub: Hub, n: number): { day: string; who: string; role: string; texts: JobText[] }[] {
  const groups = new Map<string, { day: string; who: string; role: string; texts: JobText[] }>();
  for (const t of jobTexts(hub, n)) {
    const who = t.group ?? t.who;
    const k = `${dayOf(t.at)}|${who}`;
    (groups.get(k) ?? groups.set(k, { day: dayOf(t.at), who, role: t.group ? "group text" : t.role, texts: [] }).get(k)!).texts.push(t);
  }
  return [...groups.values()].map((g) => ({ ...g, texts: g.texts.sort((a, b) => a.at.localeCompare(b.at)) })).sort((a, b) => b.day.localeCompare(a.day));
}

interface TextLog {
  [key: string]: { summary: string; loggedAt?: string; declinedAt?: string };
}
const logFile = (hub: Hub, n: number) => hub.jobs.path(n, "notes", "texts-log.json");
export function textLog(hub: Hub, n: number): TextLog {
  return readJson(logFile(hub, n), {});
}

/** How far back a day's texts still get offered to Homebase (so turning texts on doesn't offer two months at once). */
export const TEXT_LOG_DAYS = 3;

/** Finished days (before today) of texting that haven't been summarized for Homebase yet. */
export function pendingTextDays(hub: Hub): { jobNumber: number; name: string; day: string; who: string; role: string; texts: JobText[] }[] {
  const today = dayOf(new Date().toISOString());
  const oldest = dayOf(new Date(Date.now() - TEXT_LOG_DAYS * 864e5).toISOString());
  const out = [];
  for (const j of hub.jobs.list()) {
    if (!j.texts.lastAt) continue;
    const log = textLog(hub, j.jobNumber);
    for (const g of textDays(hub, j.jobNumber)) if (g.day < today && g.day >= oldest && !log[`${g.day}|${g.who}`]) out.push({ jobNumber: j.jobNumber, name: j.name, ...g });
  }
  return out;
}

/**
 * Writes one short summary of each finished day's text conversation and, with Hunter's OK (one card for all of
 * them), posts each as a note on its job in Homebase. The card waits in To review, one at a time; a day he answered
 * isn't offered again.
 */
export async function logTextDays(hub: Hub, summarize: (p: { jobNumber: number; name: string; day: string; who: string; role: string; texts: JobText[] }) => Promise<string>): Promise<number> {
  if (summariesWaiting.has(hub)) return 0;
  summariesWaiting.add(hub);
  try { return await offerTextDays(hub, summarize); } finally { summariesWaiting.delete(hub); }
}
const summariesWaiting = new WeakSet<Hub>();
/** Summaries already written, so a card that's offered again doesn't ask the AI again. */
const written = new Map<string, string>();

async function offerTextDays(hub: Hub, summarize: Parameters<typeof logTextDays>[1]): Promise<number> {
  const pending = pendingTextDays(hub);
  if (!pending.length) return 0;
  const notes: { p: (typeof pending)[number]; body: string }[] = [];
  for (const p of pending) {
    const id = `${hub.jobs.root}|${p.jobNumber}|${p.day}|${p.who}|${p.texts.length}`;
    let summary = written.get(id) ?? "";
    if (!summary) try {
      summary = (await summarize(p)).trim();
      if (summary) written.set(id, summary);
    } catch {
      summary = "";
    }
    // Without the AI: a plain count, so the contact is still on record.
    if (!summary) summary = `${p.texts.length} text${p.texts.length === 1 ? "" : "s"} back and forth.`;
    notes.push({ p, body: `Texts with ${p.who} (${p.role}), ${niceDay(p.day)}: ${summary}` });
  }
  const ans: { yes: boolean; reply?: string; expired?: boolean } = await asLater(() => confirmOrReply(hub.approver, `Add ${notes.length === 1 ? "this text summary" : `these ${notes.length} text summaries`} to Homebase?`, notes.map((x) => `#${x.p.jobNumber} ${x.p.name}: ${x.body}`)));
  if (ans.expired) return 0; // never answered: offered again next time
  if (ans.reply && !/^\s*(no|nope|skip|leave|don'?t)\b/i.test(ans.reply)) {
    hub.say("Nothing was added to Homebase: that card only takes Yes or No. To add your own words, write a note on the job.");
    return 0; // offered again next time
  }
  const yes = ans.yes;
  let posted = 0;
  for (const { p, body } of notes) {
    const log = textLog(hub, p.jobNumber);
    const key = `${p.day}|${p.who}`;
    if (yes) {
      try {
        await hub.homebase.addNote(p.jobNumber, { kind: "note", body });
        log[key] = { summary: body, loggedAt: new Date().toISOString() };
        hub.jobs.log(p.jobNumber, `Homebase note: ${body}`);
        posted++;
      } catch (e) {
        hub.say(`Couldn't add the text summary to Homebase #${p.jobNumber}: ${(e as Error).message}`);
        continue; // offered again next time
      }
    } else log[key] = { summary: body, declinedAt: new Date().toISOString() };
    writeJson(logFile(hub, p.jobNumber), log, 2);
  }
  if (posted) hub.say(`Added ${posted} text summar${posted === 1 ? "y" : "ies"} to Homebase.`);
  return posted;
}

function writeIfChanged(file: string, text: string): boolean {
  try { if (existsSync(file) && readFileSync(file, "utf8") === text) return false; } catch { /* write it */ }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return true;
}
const TZ = "America/Denver";
const dayLabel = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", year: "numeric" });
const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
/** Texts as a plain conversation, oldest first, a heading per day. */
function conversationMd(list: { at: string; fromMe: boolean; who: string; text: string }[]): string[] {
  const out: string[] = [];
  let day = "";
  for (const t of [...list].sort((a, b) => a.at.localeCompare(b.at))) {
    const d = dayLabel(t.at);
    if (d !== day) { out.push("", `## ${d}`); day = d; }
    out.push(`- ${timeLabel(t.at)} **${t.fromMe ? "Hunter" : t.who}:** ${t.text.replace(/\s*\n\s*/g, " / ")}`);
  }
  return out;
}
export function jobTextsMd(name: string, n: number, list: JobText[], backupAt: string): string {
  const people = [...new Map(list.filter((t) => t.who && !(t.group && t.fromMe)).map((t) => [t.who, t.role])).entries()].map(([w, r]) => `${w}${r ? ` (${r})` : ""}`);
  return [`# Texts on ${name} (job #${n})`, "", `From Hunter's iPhone, as of its backup ${backupAt ? `${dayLabel(backupAt)} ${timeLabel(backupAt)}` : "(unknown)"}. With: ${people.join(", ") || "-"}.`, ...conversationMd(list.map((t) => ({ ...t, who: t.who || "Them" }))), ""].join("\n");
}

/** The days a conversation's file already has up to the one `from` falls on (that day may only be partly read now). */
function olderDays(file: string, from: string): string[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const upTo = dayOf(from);
  return text.split(/\n(?=## )/).slice(1)
    .filter((d) => { const t = Date.parse(`${d.slice(3, d.indexOf("\n") > 0 ? d.indexOf("\n") : undefined)} 12:00 UTC`); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) <= upTo; })
    .flatMap((d) => ["", ...d.trimEnd().split("\n")]);
}

/** Every conversation on the phone, one file per person in <Jobs>/Texts/, plus a README listing them newest first. */
export function writeAllTexts(hub: Hub, all: TextMessage[], backupAt: string): number {
  const names = new Map<string, { name: string; jobs: string[] }>();
  for (const p of allContacts(hub)) for (const ph of p.phones) {
    const k = phoneKey(ph.number);
    if (k && !names.has(k)) names.set(k, { name: p.name, jobs: p.jobs.map((j) => `#${j.jobNumber} ${j.name}`) });
  }
  const jobName = new Map(hub.jobs.list().map((j) => [j.jobNumber, j.name]));
  for (const [k, hits] of jobPhones(hub, hub.jobs.list())) {
    const had = names.get(k);
    const jobs = [...new Set([...(had?.jobs ?? []), ...hits.map((h) => `#${h.jobNumber} ${jobName.get(h.jobNumber) ?? ""}`.trim())])];
    names.set(k, { name: had?.name || hits[0].who || "", jobs });
  }
  const from = all.reduce((a, m) => (!a || m.at < a ? m.at : a), "");
  const byPerson = new Map<string, TextMessage[]>();
  for (const m of all) {
    if (!m.text) continue;
    const k = convKey(m) || m.handle.toLowerCase();
    (byPerson.get(k) ?? byPerson.set(k, []).get(k)!).push(m);
  }
  const dir = path.join(hub.jobs.root, "Texts");
  const index: { file: string; who: string; jobs: string[]; last: string; count: number }[] = [];
  let changed = 0;
  for (const [k, list] of byPerson) {
    const group = list[0].group;
    const nameOf = (h: string) => names.get(phoneKey(h))?.name || phoneText(h);
    const known = group ? { name: "", jobs: [...new Set(group.flatMap((h) => names.get(phoneKey(h))?.jobs ?? []))] } : names.get(k);
    const number = group ? group.map(phoneText).join(", ") : phoneText(list[0].handle);
    const who = group ? group.map(nameOf).join(", ") : known?.name || number;
    // (A group's file also has the ends of its numbers, so two groups with the same first names stay apart.)
    const file = group ? safeFileName(`Group - ${who.replace(/[()]/g, "").slice(0, 80)} ${group.map((h) => (phoneKey(h) || h).slice(-4)).sort().join("-").slice(0, 60)}.md`, "texts.md") : safeFileName(`${known?.name ? `${known.name} ${k.slice(-4)}` : number.replace(/[()]/g, "")}.md`, "texts.md");
    const last = list.reduce((a, m) => (m.at > a ? m.at : a), "");
    index.push({ file, who: group ? `Group: ${who}` : known?.name ? `${known.name} · ${number}` : number, jobs: known?.jobs ?? [], last, count: list.length });
    // Days from before what was read just now stay as they were written.
    let older: string[];
    try { older = olderDays(path.join(dir, file), from); } catch { continue; } // can't be read just now: left alone
    // (The day the reading starts in may already be there, in part or whole: only its lines are checked for doubles.)
    const firstDay = dayOf(from), dayHead = `## ${dayLabel(from)}`;
    const at = older.lastIndexOf(dayHead);
    const kept = new Set(at < 0 ? [] : older.slice(at));
    const line = (m: TextMessage) => ({ at: m.at, fromMe: m.fromMe, who: group ? nameOf(m.handle) : who, text: m.text });
    const start = conversationMd(list.filter((m) => dayOf(m.at) === firstDay).map(line)).filter((l) => l && !kept.has(l));
    const rest = conversationMd(list.filter((m) => dayOf(m.at) !== firstDay).map(line));
    const md = [`# Texts with ${who}`, "", `Number: ${number}${known?.jobs.length ? ` · Jobs: ${known.jobs.join(", ")}` : ""}`, `From Hunter's iPhone, as of its backup ${backupAt ? `${dayLabel(backupAt)} ${timeLabel(backupAt)}` : "(unknown)"}.`, ...older, ...(at < 0 && start.length ? [""] : []), ...start, ...rest, ""].join("\n").replace(/\n{3,}/g, "\n\n");
    try { if (writeIfChanged(path.join(dir, file), md)) changed++; } catch { /* in use by Drive: next sync */ }
  }
  index.sort((a, b) => b.last.localeCompare(a.last));
  const readme = [
    "# Texts from Hunter's iPhone",
    "",
    `Every conversation in the last ${90} days, one file per person, as of the phone's backup ${backupAt ? `${dayLabel(backupAt)} ${timeLabel(backupAt)}` : "(unknown)"}. Each file also keeps the older texts it already had; a file not in this table is an older conversation. Kept by Keystone after each sync; texts on a job are also in that job's folder (notes/texts.md).`,
    "",
    "| Person | Jobs | Last text | Texts | File |",
    "|---|---|---|---|---|",
    ...index.map((x) => `| ${x.who} | ${x.jobs.join(", ") || "-"} | ${x.last ? dayLabel(x.last) : ""} | ${x.count} | ${x.file} |`),
    "",
  ].join("\n");
  if (writeIfChanged(path.join(dir, "README.md"), readme)) changed++;
  return changed;
}
