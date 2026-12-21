import { emailOf } from "../connectors/gmail/mime.js";
import type { Message } from "../connectors/gmail/types.js";
import type { Hub } from "../hub.js";
import { allSigns, belongsToJob, jobMailQuery } from "./jobMail.js";
import { reminders, stepFor } from "./reminders.js";
import { jobTexts } from "./texts.js";
import { jobWalks } from "./walks.js";

/**
 * A job's whole conversation, in order: every email in the Gmail threads that belong to the job, the texts with its
 * people, calls logged in Homebase and walk recordings. The Gmail tab's "By job" view shows it as one back-and-forth.
 * Each email keeps what a proper reply needs (its thread, Message-ID and References), so answering from here stays
 * in the same thread for everyone on it.
 */
export interface ConvItem {
  kind: "email" | "text" | "call" | "walk";
  id: string;
  at: string;
  fromMe: boolean;
  /** Who it's from (or, for mine, who it went to). */
  who: string;
  body: string;
  // email only
  subject?: string;
  threadId?: string;
  from?: string;
  /** Where the sender wants answers to go, when it isn't the From address. */
  replyTo?: string;
  to?: string[];
  cc?: string[];
  messageIdHeader?: string;
  references?: string;
  attachments?: string[];
  draft?: boolean;
  unread?: boolean;
  /** The full text when `body` was cut down to the new part. */
  full?: string;
  /** Even `full` stops short: the rest is in the thread. */
  cut?: boolean;
}

/**
 * A thread as the AI reads it: every message whole, newest first in priority, in parts when it's long. Nothing is
 * stripped as "quoted": adjusters answer inline inside the quoted email ("responses below, highlighted"), so the
 * quoted part can be the answer. A message too long for one read says how much is left and how to get it
 * (call again with its messageId and offset).
 */
export const THREAD_BUDGET = 80_000;
export const MESSAGE_PART = 30_000;
export function threadForAi(th: { id: string; messages: Message[] }, o: { messageId?: string; offset?: number } = {}) {
  const shape = (m: Message, from: number, room: number) => {
    const text = m.body.replace(/\r/g, "");
    const part = text.slice(from, from + room);
    const left = text.length - from - part.length;
    return {
      messageId: m.id, from: m.from, ...(m.replyTo ? { replyTo: m.replyTo } : {}), to: m.to, cc: m.cc, date: m.date, subject: m.subject,
      ...(m.labelIds?.includes("DRAFT") ? { draft: true } : {}),
      attachments: m.attachments.map((a) => a.filename),
      ...(from ? { startsAt: from } : {}),
      body: part,
      ...(left > 0 ? { more: `${left} more characters: call gmail_read_thread again with messageId "${m.id}" and offset ${from + part.length}` } : {}),
    };
  };
  if (o.messageId) {
    const m = th.messages.find((x) => x.id === o.messageId);
    if (!m) throw new Error(`No message ${o.messageId} in thread ${th.id}.`);
    return { threadId: th.id, message: shape(m, Math.max(0, o.offset ?? 0), MESSAGE_PART) };
  }
  // The newest messages get their room first; older ones share what's left (at least a start of each).
  let budget = THREAD_BUDGET;
  const out: ReturnType<typeof shape>[] = new Array(th.messages.length);
  for (let i = th.messages.length - 1; i >= 0; i--) {
    const room = Math.max(1_500, Math.min(MESSAGE_PART, budget));
    out[i] = shape(th.messages[i], 0, room);
    budget -= out[i].body.length;
  }
  return { threadId: th.id, messageCount: th.messages.length, messages: out };
}

/** The new part of an email: without the quoted earlier messages underneath. */
export function stripQuoted(body: string): string {
  const lines = body.replace(/\r/g, "").split("\n");
  const cut = lines.findIndex((l, i) => /^On .{6,120}wrote:\s*$/.test(l.trim()) || /^-{2,}\s*(Original|Forwarded) Message\s*-{2,}/i.test(l.trim()) || (/^From:\s/.test(l) && /^(Sent|Date):\s/.test(lines[i + 1] ?? "")) || (/^>/.test(l) && lines.slice(i, i + 3).every((x) => /^>/.test(x) || !x.trim())));
  const kept = (cut >= 0 ? lines.slice(0, cut) : lines).join("\n").trim();
  return kept || body.trim();
}

