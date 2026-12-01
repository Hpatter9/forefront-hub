import { describe, expect, it } from "vitest";
import { eventJob, isWalk, readCalendar } from "../src/workflows/calendarJobs.js";
import { dismiss, itemKey, notDismissed } from "../src/workflows/dismissed.js";
import { dashboardItems, reminders } from "../src/workflows/reminders.js";
import { obviousNoReply } from "../src/workflows/replyCheck.js";
import { testHub } from "./helpers.js";

const iso = (days: number, h = 9) => { const d = new Date(Date.now() + days * 864e5); d.setHours(h, 0, 0, 0); return d.toISOString(); };

describe("the calendar tells Keystone what's done", () => {
  it("matches events to jobs by number, street or name", () => {
    const { hub } = testHub();
    hub.jobs.upsert(7001, { name: "McCandless", address: "19 Foxtail Cir, Cherry Hills, CO" });
    hub.jobs.upsert(7002, { name: "Ross", address: "6654 S Webster St, Littleton, CO" });
    const jobs = hub.jobs.active();
    expect(eventJob({ title: "Walk #7002" }, jobs)).toBe(7002);
    expect(eventJob({ title: "Scope walk", location: "19 Foxtail Circle, Cherry Hills Village" }, jobs)).toBe(7001);
    expect(eventJob({ title: "Inspection - Ross" }, jobs)).toBe(7002);
    expect(eventJob({ title: "Lunch with Kari" }, jobs)).toBeNull();
    expect(isWalk("Scope walk McCandless")).toBe(true);
    expect(isWalk("Walkthrough w/ adjuster")).toBe(true);
    expect(isWalk("Send estimate")).toBe(false);
  });

  it("a walk that happened clears 'set up the walk' and asks to move the stage; a booked one isn't a to-do", async () => {
    const { hub } = testHub();
    hub.jobs.upsert(7001, { name: "Walked", stage: "Lead", stageSince: iso(-10), address: "10 Elm St, Denver, CO" });
    hub.jobs.upsert(7002, { name: "Booked", stage: "Lead", stageSince: iso(-10), address: "20 Oak St, Denver, CO" });
    hub.jobs.upsert(7003, { name: "Nothing", stage: "Lead", stageSince: iso(-10), address: "30 Ash St, Denver, CO" });
    hub.calendar.connected = () => true;
    hub.calendar.calendars = async () => [{ id: "primary", name: "Me", primary: true } as any];
    hub.calendar.events = async () => [
      { id: "a", calendarId: "primary", title: "Scope walk - Walked", start: iso(-2, 9), end: iso(-2, 10), allDay: false, location: "10 Elm St, Denver" },
      { id: "b", calendarId: "primary", title: "Scope walk", start: iso(2, 10), end: iso(2, 11), allDay: false, location: "20 Oak Street, Denver" },
    ];
    expect(await readCalendar(hub)).toBe(2);
    expect(hub.jobs.get(7001).calendar.walkedAt).toBe(iso(-2, 10));
    expect(hub.jobs.get(7001).log.at(-1)!.what).toMatch(/^Walked: Scope walk - Walked \(/);
    expect(hub.jobs.get(7002).calendar.nextTitle).toBe("Scope walk");
    const r = reminders(hub);
    expect(r.filter((x) => x.kind === "walk").map((x) => x.jobNumber)).toEqual([7003]);
    expect(r.find((x) => x.kind === "fix" && x.jobNumber === 7001)).toMatchObject({ toStage: "Estimating" });
    expect(await readCalendar(hub)).toBe(0); // nothing new: nothing rewritten, no second log line
  });
});

describe("only what needs Hunter", () => {
  it("knows a thank-you or a notice needs no answer", () => {
    expect(obviousNoReply({ from: "Dana <dana@example.com>", subject: "Re: tile", snippet: "Thanks so much!" })).toBe("just a thank-you or an okay");
    expect(obviousNoReply({ from: "Dana <dana@example.com>", subject: "Re: tile", snippet: "Sounds good. Can you come Tuesday?" })).toBeNull();
    expect(obviousNoReply({ from: "DocuSign <dse@docusign.net>", subject: "Completed", snippet: "" })).toBe("an automated notice");
    expect(obviousNoReply({ from: "a@b.com", subject: "Automatic reply: out today", snippet: "" })).toBe("an automatic message");
  });

  it("leaves 'not touched' and Homebase-card items off the dashboard, and anything taken off with ✕", () => {
    const { hub } = testHub();
    const base = { name: "X", stage: "Estimating", step: "", detail: "", days: 2 };
    const list = [
      { ...base, kind: "stale", jobNumber: 1, title: "Last: note" },
      { ...base, kind: "log", jobNumber: 2, title: "Send-off went out" },
      { ...base, kind: "estimate", jobNumber: 3, title: "Estimating: write the estimate" },
      { ...base, kind: "reply", jobNumber: 4, title: "Tile question" },
    ] as any[];
    expect(dashboardItems(list).map((x) => x.jobNumber)).toEqual([3, 4]);
    dismiss(hub, itemKey(list[3]));
    expect(notDismissed(hub, dashboardItems(list)).map((x) => x.jobNumber)).toEqual([3]);
    // A new email on that job is a new item: it shows.
    expect(notDismissed(hub, [{ ...list[3], title: "Another question" }])).toHaveLength(1);
    dismiss(hub, itemKey(list[3]), true);
    expect(notDismissed(hub, dashboardItems(list))).toHaveLength(2);
  });
});
