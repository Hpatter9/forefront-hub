import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { pickProject, projectConflicts } from "../src/connectors/companycam/index.js";
import { GoogleCalendar } from "../src/connectors/calendar/index.js";
import { IphoneBackupTexts, MockTexts } from "../src/connectors/texts/index.js";
import { onStreet, streetKey } from "../src/core/street.js";
import { eventJob, isWalk, readCalendar } from "../src/workflows/calendarJobs.js";
import { coveringJobs } from "../src/workflows/covering.js";
import { dismiss, itemKey, notDismissed } from "../src/workflows/dismissed.js";
import { gameState } from "../src/workflows/game.js";
import { CARD_FILE, INDEX_FILE, jobCard, readPhoneInbox, writeJobCards } from "../src/workflows/jobCards.js";
import { allSigns, belongsToJob } from "../src/workflows/jobMail.js";
import { briefItems, dashboardItems, finishedNotSent, pulse, reminders, waitingOn } from "../src/workflows/reminders.js";
import { askAndApply, checkTasks, flaggedTasks, readKeep, type TaskVerdict } from "../src/workflows/taskCheck.js";
import { jobTexts, logTextDays, pendingTextDays, syncTexts, textNeedsNoAnswer } from "../src/workflows/texts.js";
import { testHub } from "./helpers.js";

const START = Date.now(); // one clock, so the same text keeps its time from one read to the next
const ago = (d: number) => new Date(START - d * 864e5).toISOString();
const person = (name: string, email = "", phone = "") => ({ name, email, phone, company: "", attention: "" });
const mail = (o: Partial<{ from: string; subject: string; at: string; email: string }> = {}) => ({ from: "Dana Forbes", subject: "Re: Estimate", at: ago(2), threadId: "t1", email: "dana@example.com", ...o });
const list = (hub: any) => notDismissed(hub, dashboardItems(reminders(hub)));

describe("taking a reply off the dashboard", () => {
  it("doesn't hide the next email in the same conversation, here or on the phone", () => {
    const { hub } = testHub();
    hub.jobs.upsert(6001, { name: "Forbes", stage: "Proposal Submitted", stageSince: ago(1), pulse: { waiting: mail() } as any });
    const r = list(hub).find((x) => x.kind === "reply")!;
    dismiss(hub, itemKey(r));
    expect(list(hub).some((x) => x.kind === "reply")).toBe(false);
    const card = jobCard(hub, hub.jobs.get(6001));
    expect(card.dismissed).toEqual([]);
    expect(card.repliesGoneAt).toBe(r.at);
    hub.jobs.upsert(6001, { pulse: { waiting: mail({ at: ago(0.1) }) } as any });
    expect(list(hub).filter((x) => x.kind === "reply")).toHaveLength(1);
  });
  it("a dismissal saved before the key had a time still hides what had come in by then, and nothing newer", () => {
    const { hub } = testHub();
    mkdirSync(hub.cfg.stateDir, { recursive: true });
    writeFileSync(path.join(hub.cfg.stateDir, "dismissed.json"), JSON.stringify({ "reply:6001:Re: Estimate": ago(1), "walk:6001:Lead: set up the scope walk": ago(1) }));
    const r = { kind: "reply" as const, jobNumber: 6001, title: "Re: Estimate" };
    expect(notDismissed(hub, [{ ...r, at: ago(2) }, { ...r, at: ago(0.5) }])).toHaveLength(1);
    expect(notDismissed(hub, [{ kind: "walk", jobNumber: 6001, title: "Lead: set up the scope walk" }])).toHaveLength(0);
  });
});

