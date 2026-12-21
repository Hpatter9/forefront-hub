import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { safeFileName } from "../core/fileName.js";
import path from "node:path";
import { emailOf, uniqueNames } from "../connectors/gmail/mime.js";
import { intakeAddress } from "../connectors/homebase/types.js";
import type { Message, ThreadSummary } from "../connectors/gmail/types.js";
import type { Hub } from "../hub.js";
import { stripQuoted } from "./conversation.js";
import { isAutomated } from "./reminders.js";
import { noteMessages } from "./contacts.js";

/**
 * Files every incoming job email in Homebase on its own: Keystone forwards it to the job's office+<job#> address, the
 * same mailbox your BCCs go to, and Homebase files it under the original sender and date and keeps its attachments
 * on the job's Documents. The attachments are also saved in the job folder (email/attachments/).
 *
 * It files only when the job is clear: the email names the job number or claim number, or Homebase's suggest door
 * finds exactly one open job for it (sender is a contact on that job, its street, ...). Anything less certain is
 * listed on the Today screen to pick the job by hand. Emails already copied to an office+ address are skipped.
 */
export interface Unfiled {
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  at: string;
  /** The start of the email (quoted replies and signatures cut), so it can be filed without opening it. */
  snippet?: string;
  /** Its attachments' names. */
  files?: string[];
  candidates: { jobNumber: number; name: string }[];
  /** Why it's here when the job was known: Gmail refused to forward it. */
  why?: string;
}

