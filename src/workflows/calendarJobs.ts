import type { CalEvent } from "../connectors/calendar/index.js";
import type { Job } from "../core/job.js";
import { onStreet, streetKey } from "../core/street.js";
import type { Hub } from "../hub.js";
import { myCalendarIds, myEvents } from "./myEvents.js";

/**
 * What Hunter's calendar says about his jobs, so the dashboard and the brief stop asking for what's already done or
 * booked. Each event of his (the last 60 days and the next 45) is matched to a job (its #number, the job's street in
 * the location or title, or the job's name in the title), and per job Keystone keeps:
 *  - walkedAt: the newest walk / site visit that has already happened ("Scope walk", "Walkthrough", "Inspection",
 *    "Measure", "Site visit", "FDA"...). A job that's been walked doesn't get "set up the scope walk" any more.
 *  - lastVisitAt: the newest event for the job that has happened (counts as being in touch).
 *  - nextAt / nextTitle: the next event booked for the job ("Walk booked Thu 10am" instead of a to-do).
 * A walk that's moved or cancelled is taken back; a calendar read that fails changes nothing.
 * A walk is written in the job's log once ("Walked: Scope walk Forbes (Dec 1, from your calendar)").
 */
const WALK = /\b(walk|walks|walkthrough|walk-?through|inspect|inspection|measure|measurements?|site visit|fda|look at)\b/i;

/** The job an event is about, or null. */
export function eventJob(e: Pick<CalEvent, "title" | "location" | "description" | "jobNumber">, jobs: Job[]): number | null {
  if (e.jobNumber && jobs.some((j) => j.jobNumber === e.jobNumber)) return e.jobNumber;
  const text = `${e.title} ${e.location ?? ""} ${e.description ?? ""}`.toLowerCase();
  const num = text.match(/#(\d{4})\b/)?.[1];
  if (num && jobs.some((j) => j.jobNumber === Number(num))) return Number(num);
  // The job's street ("5925 E Evans"): house number and the first word of the street name.
  const byStreet = jobs.filter((j) => {
    const k = streetKey(j.address);
    return !!k && onStreet(text, k);
  });
  if (byStreet.length === 1) return byStreet[0].jobNumber;
  // The job's name in the title ("Scope walk - McCandless"), when only one open job has it.
  const title = e.title.toLowerCase();
  const byName = jobs.filter((j) => j.name.length >= 4 && new RegExp(`\\b${j.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(title));
  return byName.length === 1 ? byName[0].jobNumber : null;
}

/** Desk work about a job ("Call McCandless re scope", "Review the inspection report") isn't a visit to it. */
const NOT_A_VISIT = /^\s*(call|phone|review|e-?mail|text|send|write)\b|\b(phone|call) (with|w\/|to|re|about)(?=\W|$)/i;
/** "Scope McCandless", "Scope - 19 Foxtail": the visit itself. "Scope due", "Scope review" are desk work. */
const SCOPE = /^\s*scope\b(?!.*\b(due|review|revisions?|revised?|call|meeting|email|changes?|questions?|draft)\b)/i;
export const isWalk = (title: string) => (WALK.test(title) || SCOPE.test(title)) && !NOT_A_VISIT.test(title);

/** Reads the calendar and updates each job's calendar facts. Returns how many jobs changed. */
export async function readCalendar(hub: Hub, now = Date.now()): Promise<number> {
  if (!hub.calendar.connected()) return 0;
  const jobs = hub.jobs.active();
  // A read that failed says nothing about what's booked: every job keeps what it had until a read works. With only
  // someone else's calendar missing, what was found still counts but nothing is taken back.
  const windowStart = new Date(now - 60 * 864e5).toISOString();
  const failed: string[] = [];
  let events: CalEvent[];
  try {
    events = await myEvents(hub, { start: windowStart, end: new Date(now + 45 * 864e5).toISOString(), failed });
    const mine = failed.length ? await myCalendarIds(hub) : null;
    if (mine && failed.some((id) => mine.has(id))) return 0;
  } catch { return 0; }
  // What's still on the calendar, by when it ended: a visit already on a job stays even when the event no longer says
  // which job (a second job with that name came in since).
  const past = new Set<string>(), pastWalks = new Set<string>();
  const per = new Map<number, { walkedAt: string; walkTitle: string; lastVisitAt: string; nextAt: string; nextTitle: string }>();
  for (const e of events) {
    const n = eventJob(e, jobs);
    if (!n) {
      const end = new Date(e.allDay ? `${e.end}T00:00:00` : e.end).toISOString();
      past.add(end);
      if (isWalk(e.title)) pastWalks.add(end);
      continue;
    }
    const f = per.get(n) ?? { walkedAt: "", walkTitle: "", lastVisitAt: "", nextAt: "", nextTitle: "" };
    const startAt = new Date(e.allDay ? `${e.start}T12:00:00` : e.start).toISOString();
    const endAt = new Date(e.allDay ? `${e.end}T00:00:00` : e.end).toISOString();
    if (Date.parse(endAt) <= now) {
      if (endAt > f.lastVisitAt) f.lastVisitAt = endAt;
      if (isWalk(e.title) && endAt > f.walkedAt) { f.walkedAt = endAt; f.walkTitle = e.title; }
    } else if (!f.nextAt || startAt < f.nextAt) {
      f.nextAt = startAt; f.nextTitle = e.title;
    }
    per.set(n, f);
  }
  let changed = 0;
  for (const j of jobs) {
    const f = per.get(j.jobNumber) ?? { walkedAt: "", walkTitle: "", lastVisitAt: "", nextAt: "", nextTitle: "" };
    const was = j.calendar;
    // A walk stays known once it's older than the days read; within them the calendar decides, so one that was
    // moved or cancelled is taken back.
    const kept = (at: string, still: Set<string>) => (at && (at < windowStart || failed.length || still.has(at)) ? at : "");
    const newest = (a: string, b: string) => (a > b ? a : b);
    const walkedAt = newest(f.walkedAt, kept(was.walkedAt, pastWalks));
    const booked = !f.nextAt && failed.length ? was : f;
    const next = { walkedAt, lastVisitAt: newest(f.lastVisitAt, kept(was.lastVisitAt, past)), nextAt: booked.nextAt, nextTitle: booked.nextTitle };
    if (JSON.stringify(next) === JSON.stringify({ walkedAt: was.walkedAt, lastVisitAt: was.lastVisitAt, nextAt: was.nextAt, nextTitle: was.nextTitle })) continue;
    hub.jobs.upsert(j.jobNumber, { calendar: { ...next, checkedAt: new Date(now).toISOString() } });
    if (f.walkedAt && walkedAt === f.walkedAt && f.walkedAt !== was.walkedAt) {
      const day = new Date(f.walkedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" });
      hub.jobs.log(j.jobNumber, `Walked: ${f.walkTitle} (${day}, from your calendar)`);
    } else if (was.walkedAt && !walkedAt) hub.jobs.log(j.jobNumber, "Not walked after all: your calendar no longer shows that walk");
    changed++;
  }
  return changed;
}