describe("only an answer clears what's waiting", () => {
  const setup = (over: { notes?: any[]; emails?: any[]; activity?: any[] }) => {
    const { hub } = testHub();
    hub.jobs.upsert(6001, { name: "Forbes", stage: "Estimating", stageSince: ago(1), customer: person("Dana Forbes", "dana@example.com") });
    const feed = (over.notes ?? []).map((n, i) => ({ id: String(i), authorId: null, replies: [], ...n }));
    hub.homebase.getJob = async () => ({ contacts: [], notes: feed.map((n) => ({ at: n.postedAt, body: `${n.author}: ${n.body}` })), noteFeed: feed }) as any;
    hub.homebase.emails = async () => [{ id: "1", direction: "in", from: "dana@example.com", fromName: "Dana Forbes", to: ["x"], sentAt: ago(1), subject: "Can you call me?" }, ...(over.emails ?? [])];
    hub.homebase.activity = async () => over.activity ?? [];
    return hub;
  };
  const waiting = async (over: Parameters<typeof setup>[0]) => { const hub = setup(over); const p = await pulse(hub, hub.jobs.get(6001)); return p.waiting?.subject ?? null; };
  const me = "Estimating hub — Hunter Patterson";

  it("a coworker's note or Keystone's text summary isn't one; Hunter's note is", async () => {
    expect(await waiting({ notes: [{ author: "Recon Desk — Shannon Hoag", body: "ordered dumpster", postedAt: ago(0.5) }] })).toBe("Can you call me?");
    expect(await waiting({ notes: [{ author: me, body: "Texts with Alex Adjuster (adjuster), Mon, Dec 14: Asked for photos.", postedAt: ago(0.5) }] })).toBe("Can you call me?");
    expect(await waiting({ notes: [{ author: me, body: "Called Dana back", postedAt: ago(0.5) }] })).toBeNull();
  });
  it("a coworker's email answers only the person it went to, and their call isn't Hunter's", async () => {
    const out = (to: string, from = "shannon@forefrontteam.com") => ({ id: "2", direction: "out", from, to: [to], sentAt: ago(0.5), subject: "x" });
    expect(await waiting({ emails: [out("vendor@example.com")] })).toBe("Can you call me?");
    expect(await waiting({ emails: [out("dana@example.com")] })).toBeNull();
    expect(await waiting({ activity: [{ id: "a", type: "Call", on: ago(0.5), subject: "crew", owner: "Shannon Hoag" }] })).toBe("Can you call me?");
    expect(await waiting({ activity: [{ id: "a", type: "Call", on: ago(0.5), subject: "Dana", owner: "Hunter Patterson" }] })).toBeNull();
  });
  it("a coworker's note doesn't clear a waiting text either", async () => {
    const hub = setup({ notes: [{ author: "Shannon Hoag", body: "ordered dumpster", postedAt: ago(0.1) }] });
    const text = { from: "Dana Forbes", text: "Can you come Tuesday?", at: ago(0.5) };
    hub.jobs.upsert(6001, { pulse: await pulse(hub, hub.jobs.get(6001)), texts: { waiting: text } as any });
    expect(waitingOn(hub.jobs.get(6001)).text).toMatchObject({ text: "Can you come Tuesday?" });
  });
});