const addr = emailOf;
const nameOf = (s: string) => s.replace(/<.*>/, "").replace(/"/g, "").trim() || addr(s);

/** The most of one email the By job view shows; Open thread has it all. */
const FULL_MAX = 20_000;

/** The Gmail threads that belong to a job (jobMail.ts decides: an address shared with other jobs isn't enough), newest first. */
export async function jobThreads(hub: Hub, n: number): Promise<{ id: string; messages: Message[] }[]> {
  const all = allSigns(hub);
  let candidates: { id: string; messages: Message[] }[] = [];
  if (hub.gmail.kind === "google") {
    const q = jobMailQuery(all, n);
    if (!q) return [];
    const found = await hub.gmail.search(`(${q}) newer_than:120d`, 15).catch(() => []);
    for (const t of found) candidates.push(await hub.gmail.getThread(t.id).catch(() => ({ id: t.id, messages: [] as Message[] })));
  } else {
    // The test inbox: look through all of it.
    const list = (await hub.gmail.listThreads?.({}).catch(() => ({ threads: [] })))?.threads ?? [];
    for (const t of list) {
      const th = await hub.gmail.getThread(t.id).catch(() => null);
      if (th) candidates.push(th);
    }
  }
  return candidates.filter((th) => {
    const text = th.messages.map((m) => `${m.subject}\n${m.body}\n${m.to.join(" ")} ${m.cc.join(" ")} ${(m.bcc ?? []).join(" ")}`).join("\n");
    const people = th.messages.flatMap((m) => [m.from, ...m.to, ...m.cc]);
    return belongsToJob(all, n, text, people).belongs;
  });
}

export async function jobConversation(hub: Hub, n: number): Promise<{ items: ConvItem[]; replyTo: ConvItem | null }> {
  const me = hub.cfg.gmail.address.toLowerCase();
  const items: ConvItem[] = [];
  const seen = new Set<string>();
  for (const th of await jobThreads(hub, n)) {
    for (const m of th.messages) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      const fromMe = addr(m.from) === me;
      // A copy forwarded to the job's office+ address only logs the email in Homebase: not part of the conversation.
      if (fromMe && m.to.length > 0 && !m.cc.length && m.to.every((a) => /^office\+\d+@/i.test(addr(a)))) continue;
      const whole = (m.body ?? "").trim();
      const body = stripQuoted(m.body ?? "").slice(0, 4000);
      items.push({
        kind: "email", id: m.id, threadId: th.id, at: (isNaN(Date.parse(m.date)) ? new Date() : new Date(m.date)).toISOString(), fromMe,
        who: fromMe ? `to ${m.to.map(nameOf).slice(0, 3).join(", ") || "?"}` : nameOf(m.from),
        subject: m.subject, from: m.from, replyTo: m.replyTo, to: m.to, cc: m.cc, body, full: body.length < whole.length ? whole.slice(0, FULL_MAX) : undefined, cut: whole.length > FULL_MAX || undefined,
        messageIdHeader: m.messageIdHeader, references: m.references, attachments: m.attachments.map((a) => a.filename),
        draft: m.labelIds?.includes("DRAFT") || undefined, unread: m.labelIds?.includes("UNREAD") || undefined,
      });
    }
  }
  for (const [i, t] of jobTexts(hub, n).entries()) items.push({ kind: "text", id: `text-${i}-${t.at}`, at: t.at, fromMe: t.fromMe, who: t.fromMe ? `to ${t.who}` : t.who, body: t.text });
  for (const a of (await hub.homebase.activity?.(n).catch(() => [])) ?? []) {
    if (!/call/i.test(a.type)) continue;
    items.push({ kind: "call", id: `call-${a.on}-${a.subject}`, at: new Date(a.on).toISOString(), fromMe: a.direction !== "Inbound", who: a.who || "", body: [a.subject, a.details].filter(Boolean).join(": ") });
  }
  for (const w of jobWalks(hub, n)) items.push({ kind: "walk", id: `walk-${w.file}`, at: w.at, fromMe: true, who: "Scope walk recording", body: w.summary });
  items.sort((a, b) => a.at.localeCompare(b.at));
  // What "reply" answers: the newest email from someone else (not a draft, not mine).
  const replyTo = [...items].reverse().find((x) => x.kind === "email" && !x.fromMe && !x.draft) ?? null;
  return { items: items.slice(-120), replyTo };
}

/** The job list for the By job view: who's waiting on a reply first, then the most recently active. */
export function mailJobs(hub: Hub): { jobNumber: number; name: string; stage: string; address: string; waiting: boolean; lastAt: string; last: string; quietDays: number | null; step: string; people: string }[] {
  const rem = reminders(hub);
  return hub.jobs
    .active()
    .filter((j) => !["Payment Received", "Closed Lost", "Invoiced"].includes(j.stage))
    .map((j) => {
      const lastAt = [j.pulse.lastTouchAt, j.texts.lastAt].filter(Boolean).sort().at(-1) ?? "";
      return {
        jobNumber: j.jobNumber, name: j.name, stage: j.stage, address: j.address.split(",")[0],
        waiting: rem.some((r) => r.jobNumber === j.jobNumber && r.kind === "reply"),
        lastAt, last: j.texts.lastAt && j.texts.lastAt === lastAt ? j.texts.last : j.pulse.lastTouch,
        quietDays: lastAt ? Math.floor((Date.now() - Date.parse(lastAt)) / 864e5) : null,
        step: stepFor(j.stage),
        // For the search box: everyone and everything the job goes by.
        people: [j.customer.name, j.customer.attention, j.customer.company, j.customer.email, j.adjuster.name, j.adjuster.email, j.occupant?.name ?? "", j.carrier, j.claimNumber, j.address].filter(Boolean).join(" "),
      };
    })
    .sort((a, b) => Number(b.waiting) - Number(a.waiting) || (b.lastAt || "").localeCompare(a.lastAt || ""));
}

/**
 * The References header for a reply: the chain the original carried, plus the original itself. Mail programs use it
 * (with In-Reply-To) to keep a reply in the same conversation.
 */
export function replyReferences(original: { messageIdHeader?: string; references?: string }): string {
  const ids = `${original.references ?? ""} ${original.messageIdHeader ?? ""}`.match(/<[^<>\s]+>/g) ?? [];
  return [...new Set(ids)].slice(-20).join(" ");
}

/** "Re: " once, however many times the subject already has it. */
export const replySubject = (subject: string) => `Re: ${subject.replace(/^(\s*(re|aw|sv)\s*:\s*)+/i, "").trim()}`;
