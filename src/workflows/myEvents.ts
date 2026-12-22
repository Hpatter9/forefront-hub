import type { CalEvent } from "../connectors/calendar/index.js";
import type { Hub } from "../hub.js";

/**
 * Hunter's own schedule: the events on HIS calendar, minus anything he declined. Nothing on anyone else's calendar
 * (a coworker's walks, the team calendar) counts, whoever is on its guest list: an invitation to Hunter is on his own
 * calendar too. Used for everything that tells Hunter what HE is doing or did, and for anything that moves a job: Ask,
 * the daily brief, the dashboard's Today card, walks done and booked, and matching recordings to jobs.
 */
export async function myCalendarIds(hub: Hub): Promise<Set<string>> {
  const cals = await hub.calendar.calendars().catch(() => []);
  return new Set(["primary", ...cals.filter((c) => c.primary).map((c) => c.id)]);
}

export const isMine = (e: CalEvent, mine: Set<string>): boolean => mine.has(e.calendarId) && e.myResponse !== "declined";

export async function myEvents(hub: Hub, o: { start: string; end: string; q?: string; failed?: string[] }): Promise<CalEvent[]> {
  const mine = await myCalendarIds(hub);
  // His calendar only: "primary" is Google's name for it when its own id isn't known.
  const events = await hub.calendar.events({ ...o, calendarIds: [[...mine].find((id) => id !== "primary") ?? "primary"] });
  const seen = new Set<string>();
  return events
    .filter((e) => isMine(e, mine))
    .filter((e) => {
      const k = `${e.title}|${e.start}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.start.localeCompare(b.start));
}