describe("texts answer the person they went to", () => {
  const setup = (texts: { handle: string; text: string; fromMe?: boolean; d: number; group?: string[] }[], extra: any = {}) => {
    const { hub } = testHub();
    hub.jobs.upsert(6001, { name: "Forbes", stage: "Estimating", stageSince: ago(1), customer: person("Dana Forbes", "dana@example.com", "303-555-0100"), adjuster: person("Alex Adjuster", "alex@carrier.example", "303-555-0199"), ...extra });
    const set = (l: typeof texts) => { hub.texts = new MockTexts(l.map((x, i) => ({ id: String(i), handle: x.handle, fromMe: !!x.fromMe, at: ago(x.d), text: x.text, ...(x.group ? { group: x.group } : {}) }))); };
    set(texts);
    return { hub, set };
  };
  const D = "+13035550100", A = "+13035550199";
  const replies = (hub: any) => reminders(hub).filter((r) => r.kind === "reply").map((r) => r.title);

  it("a text to the homeowner leaves the adjuster's email waiting; one to the adjuster answers it", async () => {
    const { hub, set } = setup([{ handle: D, text: "See you at 3", fromMe: true, d: 0.1 }], { pulse: { waiting: mail({ from: "Alex Adjuster", email: "alex@carrier.example", subject: "Need revised scope", at: ago(0.5) }) } as any });
    await syncTexts(hub);
    expect(replies(hub)).toEqual(["Need revised scope"]);
    set([{ handle: A, text: "Sending it now", fromMe: true, d: 0.1 }]);
    await syncTexts(hub);
    expect(replies(hub)).toEqual([]);
  });
  it("each person's unanswered text shows until he texts that person", async () => {
    const { hub } = setup([{ handle: D, text: "Can you come Tuesday?", d: 0.5 }, { handle: A, text: "Photos please", d: 0.4 }, { handle: A, text: "Sent", fromMe: true, d: 0.3 }]);
    await syncTexts(hub);
    expect(replies(hub)).toEqual(["Text: Can you come Tuesday?"]);
    const two = setup([{ handle: D, text: "Can you come Tuesday?", d: 0.5 }, { handle: A, text: "Photos please", d: 0.4 }]).hub;
    await syncTexts(two);
    expect(replies(two).sort()).toEqual(["Text: Can you come Tuesday?", "Text: Photos please"]);
  });
  it("a thanks or a thumbs-up isn't waiting on him, but a question before it still is", async () => {
    for (const t of ["Thanks!", "👍", "Liked “See you Tuesday at 10”", "Loved an image", "Ok sounds good", "ok sounds good to me", "Thanks man", "Ok we are home by 5"]) expect(textNeedsNoAnswer(t), t).toBe(true);
    for (const t of ["Ok, call me when you're close", "Great, can you come Friday", "Loved the tile, which one is it", "The ceiling is leaking", "Ok it is leaking again", "Ok that won't work"]) expect(textNeedsNoAnswer(t), t).toBe(false);
    const { hub, set } = setup([{ handle: D, text: "Thanks!", d: 0.1 }, { handle: D, text: "See you at 10", fromMe: true, d: 0.2 }]);
    await syncTexts(hub);
    expect(replies(hub)).toEqual([]);
    set([{ handle: D, text: "Thanks!", d: 0.1 }, { handle: D, text: "What time?", d: 0.2 }]);
    await syncTexts(hub);
    expect(replies(hub)).toEqual(["Text: What time?"]);
  });
  it("his reply in a group text answers it, and the group is filed as a group", async () => {
    const g = [D, "+13035550122"];
    const { hub } = setup([{ handle: D, text: "Can you come Tuesday?", d: 0.5, group: g }, { handle: D, text: "Yes, 10am works", fromMe: true, d: 0.4, group: g }]);
    await syncTexts(hub);
    expect(replies(hub)).toEqual([]);
    expect(jobTexts(hub, 6001).map((t) => [t.fromMe, t.who, t.group])).toEqual([[true, "Dana Forbes, (303) 555-0122", "Dana Forbes, (303) 555-0122"], [false, "Dana Forbes", "Dana Forbes, (303) 555-0122"]]);
    expect(readdirSync(path.join(hub.jobs.root, "Texts")).filter((f) => f !== "README.md")).toEqual([expect.stringMatching(/^Group - Dana Forbes/)]);
  });
  it("a job closed long ago doesn't keep the same adjuster's texts or emails off the open one", async () => {
    const { hub } = setup([{ handle: A, text: "When will the estimate be ready?", d: 0.5 }]);
    hub.jobs.upsert(5001, { name: "Old", stage: "Payment Received", closedSince: ago(200), adjuster: person("Alex Adjuster", "alex@carrier.example", "303-555-0199"), texts: { lastAt: ago(230) } as any });
    writeFileSync(hub.jobs.path(5001, "notes", "texts.json"), JSON.stringify([{ at: ago(230), fromMe: false, who: "Alex Adjuster", role: "adjuster", text: "old" }]));
    expect(await syncTexts(hub)).toMatchObject({ matched: 1, jobs: [6001] });
    expect(replies(hub)).toEqual(["Text: When will the estimate be ready?"]);
    expect(jobTexts(hub, 5001)).toHaveLength(1);
    const all = allSigns(hub, true);
    expect(belongsToJob(all, 6001, "Quick question", ["alex@carrier.example"]).belongs).toBe(true);
    expect(belongsToJob(all, 5001, "Quick question", ["alex@carrier.example"]).belongs).toBe(false);
    // Closed last week (still listed): the open one is preferred too.
    hub.jobs.upsert(5001, { closedSince: ago(7) });
    expect(await syncTexts(hub)).toMatchObject({ jobs: [6001] });
  });
  it("keeps texts older than the days read, and changes nothing for an empty or new phone", async () => {
    const lvp = { handle: D, text: "go with the gray LVP, final answer", d: 85 }, now = { handle: D, text: "Hello", d: 1 };
    const { hub, set } = setup([lvp, now]);
    await syncTexts(hub);
    const everywhere = () => {
      const dir = path.join(hub.jobs.root, "Texts");
      return [readFileSync(hub.jobs.path(6001, "notes", "texts.json"), "utf8"), readFileSync(hub.jobs.path(6001, "notes", "texts.md"), "utf8"), readdirSync(dir).filter((f) => f !== "README.md").map((f) => readFileSync(path.join(dir, f), "utf8")).join("")].map((s) => s.split("gray LVP").length - 1);
    };
    expect(everywhere()).toEqual([1, 1, 1]);
    set([now]); // the old one has gone past what's read
    await syncTexts(hub);
    await syncTexts(hub);
    expect(everywhere()).toEqual([1, 1, 1]);
    set([]);
    await syncTexts(hub);
    expect(everywhere()).toEqual([1, 1, 1]);
    expect(hub.jobs.get(6001).texts.lastAt).not.toBe("");
    set([{ handle: D, text: "On my new phone", d: 0.01 }]);
    await syncTexts(hub);
    expect(everywhere()).toEqual([1, 1, 1]);
    expect(jobTexts(hub, 6001).map((t) => t.text)).toEqual(["On my new phone", "Hello", "go with the gray LVP, final answer"]);
  });
  it("a text-summary card nobody answered is offered again", async () => {
    const { hub } = setup([{ handle: D, text: "Yes, 9 works", d: 1.2 }]);
    await syncTexts(hub);
    hub.approver.confirmOrReply = async () => ({ yes: false, expired: true }) as any;
    await logTextDays(hub, async () => "x");
    expect(pendingTextDays(hub)).toHaveLength(1);
    // Offered again without a second AI request, and only one card at a time.
    let ai = 0, asked = 0, answer: (x: any) => void = () => {};
    hub.approver.confirmOrReply = () => { asked++; return new Promise((r) => { answer = r; }); };
    const first = logTextDays(hub, async () => { ai++; return "y"; });
    await new Promise((r) => setTimeout(r, 10));
    expect(await logTextDays(hub, async () => { ai++; return "y"; })).toBe(0);
    expect([ai, asked]).toEqual([0, 1]);
    answer({ yes: false, reply: "tell her Tuesday works" }); // not an answer to this card: nothing recorded
    await first;
    expect(pendingTextDays(hub)).toHaveLength(1);
  });
  it("a repeated line stays in the Texts file even when an older day has the same one", async () => {
    const at = (day: string) => new Date(`${day}T17:05:00Z`).toISOString();
    const d1 = ago(30).slice(0, 10), d2 = ago(20).slice(0, 10), d3 = ago(5).slice(0, 10);
    const { hub } = setup([]);
    const put = (days: string[]) => { hub.texts = new MockTexts(days.map((d, i) => ({ id: String(i), handle: D, fromMe: true, at: at(d), text: "On my way" }))); };
    const count = () => { const dir = path.join(hub.jobs.root, "Texts"); const f = readdirSync(dir).find((x) => x !== "README.md")!; return readFileSync(path.join(dir, f), "utf8"); };
    put([d1, d2]); await syncTexts(hub);
    put([d2, d3]); await syncTexts(hub); await syncTexts(hub);
    expect(count().split("On my way").length - 1).toBe(3);
    expect(count().split("\n## ").length - 1).toBe(3);
  });
  it("a damaged texts file is set aside, not written over", async () => {
    const { hub } = setup([{ handle: D, text: "Hello", d: 1 }]);
    writeFileSync(hub.jobs.path(6001, "notes", "texts.json"), '[{"at":"2026-01');
    await syncTexts(hub);
    expect(jobTexts(hub, 6001)).toHaveLength(1);
    expect(readdirSync(hub.jobs.path(6001, "notes")).some((f) => f.startsWith("texts.json.damaged-"))).toBe(true);
  });
});

