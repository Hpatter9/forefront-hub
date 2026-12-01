import type { Message } from "../connectors/gmail/types.js";
import type { Hub } from "../hub.js";
import { jobThreads } from "./conversation.js";
import { setAdjuster } from "./fields.js";
import { guessAdjuster } from "./reminders.js";

/**
 * "Adjuster missing in Homebase": the adjuster is nearly always on one of the job's email threads. This reads the
 * job's threads (and any email naming the claim number), picks the adjuster the same way the background check does
 * (writes about this claim, or from the carrier's or an adjusting firm's address), takes their phone from their own
 * signature, and offers to put them on the job in Homebase (a Yes/No card; nothing is written without it).
 */
export interface FoundAdjuster { name: string; email: string; phone: string; why: string }

const PHONE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?:\s*(?:x|ext\.?)\s*\d{1,5})?/g;
const addr = (s: string) => s.match(/[\w.+'-]+@[\w.-]+\.\w+/)?.[0]?.toLowerCase() ?? "";
const nameOf = (s: string) => s.replace(/<.*>/, "").replace(/"/g, "").trim();

/** The phone number someone signs with: the one most often in their own emails that nobody else's emails carry. */
export function signaturePhone(theirs: string[], others: string[]): string {
  const digits = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10})/, "").slice(0, 10);
  const elsewhere = new Set(others.flatMap((t) => (t.match(PHONE) ?? []).map(digits)));
  const count = new Map<string, number>();
  for (const t of theirs) for (const p of new Set((t.match(PHONE) ?? []).map(digits))) if (p.length === 10 && !elsewhere.has(p)) count.set(p, (count.get(p) ?? 0) + 1);
  const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return best ? `(${best.slice(0, 3)}) ${best.slice(3, 6)}-${best.slice(6)}` : "";
}

export async function findAdjuster(hub: Hub, n: number): Promise<FoundAdjuster | null> {
  const j = hub.jobs.get(n);
  const me = hub.cfg.gmail.address.toLowerCase();
  const threads: { id: string; messages: Message[] }[] = await jobThreads(hub, n).catch(() => []);
  if (hub.gmail.kind === "google" && j.claimNumber) {
    for (const t of await hub.gmail.search(`"${j.claimNumber}" newer_than:365d`, 10).catch(() => [])) {
      if (!threads.some((x) => x.id === t.id)) threads.push(await hub.gmail.getThread(t.id).catch(() => ({ id: t.id, messages: [] as Message[] })));
    }
  }
  const messages = threads.flatMap((t) => t.messages);
  const people = messages.flatMap((m) => [
    { addr: m.from, name: nameOf(m.from), text: `${m.subject} ${m.body.slice(0, 3000)}`, at: m.date },
    ...[...m.to, ...m.cc].map((t) => ({ addr: t, name: nameOf(t), text: `${m.subject} ${m.body.slice(0, 600)}`, at: m.date })),
  ]);
  // What Keystone worked out before (or already has on the job) comes first; otherwise read the threads now.
  const known = j.adjuster.email ? { name: j.adjuster.name, email: j.adjuster.email, why: "already on the job in Keystone" } : j.pulse.adjusterGuess;
  const guess = known ?? guessAdjuster(j, people, me);
  if (!guess) return null;
  const theirs = messages.filter((m) => addr(m.from) === guess.email.toLowerCase()).map((m) => m.body);
  const others = messages.filter((m) => addr(m.from) !== guess.email.toLowerCase()).map((m) => m.body);
  const named = messages.map((m) => [m.from, ...m.to, ...m.cc]).flat().find((a) => addr(a) === guess.email.toLowerCase() && nameOf(a) && !nameOf(a).includes("@"));
  return { name: guess.name || (named ? nameOf(named) : ""), email: guess.email, phone: j.adjuster.phone || signaturePhone(theirs, others), why: guess.why };
}

/** The dashboard's "Find in emails" button: find the adjuster and, on Yes, put them on the job in Homebase. */
export async function fixAdjuster(hub: Hub, n: number): Promise<string> {
  const a = await findAdjuster(hub, n);
  if (!a) {
    hub.say(`#${n}: no adjuster found in this job's emails. Add them in Homebase, or take the item off with ✕ if there isn't one.`);
    return "not found";
  }
  const words = (a.name || a.email.split("@")[0].replace(/[._]/g, " ")).trim().split(/\s+/);
  const first = words[0] ?? "", last = words.slice(1).join(" ") || "(adjuster)";
  const id = await setAdjuster(hub, n, 1, { first, last, email: a.email, phone: a.phone || undefined }, `Found in the job's emails: ${a.why}`);
  return id ? "added" : "declined";
}
