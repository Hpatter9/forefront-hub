import type { CalEvent } from "../connectors/calendar/index.js";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { myEvents } from "./myEvents.js";

/**
 * What Hunter's calendar says about his jobs, so the dashboard and the brief stop asking for what's already done or
 * booked. Each event of his (the last 60 days and the next 45) is matched to a job (its #number, the job's street in
 * the location or title, or the job's name in the title), and per job Keystone keeps:
 *  - walkedAt: the newest walk / site visit that has already happened ("Scope walk", "Walkthrough", "Inspection",
 *    "Measure", "Site visit", "FDA"...). A job that's been walked doesn't get "set up the scope walk" any more.
 *  - lastVisitAt: the newest event for the job that has happened (counts as being in touch).
 *  - nextAt / nextTitle: the next event booked for the job ("Walk booked Thu 10am" instead of a to-do).
 * A walk is written in the job's log once ("Walked: Scope walk Forbes (Dec 1, from your calendar)").
 */
const WALK = /\b(walk|walks|walkthrough|walk-?through|scope|inspect|inspection|measure|measurements?|site visit|fda|look at)\b/i;

/** The job an event is about, or null. */
export function eventJob(e: Pick<CalEvent, "title" | "location" | "description" | "jobNumber">, jobs: Job[]): number | null {
  if (e.jobNumber && jobs.some((j) => j.jobNumber === e.jobNumber)) return e.jobNumber;
  const text = `${e.title} ${e.location ?? ""} ${e.description ?? ""}`.toLowerCase();
  const num = text.match(/#(\d{4})\b/)?.[1];
  if (num && jobs.some((j) => j.jobNumber === Number(num))) return Number(num);
  // The job's street ("5925 E Evans"): house number and the first word of the street name.
  const byStreet = jobs.filter((j) => {
    const m = j.address.match(/^\s*(\d+)\s+(?:[NSEW]\.?\s+)?([A-Za-z]{3,})/);
    return m && new RegExp(`\\b${m[1]}\\s+(?:[nsew]\\.?\\s+)?${m[2].toLowerCase()}\\b`).test(text);
  });
  if (byStreet.length === 1) return byStreet[0].jobNumber;
  // The job's name in the title ("Scope walk - McCandless"), when only one open job has it.
  const title = e.title.toLowerCase();
  const byName = jobs.filter((j) => j.name.length >= 4 && new RegExp(`\\b${j.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(title));
  return byName.length === 1 ? byName[0].jobNumber : null;
}

export const isWalk = (title: string) => WALK.test(title);

/** Reads the calendar and updates each job's calendar facts. Returns how many jobs changed. */
export async function readCalendar(hub: Hub, now = Date.now()): Promise<number> {
  if (!hub.calendar.connected()) return 0;
  const jobs = hub.jobs.active();
  const events = await myEvents(hub, { start: new Date(now - 60 * 864e5).toISOString(), end: new Date(now + 45 * 864e5).toISOString() }).catch(() => [] as CalEvent[]);
  const per = new Map<number, { walkedAt: string; walkTitle: string; lastVisitAt: string; nextAt: string; nextTitle: string }>();
  for (const e of events) {
    const n = eventJob(e, jobs);
    if (!n) continue;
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
    // A walk stays known even once it's older than the window read.
    const walkedAt = f.walkedAt || was.walkedAt;
    const next = { walkedAt, lastVisitAt: f.lastVisitAt > was.lastVisitAt ? f.lastVisitAt : was.lastVisitAt, nextAt: f.nextAt, nextTitle: f.nextTitle };
    if (JSON.stringify(next) === JSON.stringify({ walkedAt: was.walkedAt, lastVisitAt: was.lastVisitAt, nextAt: was.nextAt, nextTitle: was.nextTitle })) continue;
    hub.jobs.upsert(j.jobNumber, { calendar: { ...next, checkedAt: new Date(now).toISOString() } });
    if (f.walkedAt && f.walkedAt !== was.walkedAt) {
      const day = new Date(f.walkedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" });
      hub.jobs.log(j.jobNumber, `Walked: ${f.walkTitle} (${day}, from your calendar)`);
    }
    changed++;
  }
  return changed;
}