describe("reading the iPhone's messages database", () => {
  it("places his group replies by the group, and leaves reactions out", async () => {
    const SMS = "3d0d7e5fb2ce288813306e4d4636395e047a3d28";
    const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "backup-")), "FAKE");
    mkdirSync(path.join(dir, "3d"), { recursive: true });
    new DatabaseSync(path.join(dir, "Manifest.db")).exec("CREATE TABLE Files (fileID TEXT)");
    const db = new DatabaseSync(path.join(dir, "3d", SMS));
    const t = (d: number) => `${Math.round(Date.now() / 1000 - d * 86400 - 978307200)}000000000`;
    db.exec(`CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT); INSERT INTO handle VALUES (1, '+13035550100'), (2, '+13035550122');
      CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, attributedBody BLOB, is_from_me INTEGER, date INTEGER, handle_id INTEGER, associated_message_type INTEGER);
      CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER); INSERT INTO chat_handle_join VALUES (1, 1), (1, 2), (2, 1);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER); INSERT INTO chat_message_join VALUES (1, 1), (1, 2), (2, 3), (2, 4);
      INSERT INTO message VALUES (1, 'Can you come Tuesday?', NULL, 0, ${t(3)}, 1, 0), (2, 'Yes, 10am works', NULL, 1, ${t(2)}, 0, 0), (3, 'Just us', NULL, 0, ${t(1)}, 1, NULL), (4, 'Liked "x"', NULL, 0, ${t(0.5)}, 1, 2001), (5, 'nobody', NULL, 1, ${t(0.4)}, 0, 0), (6, 'Liked “Just us”', NULL, 1, ${t(0.3)}, 1, 2001);`);
    db.close();
    const got = await new IphoneBackupTexts(dir).messages(new Date(Date.now() - 30 * 864e5));
    const g = ["+13035550100", "+13035550122"];
    expect(got.map((m) => [m.text, m.handle, m.fromMe, m.group])).toEqual([["Liked “Just us”", g[0], true, undefined], ["Just us", g[0], false, undefined], ["Yes, 10am works", g[0], true, g], ["Can you come Tuesday?", g[0], false, g]]);
  });
});