/** The first few lines someone actually wrote: no quoted earlier emails, no signature, spaces tidied. */
export function emailSnippet(body: string, max = 280): string {
  const lines: string[] = [];
  for (const l of (body || "").split(/\r?\n/)) {
    if (/^\s*>/.test(l) || /^On .+wrote:\s*$/.test(l.trim()) || /^-{2,}\s*(Original Message)?/i.test(l.trim()) || /^(From|Sent):\s/.test(l.trim())) break;
    if (/^--\s*$/.test(l)) break;
    lines.push(l.trim());
  }
  const t = lines.join(" ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, "")}…` : t;
}

interface State {
  filed: Record<string, { jobNumber: number; at: string }>;
  unfiled: Unfiled[];
  since?: string;
  /** When the inbox was last looked at all the way through; the next look goes back at least that far. */
  lastChecked?: string;
  /** Emails that couldn't be filed: how often it was tried. */
  failed?: Record<string, number>;
}

const FILED_LABEL = "Filed in Homebase";

function stateFile(hub: Hub) {
  return path.join(hub.cfg.stateDir, "inbox.json");
}

export function inboxState(hub: Hub): State {
  const f = stateFile(hub);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { filed: {}, unfiled: [] };
}

function save(hub: Hub, s: State) {
  mkdirSync(hub.cfg.stateDir, { recursive: true });
  writeFileSync(stateFile(hub), JSON.stringify(s, null, 2));
}

/** Changes inbox.json as it is right now: the inbox check takes a while, and Hunter files and dismisses meanwhile. */
function change(hub: Hub, f: (s: State) => void) {
  const s = inboxState(hub);
  f(s);
  save(hub, s);
}

const addr = emailOf;

/**
 * Every conversation matching a search since the last complete look: 3 days normally, further back (up to 30 days)
 * when Keystone has been closed longer, and every page of the results, not just the first.
 */
export async function threadsSince(hub: Hub, q: string, lastChecked: string | undefined, now = Date.now()): Promise<ThreadSummary[]> {
  const away = lastChecked ? (now - Date.parse(lastChecked)) / 864e5 : 0;
  const days = Math.min(30, Math.max(3, Math.ceil((away || 0) + 0.25)));
  const out: ThreadSummary[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 25; page++) {
    const r = await hub.gmail.listThreads!({ q: `newer_than:${days}d ${q}`, max: 40, pageToken });
    out.push(...r.threads);
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

/** Which job a message is about: a sure match, or the candidates when it isn't sure. */
export async function matchJob(hub: Hub, m: Message): Promise<{ jobNumber?: number; candidates: { jobNumber: number; name: string }[] }> {
  const text = `${m.subject}\n${m.body}`;
  const open = new Map(hub.jobs.active().map((j) => [j.jobNumber, j]));
  // 1. A job number written in the email ("#3226", "job 3226", "3226 - Augustine").
  // (A bare number at the start of a line only counts as "3226 - Augustine": "6924 Sierra Meadows Dr" is an address.)
  // Several different ones ("estimates for #3226 and #3212"): Hunter picks.
  // (What the sender wrote comes first: another job's number in the earlier emails quoted below it doesn't count.)
  const numbers = (s: string) => [...new Set([...s.matchAll(/(?:#|\bjob\s*#?\s*)(\d{4})\b|^(\d{4})\s*[-–—]\s*[A-Za-z]/gim)].map((x) => Number(x[1] ?? x[2])))].filter((n) => open.has(n));
  const fresh = numbers(`${m.subject}\n${stripQuoted(m.body)}`);
  const named = fresh.length ? fresh : numbers(text);
  if (named.length === 1) return { jobNumber: named[0], candidates: [] };
  if (named.length > 1) return { candidates: named.map((n) => ({ jobNumber: n, name: open.get(n)!.name })) };
  // 2. A claim number on exactly one job.
  const norm = (s: string) => s.replace(/[\s-]/g, "").toLowerCase();
  const t = norm(text);
  const byClaim = [...open.values()].filter((j) => j.claimNumber && norm(j.claimNumber).length >= 6 && t.includes(norm(j.claimNumber)));
  if (byClaim.length === 1) return { jobNumber: byClaim[0].jobNumber, candidates: [] };
  // 3. Homebase's own guess from addresses and streets: sure only when it names exactly one open job.
  const addresses = [m.from, ...m.to, ...m.cc].map(addr).filter((a) => a && !a.endsWith("@forefrontteam.com"));
  const streets = [...text.matchAll(/\b\d{2,6}\s+(?:[NSEW]\.?\s+)?[A-Z][a-z]+(?:\s[A-Z][a-z]+)?\s(?:St|Street|Ave|Avenue|Ct|Court|Dr|Drive|Rd|Road|Ln|Lane|Way|Blvd|Cir|Circle|Pl|Place|Pkwy|Trl|Ter)\b/g)].map((x) => x[0]).slice(0, 10);
  const sug = ((await hub.homebase.suggestJobs?.({ addresses, streets }).catch(() => [])) ?? []).filter((j) => open.has(j.jobNumber));
  const candidates = sug.map((j) => ({ jobNumber: j.jobNumber, name: j.name }));
  if (candidates.length === 1) return { jobNumber: candidates[0].jobNumber, candidates: [] };
  // 4. The sender is the customer or adjuster on exactly one job folder.
  const from = addr(m.from);
  const byPerson = [...open.values()].filter((j) => [j.customer.email, j.adjuster.email].map((e) => e.toLowerCase()).includes(from));
  if (byPerson.length === 1) return { jobNumber: byPerson[0].jobNumber, candidates: [] };
  return { candidates: candidates.length ? candidates : byPerson.map((j) => ({ jobNumber: j.jobNumber, name: j.name })) };
}

/**
 * A copy Keystone (or Hunter) forwarded to a job's office+<job#> address just to log it in Homebase: one message,
 * sent only to that address. Those are record-keeping, not conversations, so the Sent list leaves them out.
 * A real email that only BCCs the office address still shows (its To line is a person).
 */
export function isHomebaseLog(t: { to?: string; cc?: string; messageCount: number }): boolean {
  return t.messageCount === 1 && isLogCopy(t);
}

/** One message sent only to office+<job#> addresses (no Cc): a copy for Homebase's log, not a real email. */
export function isLogCopy(m: { to?: string; cc?: string }): boolean {
  const to = (m.to ?? "").match(/[\w.+-]+@[\w.-]+/g) ?? [];
  return to.length > 0 && to.every((a) => /^office\+\d+@/i.test(a)) && !(m.cc ?? "").trim();
}

/** Forwards one message to the job's office+ address with its attachments, and keeps the attachments in the folder. */
export async function fileMessage(hub: Hub, threadId: string, messageId: string, jobNumber: number): Promise<string[]> {
  if (!hub.gmail.send) throw new Error("This Gmail connection can't forward.");
  const t = await hub.gmail.getThread(threadId);
  const m = t.messages.find((x) => x.id === messageId);
  if (!m) throw new Error("That email isn't in the thread any more.");
  const dir = hub.jobs.path(jobNumber, "email", "attachments", safeFileName(`${m.date.slice(0, 10)} ${m.subject.replace(/[<>:"/\\|?*]/g, "").slice(0, 60)} (${m.id.slice(-6)})`, "email"));
  // (Its own folder: a second email the same day with the same subject has pictures by the same names.)
  const files: string[] = [];
  if (m.attachments.length && hub.gmail.attachment) {
    mkdirSync(dir, { recursive: true });
    const names = uniqueNames(m.attachments.map((a) => safeFileName(a.filename)));
    for (const [i, a] of m.attachments.entries()) {
      const f = path.join(dir, names[i]);
      if (!existsSync(f)) writeFileSync(f, await hub.gmail.attachment(m.id, a.id));
      files.push(f);
    }
  }
  // Gmail's own forward block: Homebase files a forward under the original sender and date.
  const head = ["---------- Forwarded message ---------", `From: ${m.from}`, `Date: ${new Date(m.date).toUTCString()}`, `Subject: ${m.subject}`, `To: ${m.to.join(", ")}`];
  if (m.cc.length) head.push(`Cc: ${m.cc.join(", ")}`);
  const body = `${head.join("\n")}\n\n${m.body}`;
  await hub.gmail.send({ to: [intakeAddress(jobNumber)], bcc: [], subject: `Fwd: ${m.subject}`, body, attachments: files });
  const label = await hub.gmail.ensureLabel?.(FILED_LABEL).catch(() => undefined);
  if (label) await hub.gmail.modifyThread?.(threadId, { add: [label] }).catch(() => {});
  change(hub, (s) => {
    s.filed[messageId] = { jobNumber, at: new Date().toISOString() };
    s.unfiled = s.unfiled.filter((u) => u.messageId !== messageId);
    if (s.failed) delete s.failed[messageId];
  });
  if (hub.jobs.exists(jobNumber)) hub.jobs.log(jobNumber, `Filed email from ${m.from}: ${m.subject}${files.length ? ` (${files.length} attachment${files.length === 1 ? "" : "s"})` : ""}`);
  return files;
}

/** Tries at filing one email before it's handed to Hunter instead. */
const FILE_TRIES = 3;

/**
 * Looks at incoming mail since the last complete look and files what it can. Run by the background sync. An email
 * that can't be filed never holds up the others: it's tried again at the next checks, then listed to file by hand
 * (`stuck` names the ones listed this time).
 */
export async function autoFile(hub: Hub): Promise<{ filed: { jobNumber: number; subject: string }[]; unfiled: number; stuck: { subject: string; why: string }[] }> {
  const out = { filed: [] as { jobNumber: number; subject: string }[], unfiled: 0, stuck: [] as { subject: string; why: string }[] };
  if (hub.gmail.kind !== "google" || !hub.gmail.listThreads || !(hub.gmail.fullAccess?.() ?? false)) return out;
  const started = new Date().toISOString();
  // Start from when auto-filing was first switched on, so old mail isn't forwarded in bulk.
  if (!inboxState(hub).since) change(hub, (s) => { s.since ??= started; });
  const { since, lastChecked, unfiled: listed } = inboxState(hub);
  // Emails listed before the list showed what they say: read their start once so they can be filed at a glance.
  for (const old of listed.filter((x) => x.snippet === undefined).slice(0, 25)) {
    const m = (await hub.gmail.getThread(old.threadId).catch(() => null))?.messages.find((x) => x.id === old.messageId);
    change(hub, (s) => {
      const u = s.unfiled.find((x) => x.messageId === old.messageId);
      if (!u) return;
      u.snippet = m ? emailSnippet(m.body) : "";
      u.files = m ? (m.attachments ?? []).map((a) => a.filename).filter(Boolean).slice(0, 6) : [];
    });
  }
  const me = hub.cfg.gmail.address.toLowerCase();
  const list = (m: Message, threadId: string, candidates: Unfiled["candidates"], why?: string) => change(hub, (s) => {
    // Hunter may have dealt with it while this was running.
    if (s.filed[m.id] || s.unfiled.some((u) => u.messageId === m.id)) return;
    s.unfiled.push({ messageId: m.id, threadId, from: m.from, subject: m.subject, at: m.date, snippet: emailSnippet(m.body), files: (m.attachments ?? []).map((a) => a.filename).filter(Boolean).slice(0, 6), candidates: candidates.slice(0, 4), ...(why ? { why } : {}) });
    if (s.failed) delete s.failed[m.id];
  });
  let complete = true;
  for (const th of await threadsSince(hub, "-from:me -in:sent -in:chats", lastChecked)) {
    const t = await hub.gmail.getThread(th.id, th.historyId).catch(() => null);
    if (!t) complete = false; // couldn't be read: the next look still covers it
    if (t) noteMessages(hub, t.messages);
    for (const m of t?.messages ?? []) {
      const s = inboxState(hub);
      if (s.filed[m.id] || s.unfiled.some((u) => u.messageId === m.id)) continue;
      if (new Date(m.date) < new Date(since!)) continue;
      if (addr(m.from) === me || isAutomated(m.from, "", m.subject)) continue;
      if ([...m.to, ...m.cc].some((a) => /office\+\d+@forefrontteam\.com/i.test(a))) {
        change(hub, (x) => { x.filed[m.id] = { jobNumber: Number([...m.to, ...m.cc].join(" ").match(/office\+(\d+)@/i)?.[1] ?? 0), at: new Date().toISOString() }; });
        continue; // Homebase already has it
      }
      let match: Awaited<ReturnType<typeof matchJob>> = { candidates: [] };
      try {
        match = await matchJob(hub, m);
        if (match.jobNumber) {
          // (Filed or dismissed by hand while the job was being looked up.)
          if (inboxState(hub).filed[m.id]) continue;
          await fileMessage(hub, th.id, m.id, match.jobNumber);
          out.filed.push({ jobNumber: match.jobNumber, subject: m.subject });
        } else if (match.candidates.length) list(m, th.id, match.candidates);
      } catch (e) {
        const why = (e as Error).message;
        console.error(`auto-file "${m.subject}":`, why);
        let tries = 0;
        change(hub, (x) => { x.failed = { ...x.failed, [m.id]: (tries = (x.failed?.[m.id] ?? 0) + 1) }; });
        if (tries < FILE_TRIES) { complete = false; continue; }
        const n = match.jobNumber;
        list(m, th.id, n ? [{ jobNumber: n, name: hub.jobs.exists(n) ? hub.jobs.get(n).name : `#${n}` }] : match.candidates, `Couldn't be filed on its own: ${why}`);
        out.stuck.push({ subject: m.subject, why });
      }
    }
  }
  if (complete) change(hub, (s) => { s.lastChecked = started; });
  out.unfiled = inboxState(hub).unfiled.length;
  return out;
}

export function dismissUnfiled(hub: Hub, messageId: string) {
  change(hub, (s) => {
    s.unfiled = s.unfiled.filter((u) => u.messageId !== messageId);
    s.filed[messageId] = { jobNumber: 0, at: new Date().toISOString() };
  });
}
