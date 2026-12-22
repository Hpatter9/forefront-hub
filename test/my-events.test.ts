import { describe, expect, it } from "vitest";
import { GoogleCalendar, type CalEvent } from "../src/connectors/calendar/index.js";
import { readCalendar } from "../src/workflows/calendarJobs.js";
import { myEvents } from "../src/workflows/myEvents.js";
import { reminders } from "../src/workflows/reminders.js";
import { testHub } from "./helpers.js";

const ev = (id: string, calendarId: string, myResponse?: string, start = "2026-11-10T15:00:00Z"): CalEvent => ({ id, calendarId, title: id, start, end: start, allDay: false, myResponse });

describe("my schedule", () => {
  it("keeps only my own calendar, drops everyone else's and what I declined", async () => {
    const { hub } = testHub();
    hub.calendar = {
      ...hub.calendar,
      calendars: async () => [{ id: "hunter@forefrontteam.com", name: "Hunter", color: "", primary: true, writable: true }, { id: "eric@forefrontteam.com", name: "Eric", color: "", primary: false, writable: false }],
      events: async () => [
        ev("My scope walk", "hunter@forefrontteam.com"),
        ev("Eric's walkthrough", "eric@forefrontteam.com"),
        ev("Eric's meeting I'm invited to", "eric@forefrontteam.com", "accepted", "2026-11-10T16:00:00Z"),
        ev("Team lunch I declined", "eric@forefrontteam.com", "declined"),
        ev("My meeting I declined", "hunter@forefrontteam.com", "declined"),
        ev("Recon wrap-up", "hunter@forefrontteam.com", "needsAction", "2026-11-10T17:00:00Z"),
        ev("Recon wrap-up", "eric@forefrontteam.com", "needsAction", "2026-11-10T17:00:00Z"),
      ],
    } as any;
    const mine = await myEvents(hub, { start: "2026-11-10T00:00:00Z", end: "2026-11-11T00:00:00Z" });
    expect(mine.map((e) => e.title)).toEqual(["My scope walk", "Recon wrap-up"]);
  });

  it("a coworker's walk with guests is never mine: Google's `self` guest is the calendar's owner", async () => {
    const { hub } = testHub();
    const g = new GoogleCalendar({ hasScope: () => true } as any) as any;
    const at = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
    const asked: string[] = [];
    const walk = { id: "w", summary: "FDA: Sample - 12 Test Ln - Denver - WTR", start: { dateTime: at(26) }, end: { dateTime: at(25) }, attendees: [{ email: "coworker@example.com", self: true, responseStatus: "accepted" }, { email: "pm@example.com", responseStatus: "accepted" }] };
    let onMine: any[] = [];
    g.api = {
      colors: { get: async () => ({ data: {} }) },
      calendarList: { list: async () => ({ data: { items: [{ id: "me@example.com", primary: true }, { id: "coworker@example.com" }] } }) },
      events: { list: async ({ calendarId }: any) => { asked.push(calendarId); return { data: { items: calendarId === "me@example.com" ? onMine : [walk] } }; } },
    };
    hub.calendar = g;
    hub.jobs.upsert(7101, { name: "Sample", stage: "Lead", stageSince: at(48), address: "12 Test Ln, Denver, CO" });

    // The Calendar tab still shows the coworker's event, without calling the coworker's answer mine.
    const all = await g.events({ start: at(48), end: at(0) });
    expect(all.map((e: CalEvent) => [e.calendarId, e.myResponse])).toEqual([["coworker@example.com", undefined]]);

    // A walk wrongly put on the job earlier comes off, and nothing says to move the stage.
    hub.jobs.upsert(7101, { calendar: { walkedAt: walk.end.dateTime, lastVisitAt: walk.end.dateTime } as any });
    asked.length = 0;
    await readCalendar(hub);
    expect(new Set(asked)).toEqual(new Set(["me@example.com"]));
    expect(hub.jobs.get(7101).calendar).toMatchObject({ walkedAt: "", lastVisitAt: "" });
    expect(reminders(hub).filter((r) => r.jobNumber === 7101 && r.kind === "fix")).toEqual([]);

    // The same walk on my own calendar does count.
    onMine = [{ ...walk, attendees: [{ email: "me@example.com", self: true, responseStatus: "accepted" }] }];
    await readCalendar(hub);
    expect(hub.jobs.get(7101).calendar.walkedAt).not.toBe("");
  });
});