describe("one way of reading a street", () => {
  it("knows numbered streets, spelled-out directions and St Paul", () => {
    const same = [["4500 W 38th Ave, Denver", "4500 West 38th Avenue"], ["5925 E Evans Ave", "5925 East Evans Avenue, Denver, CO"], ["100 St Paul St", "Walk at 100 Saint Paul Street"], ["12 West St", "12 West Street"], ["88 S.E. Elm Ct", "88 southeast elm"], ["7 E St Paul St", "7 St. Paul"], ["1600 Court Pl", "1600 Court Place"], ["200 E Trail Ridge Rd", "200 East Trail Ridge Road"], ["28000 Hwy 73", "28000 Highway 73"], ["12 North Ave, Denver", "12 North Avenue"]];
    for (const [a, b] of same) { expect(onStreet(b, streetKey(a)!), `${a} = ${b}`).toBe(true); expect(onStreet(a, streetKey(b.replace("Walk at ", ""))!), `${b} = ${a}`).toBe(true); }
    expect(onStreet("5926 E Evans", streetKey("5925 E Evans")!)).toBe(false);
    expect(onStreet("4500 W 39th Ave", streetKey("4500 W 38th Ave")!)).toBe(false);
    expect(streetKey("Suite 5")).toBeNull();
  });
  it("matches a walk to its job, keeps the right CompanyCam project, and still drops a wrong one", () => {
    const { hub } = testHub();
    hub.jobs.upsert(7001, { name: "Ona", address: "4500 W 38th Ave, Denver, CO 80212" });
    hub.jobs.upsert(7002, { name: "Two", address: "5925 E Evans Ave, Denver, CO" });
    const jobs = hub.jobs.active();
    expect(eventJob({ title: "Scope walk", location: "4500 W 38th Ave, Denver, CO 80212" }, jobs)).toBe(7001);
    expect(eventJob({ title: "Scope walk", location: "5925 East Evans Avenue" }, jobs)).toBe(7002);
    const p = { id: "1", name: "Evans", address: "5925 East Evans Avenue, Denver, CO", photoCount: 1, url: "" };
    expect(projectConflicts(p, "5925 E Evans Ave, Denver")).toBe(false);
    expect(projectConflicts({ ...p, address: "5925 E Evans Ave" }, "5925 East Evans Avenue")).toBe(false);
    expect(pickProject([p], 7002, "5925 E Evans Ave, Denver")?.id).toBe("1");
    expect(projectConflicts({ name: "x", address: "3270 Centennial Blvd" }, "5925 E Evans Ave")).toBe(true);
  });
});

describe("walks follow the calendar", () => {
  const setup = () => {
    const { hub } = testHub();
    hub.jobs.upsert(7001, { name: "Walker", stage: "Lead", stageSince: ago(5), address: "10 Elm St, Denver" });
    hub.calendar.connected = () => true;
    hub.calendar.calendars = async () => [{ id: "primary", name: "Me", primary: true } as any];
    const set = (d: number | null) => { hub.calendar.events = async () => (d === null ? [] : [{ id: "a", calendarId: "primary", title: "Scope walk Walker", start: ago(d), end: ago(d - 0.04), allDay: false } as any]); };
    return { hub, set };
  };
  it("a walk that was moved or cancelled is taken back; one older than the days read stays", async () => {
    const { hub, set } = setup();
    set(1); await readCalendar(hub);
    expect(hub.jobs.get(7001).calendar.walkedAt).not.toBe("");
    set(-2); await readCalendar(hub);
    expect(hub.jobs.get(7001).calendar).toMatchObject({ walkedAt: "", lastVisitAt: "" });
    expect(reminders(hub).filter((r) => r.jobNumber === 7001 && (r.kind === "fix" || r.kind === "walk"))).toEqual([]);
    set(1); await readCalendar(hub); set(null); await readCalendar(hub);
    expect(reminders(hub).some((r) => r.kind === "walk")).toBe(true);
    hub.jobs.upsert(7001, { calendar: { walkedAt: ago(70), lastVisitAt: ago(70) } as any });
    await readCalendar(hub);
    expect(hub.jobs.get(7001).calendar.walkedAt).not.toBe("");
  });
  it("a walk already on a job isn't lost when a second job gets that name, or another calendar can't be read", async () => {
    const { hub, set } = setup();
    set(1); await readCalendar(hub);
    const was = hub.jobs.get(7001).calendar.walkedAt;
    hub.jobs.upsert(7002, { name: "Walker", stage: "Lead", stageSince: ago(1), address: "99 Oak St, Denver" });
    await readCalendar(hub);
    expect(hub.jobs.get(7001).calendar).toMatchObject({ walkedAt: was, lastVisitAt: was });
    hub.calendar.events = async (o: any) => { if (!o.calendarIds || o.calendarIds.includes("team")) o.failed?.push("team"); return [{ id: "a", calendarId: "primary", title: "Scope walk Walker", start: was, end: was, allDay: false } as any, { id: "b", calendarId: "primary", title: "Call #7001", start: ago(-3), end: ago(-3.1 + 0.05), allDay: false } as any]; };
    await readCalendar(hub);
    expect(hub.jobs.get(7001).calendar).toMatchObject({ walkedAt: was, nextTitle: "Call #7001" });
  });
  it("a read that fails, all of it or just his own calendar, changes nothing", async () => {
    const { hub, set } = setup();
    set(-2); await readCalendar(hub);
    const was = hub.jobs.get(7001).calendar;
    hub.calendar.events = async () => { throw new Error("offline"); };
    expect(await readCalendar(hub)).toBe(0);
    hub.calendar.events = async (o: any) => { o.failed?.push("primary"); return []; };
    expect(await readCalendar(hub)).toBe(0);
    expect(hub.jobs.get(7001).calendar).toEqual(was);
  });
  it("the Google calendar says which calendars it couldn't read", async () => {
    const g = new GoogleCalendar({ hasScope: () => true } as any) as any;
    g.api = { colors: { get: async () => ({ data: {} }) }, calendarList: { list: async () => ({ data: { items: [{ id: "a" }, { id: "b" }] } }) }, events: { list: async ({ calendarId }: any) => { if (calendarId === "b") throw new Error("500"); return { data: { items: [] } }; } } };
    const failed: string[] = [];
    await g.events({ start: ago(1), end: ago(0), failed });
    expect(failed).toEqual(["b"]);
  });
  it("desk work about a job isn't a walk", () => {
    for (const t of ["Call McCandless re scope", "Review inspection report", "Phone: walk questions", "Scope due", "Scope review - McCandless", "Revise scope"]) expect(isWalk(t), t).toBe(false);
    for (const t of ["Scope walk - McCandless", "Inspection w/ adjuster", "Measure Forbes", "Scope McCandless", "Scope - 19 Foxtail"]) expect(isWalk(t), t).toBe(true);
  });
});

describe("finished estimates that never went out", () => {
  const est = (hub: any, n: number, name: string, sub = "") => { const d = hub.jobs.path(n, "estimate", sub); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, name), "pdf"); };
  it("are listed until something shows they were sent, and the brief says so", () => {
    const { hub } = testHub();
    const pdf = "Doe - Reconstruction Estimate.pdf";
    for (const [n, stage] of [[1, "Estimating"], [2, "Proposal Review"], [3, "Estimating"], [4, "Estimating"], [5, "Estimating"], [6, "Proposal Submitted"], [7, "Estimating"], [8, "Estimating"], [9, "Estimating"]] as const) hub.jobs.upsert(8000 + n, { name: `J${n}`, stage, stageSince: ago(2) });
    for (let n = 1; n <= 9; n++) if (n !== 8) est(hub, 8000 + n, pdf);
    hub.jobs.upsert(8003, { sendoff: { sentAt: ago(1) } as any });
    est(hub, 8004, pdf, "sent");
    hub.jobs.upsert(8005, { pulse: { proposalAmount: 100 } as any });
    hub.jobs.upsert(8007, { closedSince: ago(2) });
    est(hub, 8008, "Doe - Photo Report.pdf"); // not an estimate
    hub.jobs.upsert(8009, { sendoff: { drafts: [{ id: "d", kind: "homeowner", to: ["a@example.com"], subject: "s", attachments: [], createdAt: ago(20) }] } as any }); // drafted, never sent
    const got = finishedNotSent(hub.jobs);
    expect(got.map((x) => x.jobNumber).sort()).toEqual([8001, 8002, 8009]);
    expect(got.find((x) => x.jobNumber === 8001)).toEqual({ jobNumber: 8001, name: "J1", files: [pdf], finishedAt: statSync(hub.jobs.path(8001, "estimate", pdf)).mtime.toISOString() });
    const r = reminders(hub);
    expect(briefItems(r).items.filter((x) => x.kind === "send").map((x) => x.jobNumber).sort()).toEqual([8001, 8002, 8009]);
    expect(dashboardItems(r).some((x) => x.kind === "send")).toBe(false); // its own group there
    expect(r.find((x) => x.jobNumber === 8008 && x.kind === "estimate")).toBeTruthy();
  });
});

describe("the task clean-up card", () => {
  const setup = async (reply?: any) => {
    const { hub, said } = testHub();
    for (const x of await hub.tasks.tasks()) await hub.tasks.remove(x.listId, x.id);
    const changes: TaskVerdict[] = [];
    for (const n of ["Smith", "Morris", "Belvill"]) { const t = await hub.tasks.create({ title: `${n} - call back`, due: ago(15).slice(0, 10) }); changes.push({ taskId: t.id, listId: t.listId, title: t.title, verdict: "outdated", why: "old" }); }
    if (reply) hub.approver.confirmOrReply = async () => (typeof reply === "string" ? { yes: false, reply } : reply);
    const open = async () => (await hub.tasks.tasks()).filter((t) => !t.completed).map((t) => t.title.split(" ")[0]).sort();
    return { hub, said, changes, open };
  };
  it("keeps every task he names, however he writes it", async () => {
    for (const [say, left] of [["keep 2 and 3", ["Belvill", "Morris"]], ["keep 2, 3", ["Belvill", "Morris"]], ["Keep Morris and Belvill", ["Belvill", "Morris"]], ["keep #1 & 3, close the rest", ["Belvill", "Smith"]], ["keep Morris, keep 1", ["Morris", "Smith"]], ["keep 1-2", ["Morris", "Smith"]], ["keep 3-2", ["Belvill", "Morris"]], ["keep the Morris task", ["Morris"]], ["keep all", ["Belvill", "Morris", "Smith"]]] as const) {
      const t = await setup(say);
      await askAndApply(t.hub, t.changes, { asked: true });
      expect(await t.open(), say).toEqual(left);
    }
  });
  it("changes nothing and says so when a name matches nothing", async () => {
    for (const say of ["keep 2 and Moriss", "keep 9", "hmm not sure", "keep all but 2", "keep 2, close the rest except 3", "don't keep 2"]) {
      const t = await setup(say);
      expect(await askAndApply(t.hub, t.changes, { asked: true })).toBe(0);
      expect(await t.open(), say).toHaveLength(3);
      expect(t.said.at(-1), say).toMatch(/no tasks were changed/);
      expect((await checkTasks(t.hub)).changes).toHaveLength(3); // still offered next time
    }
    expect(readKeep("keep mor", [{ title: "Morris - call" }]).unknown).toEqual(["mor"]);
  });
  it("a card nobody answered isn't a No, and only one waits at a time", async () => {
    const t = await setup({ yes: false, expired: true });
    flaggedTasks.add(t.changes[0].taskId);
    await askAndApply(t.hub, t.changes);
    expect(flaggedTasks.size).toBe(0); // back on the dashboard
    expect((await checkTasks(t.hub)).changes).toHaveLength(3);
    let asked = 0, answer: (x: any) => void = () => {};
    t.hub.approver.confirmOrReply = () => { asked++; return new Promise((r) => { answer = r; }); };
    const first = askAndApply(t.hub, t.changes);
    expect(await askAndApply(t.hub, t.changes)).toBe(0);
    expect(asked).toBe(1);
    answer({ yes: true });
    expect(await first).toBe(3);
  });
});

describe("the job cards in Drive", () => {
  it("aren't rewritten just because a sync ran, and give Denver times", () => {
    const { hub } = testHub();
    hub.jobs.upsert(7001, { name: "Card", stage: "Lead", stageSince: "2026-11-18", syncedAt: "2026-12-01T23:10:00.000Z", log: [{ at: "2026-12-02T03:00:00.000Z", what: "Evening call" }] });
    expect(writeJobCards(hub)).toBe(2);
    const md = readFileSync(path.join(hub.jobs.folder(7001), CARD_FILE), "utf8");
    expect(md).toContain("2026-12-01 16:10");
    expect(md).toContain("- 2026-12-01 Evening call");
    expect(md).toContain("since 2026-11-18");
    hub.jobs.upsert(7001, { syncedAt: "2026-12-02T23:10:00.000Z" });
    expect(writeJobCards(hub)).toBe(0);
    hub.jobs.upsert(7001, { stage: "Estimating" });
    expect(writeJobCards(hub)).toBe(2);
    expect(existsSync(path.join(hub.jobs.root, INDEX_FILE))).toBe(true);
    const dir = path.join(hub.jobs.folder(7001), "phone");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "a.json"), JSON.stringify({ kind: "note", at: "2026-12-02T01:10:00.000Z", text: "hi" }));
    readPhoneInbox(hub);
    expect(hub.jobs.get(7001).log.at(-1)!.what).toBe("From the phone (2026-12-01 18:10): Note: hi");
  });
});

describe("covering and the game", () => {
  it("covering lists her production jobs, not Hunter's leads that name her as PM", () => {
    const { hub } = testHub();
    const team = { projectManager: "Shannon Hoag", estimator: "", owner: "" };
    for (const [n, stage] of [[1, "Lead"], [2, "Proposal Submitted"], [3, "Supplement"], [4, "Work In Progress"], [5, "Job Complete"]] as const) hub.jobs.upsert(8000 + n, { name: stage, stage, team });
    expect(coveringJobs(hub).map((j) => j.stage).sort()).toEqual(["Job Complete", "Work In Progress"]);
  });
  it("a daily limit holds from one refresh to the next", () => {
    const { hub } = testHub();
    const add = (k: number) => hub.jobs.upsert(7001, { name: "G", log: [...(hub.jobs.exists(7001) ? hub.jobs.get(7001).log : []), ...Array.from({ length: 10 }, (_, i) => ({ at: new Date(START - k * 1000 - i).toISOString(), what: `Task: thing ${k}-${i}` }))] });
    add(20);
    const xp = gameState(hub, []).xp;
    add(10);
    expect(gameState(hub, []).xp).toBe(xp);
  });
});
