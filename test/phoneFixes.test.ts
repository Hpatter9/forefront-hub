import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The phone app's own logic against a pretend Homebase, Google and Gemini whose signal and answers each test sets. */
const K = createRequire(import.meta.url)("../phone/assets/app.js");
const NOW = new Date("2026-12-21T17:00:00Z"); // a Monday, 10:00 in Denver
const NO_SIGNAL = "No connection. Check your signal and try again.";

const setup = {
  homebase: { url: "https://hb.example", token: "tok" }, me: { name: "Hunter Patterson", email: "hunter@forefrontteam.com" },
  google: { clientId: "id", clientSecret: "sec", refreshToken: "ref" }, gemini: { key: "k", model: "m1", fallbacks: ["m2"] },
  contacts: [{ name: "Old Customer", emails: ["old@example.com"], phones: [], jobs: [{ jobNumber: 6002, name: "Whitlock", role: "Homeowner" }] }],
};
const JOBS = [
  { id: "p1", jobNumber: 6001, name: "Forbes", address: "412 Maple St, Denver, CO", stage: "Lead" },
  { id: "p2", jobNumber: 6002, name: "Whitlock", address: "5925 E Evans Ave, Denver, CO", stage: "Estimating" },
  { id: "p3", jobNumber: 6003, name: "McCandless", address: "19 Foxtail Ln, Boulder, CO", stage: "Estimating" },
  { id: "p4", jobNumber: 6004, name: "Market Center", address: "88 Market St, Denver, CO", stage: "Estimating" },
  { id: "p5", jobNumber: 6005, name: "Parkside", address: "700 Park Ave, Denver, CO", stage: "Estimating" },
  { id: "p6", jobNumber: 6006, name: "Tollas", address: "77 Evans Ct, Denver, CO", stage: "Lead" },
];
type Req = { method: string; url: string; headers: Record<string, string>; body?: string };

function phone(o: { store?: Record<string, string>; yes?: boolean; ai?: any[]; events?: any[]; threads?: Record<string, any>; access?: Record<string, any> } = {}) {
  const store: Record<string, string> = { setup: JSON.stringify(setup), ...o.store };
  const sent: Req[] = [], asked: { title: string; lines: string[] }[] = [];
  const notes: any[] = [], activity: any[] = [], events = new Map<string, any>();
  const jobs = JOBS.map((j) => ({ ...j }));
  const net = {
    /** Decides what happens to a request: undefined = goes through; "lost" = it lands but the answer never comes back; "off" = no signal; a number = that status. */
    rule: (_: Req): undefined | "lost" | "off" | number => undefined,
  };
  const answer = (r: Req): unknown => {
    const u = new URL(r.url), body = r.body && r.headers["Content-Type"] === "application/json" ? JSON.parse(r.body) : null;
    if (r.url.includes("generativelanguage")) return (o.ai ?? []).shift();
    if (r.url.includes("oauth2.googleapis.com")) return { access_token: "at", expires_in: 3600 };
    if (r.url.includes("/calendar/v3/")) { if (r.method === "POST") { if (events.has(body.id)) return { __status: 409 }; events.set(body.id, body); return {}; } return { items: o.events ?? [] }; }
    if (u.pathname.endsWith("/users/me/threads")) return { threads: Object.keys(o.threads ?? {}).map((id) => ({ id })) };
    const th = u.pathname.match(/\/threads\/(\w+)$/); if (th) return o.threads![th[1]];
    if (r.url.includes("/projects?")) { const q = u.searchParams.get("q")?.toLowerCase() ?? ""; return { projects: jobs.filter((j) => !q || JSON.stringify(j).toLowerCase().includes(q)) }; }
    const m = u.pathname.match(/\/projects\/(p\d)(\/\w+)?$/);
    if (m) {
      const j = jobs.find((x) => x.id === m[1])!;
      if (m[2] === "/notes") { if (r.method === "POST") { notes.push({ ...body, postedAt: new Date().toISOString(), key: r.headers["Idempotency-Key"] }); return { ok: true }; } return { notes: [...notes].reverse() }; }
      if (m[2] === "/activity") { if (r.method === "POST") { activity.push({ ...body, on: new Date().toISOString().slice(0, 10) }); return { ok: true }; } return { activity }; }
      if (m[2] === "/stage") { j.stage = body.stage; return { ok: true }; }
      return { project: { ...j, people: { estimator: "Hunter Patterson" }, dates: { stageChanged: "2026-12-10T17:00:00Z" }, platform: { access: o.access ?? { lockboxCode: "2222", gateCode: null } } } };
    }
    if (u.pathname.endsWith("/vocabulary")) return { stages: ["Lead", "Estimating", "Job Prep"] };
    return { ok: true };
  };
  const io = {
    get: (k: string) => store[k] ?? "", set: (k: string, v: string) => void (store[k] = v),
    confirm: async (title: string, lines: string[]) => { asked.push({ title, lines }); return o.yes !== false; },
    http: async (r: Req) => {
      sent.push(r);
      const what = net.rule(r);
      if (what === "off") throw new Error(NO_SIGNAL);
      if (typeof what === "number") return { status: what, body: JSON.stringify({ error: { message: "nope" } }) };
      const a: any = answer(r);
      if (what === "lost") throw new Error(NO_SIGNAL);
      return { status: a?.__status ?? 200, body: JSON.stringify(a ?? {}) };
    },
  };
  return { k: K.create(io), io, store, sent, asked, notes, activity, events, net, jobs, again: () => K.create(io) };
}
const text = (t: string) => ({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] });
const calls = (name: string, args: any) => ({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] });
const card = (n: number, extra: any = {}) => { const j = JOBS.find((x) => x.jobNumber === n)!; return { jobNumber: n, name: j.name, label: j.name, folder: `${n} ${j.name}`, address: j.address, stage: j.stage, stageSince: "", access: {}, team: { estimator: "Hunter Patterson" }, money: {}, insurance: {}, people: [], teamNotes: [], syncedAt: NOW.toISOString(), ...extra }; };
const cards = (list: any[], at = NOW.getTime()) => ({ jobCards: JSON.stringify({ at, jobsFolder: "", jobs: list }) });
const hour = (d: string, h: number) => `${d}T${String(h).padStart(2, "0")}:00:00-07:00`;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe("what the phone answers itself", () => {
  it("leaves dictated notes, emails, calls and other people's schedules to the AI", async () => {
    const p = phone({ events: [{ summary: "Office meeting", start: { dateTime: hour("2026-12-21", 14) }, end: { dateTime: hour("2026-12-21", 15) } }] });
    for (const t of ["draft an email to Dana about the meeting on Thursday", "tell Homebase Forbes homeowner is free Thursday after 2", "log a call with Dana, she booked the plumber for Friday", "note on Forbes: adjuster meeting went well", "remind me to call the adjuster before the meeting tomorrow",
      "what's on my calendar this week", "what's on my calendar next week", "when is my next meeting with Forbes", "what did the adjuster say about the meeting"]) expect(await p.k.quick(t), t).toBeNull();
    for (const t of ["what's on my calendar today", "my calendar", "am I free this afternoon", "do I have any meetings today", "what's today"]) expect((await p.k.quick(t))?.text, t).toMatch(/^Today:\n• 2:00 PM/);
    expect((await p.k.quick("what's on my schedule for Thursday")).text).toMatch(/^Thursday, Dec 24:/);
  });

  it("reads times, ranges and lengths, and never a house number as the time", async () => {
    const { k } = phone();
    const b = (t: string) => { const x = k.parseBooking(t); return [x.what, x.who, x.time, x.mins]; };
    expect(b("schedule a scope walk at 19 Foxtail Thursday at 10")).toEqual(["scope walk", "19 Foxtail", "10:00", 60]);
    expect(b("schedule a scope walk Thursday at 10 at 19 Foxtail")).toEqual(["scope walk", "19 Foxtail", "10:00", 60]);
    expect(b("schedule a scope walk with Forbes Thursday from 10 to 12")).toEqual(["scope walk", "Forbes", "10:00", 120]);
    expect(b("schedule a walk with Forbes Thursday 8 to 10 pm")).toEqual(["walk", "Forbes", "20:00", 120]);
    expect(b("book a walk with Forbes Thursday from 11 to 1")).toEqual(["walk", "Forbes", "11:00", 120]);
    expect(b("book a walk with Forbes tomorrow from 2:30 until 4")).toEqual(["walk", "Forbes", "14:30", 90]);
    expect(b("book a walk with Forbes tomorrow at 9 for an hour and a half")).toEqual(["walk", "Forbes", "09:00", 90]);
    expect(b("book a walk with Forbes tomorrow at 9 for two and a half hours")).toEqual(["walk", "Forbes", "09:00", 150]);
    expect(b("book a walk with Forbes tomorrow at 9 for several hours")[3]).toBeNull();
    expect(b("schedule a call with Dana Dec 23 at 10:30 for 45 minutes")).toEqual(["call", "Dana", "10:30", 45]);
    const p = phone();
    await p.k.quick("schedule a scope walk at 19 Foxtail Thursday from 10 to 12");
    expect(p.asked[0].lines).toEqual(["Scope walk - McCandless", "Thursday, Dec 24, 10:00 AM–12:00 PM", "19 Foxtail Ln, Boulder, CO", "No invites"]);
  });

  it("matches jobs by whole short words, and keeps a name that only matched the street", async () => {
    const p = phone();
    await p.k.quick("schedule lunch with Mark tomorrow at noon");
    expect(p.asked[0].lines).toEqual(["Lunch with Mark", "Tuesday, Dec 22, 12:00 PM–1:00 PM", "No invites"]);
    await p.k.quick("schedule a walk with Maple tomorrow at 2");
    expect(p.asked[1].lines[0]).toBe("Walk - Forbes (Maple)");
  });

  it("'Which one?' can be answered with a word, and then does what was asked", async () => {
    const p = phone();
    expect((await p.k.quick("schedule a scope walk with Evans Thursday at 10")).text).toMatch(/^Which one\?/);
    expect((await p.k.quick("Whitlock")).text).toBe("Added: Scope walk - Whitlock, Thursday, Dec 24, 10:00 AM–11:00 AM at 5925 E Evans Ave.");
    expect((await p.k.quick("lockbox code for Evans")).text).toMatch(/^Which one\?/);
    expect((await p.k.quick("the second one")).text).toBe("Tollas (77 Evans Ct)\n2222");
    // Something else instead of an answer is handled as usual, and the question is dropped.
    await p.k.quick("lockbox code for Evans");
    expect((await p.k.quick("address for Forbes")).text).toContain("412 Maple St");
    expect(await p.k.quick("Whitlock")).toBeNull();
    // What the phone said itself is in the conversation the AI gets.
    expect(p.k.remember([], "q", "a")).toEqual([{ role: "user", parts: [{ text: "q" }] }, { role: "model", parts: [{ text: "a" }] }]);
  });

  it("the address of a job on Park Ave is the address, not the parking", async () => {
    const p = phone();
    expect((await p.k.quick("what's the address for 700 Park Ave")).text).toContain("700 Park Ave, Denver, CO");
    expect((await p.k.quick("where do I park at Forbes")).text).toContain("No parking");
  });
});

describe("codes with weak or no signal, and old cards", () => {
  it("answers from the saved card at once, however old the copy, and refreshes behind", async () => {
    const p = phone({ store: cards([card(6001, { access: { lockboxCode: "4471" } })], NOW.getTime() - 11 * 60e3) });
    p.io.http = () => new Promise(() => {}); // every request hangs
    const k = K.create(p.io);
    expect((await k.quick("lockbox for Forbes")).text).toBe("Forbes (412 Maple St)\n4471");
    expect((await k.quick("what are the access codes for Forbes")).text).toBe("Forbes (412 Maple St)\nLockbox: 4471");
  });

  it("an old card is checked with Homebase, and says how old it is when that can't be reached", async () => {
    const old = { store: cards([card(6001, { access: { lockboxCode: "1111" }, syncedAt: "2026-12-12T17:00:00Z" })]) };
    const p = phone(old);
    expect((await p.k.quick("lockbox for Forbes")).text).toBe("Forbes (412 Maple St)\n2222");
    p.net.rule = () => "off";
    expect((await p.again().quick("lockbox for Forbes")).text).toBe("Forbes (412 Maple St)\n1111\nThat's as of Dec 12. I couldn't reach Homebase to check.");
  });
});

describe("access notes", () => {
  it("come from Homebase's otherAccessNotes, on the job page and with a lockbox question", async () => {
    const p = phone({ access: { lockboxCode: null, gateCode: null, otherAccessNotes: "Key under the mat" } });
    expect((await p.k.getJob(6001)).access).toEqual({ accessNotes: "Key under the mat" });
    expect((await p.k.quick("lockbox for Forbes")).text).toContain("Access notes: Key under the mat");
    expect((await p.k.quick("what are the access codes for Forbes")).text).toBe("Forbes (412 Maple St)\nAccess notes: Key under the mat");
  });
});

describe("job pages from the phone", () => {
  it("has the card's codes, people and notes with no signal, then Homebase's own once read", async () => {
    const p = phone({ store: cards([card(6001, { access: { lockboxCode: "1111", gateCode: "#9" }, syncedAt: "2026-12-21T14:40:00Z", people: [{ name: "Dana Forbes", role: "Homeowner", phone: "303-555-0100 ext. 4471", email: "" }], teamNotes: ["2026-12-18 Pat Example: Dried out: tile next"] })]) });
    const s = p.k.savedJob(6001);
    expect(s).toMatchObject({ jobNumber: 6001, stage: "Lead", access: { lockboxCode: "1111", gateCode: "#9" }, contacts: [{ name: "Dana Forbes", phone: "(303) 555-0100 ext. 4471" }], recentNotes: [{ author: "Pat Example", body: "Dried out: tile next" }] });
    expect(p.k.ageText(s.asOf)).toBe("7:40 this morning");
    expect(p.k.savedJob(6002)).toBeNull();
    expect((await p.k.getJob(6001)).access).toEqual({ lockboxCode: "2222" });
    await p.k.getJob(6002);
    // A restart with no signal still has both, the newest copy of each.
    p.net.rule = () => "off";
    expect(p.again().savedJob(6001).access).toEqual({ lockboxCode: "2222" });
    expect(p.again().savedJob(6002)).toMatchObject({ name: "Whitlock", access: { lockboxCode: "2222" } });
  });

  it("a Homebase read that doesn't carry codes at all keeps the saved ones with their own date", async () => {
    const p = phone({ store: cards([card(6001, { access: { lockboxCode: "1111" }, syncedAt: "2026-12-20T14:40:00Z" })]), access: {} });
    expect(await p.k.getJob(6001)).toMatchObject({ access: { lockboxCode: "1111" }, accessAsOf: "2026-12-20T14:40:00Z", asOf: NOW.toISOString() });
  });

  it("asked for a code Homebase's answer doesn't carry, the saved one is given with its date, not 'no code'", async () => {
    const old = { store: cards([card(6001, { access: { lockboxCode: "1111" }, syncedAt: "2026-12-12T17:00:00Z" })]) };
    expect((await phone({ ...old, access: {} }).k.quick("lockbox for Forbes")).text).toBe("Forbes (412 Maple St)\n1111\nThat's as of Dec 12.");
    // Homebase says it's blank: that's an answer.
    expect((await phone({ ...old, access: { lockboxCode: null } }).k.quick("lockbox for Forbes")).text).toContain("No lockbox in Homebase");
    // A job opened today whose codes are old is still said to be old.
    const p = phone({ ...old, access: {} });
    await p.k.getJob(6001);
    expect((await p.k.quick("lockbox for Forbes")).text).toContain("as of Dec 12");
  });

  it("lists the jobs from the saved copies before Homebase is read", () => {
    const p = phone({ store: cards([card(6001), card(6002, { team: { estimator: "Pat Example" } })]) });
    expect(p.k.savedJobs().map((j: any) => [j.jobNumber, j.mine])).toEqual([[6002, false], [6001, true]]);
    expect(p.sent).toHaveLength(0);
  });
});

describe("notes, calls and bookings that wait for signal", () => {
  it("keeps a note made with no signal, through a restart, and sends it once when signal is back", async () => {
    const p = phone();
    p.net.rule = () => "off";
    expect(await p.k.addNote(6001, "Gray grout.")).toEqual({ sent: false, waiting: true, problem: "No signal" });
    expect(p.k.outbox().map(p.k.waitingLine)).toEqual([expect.objectContaining({ title: "Note · #6001", text: "Gray grout.", why: "No signal", stuck: false })]);
    p.net.rule = () => undefined;
    const k = p.again(); // the app was closed and opened
    await Promise.all([k.flush(), k.flush()]);
    await k.flush();
    expect(p.notes.map((n) => n.body)).toEqual(["Gray grout."]);
    expect(k.outbox()).toEqual([]);
  });

  it("when the answer is lost after Homebase saved it, it's found there and not sent again", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && /notes|activity/.test(r.url) ? "lost" : undefined);
    expect((await p.k.addNote(6001, "Gray grout.")).waiting).toBe(true);
    // "No connection, try again": he says it again. It's the same note.
    expect((await p.k.addNote(6001, "Gray grout.")).sent).toBe(true);
    await p.k.logCall(6001, { who: "Dana", subject: "Tile" });
    p.net.rule = () => undefined;
    await p.k.flush();
    await p.k.addNote(6001, "Gray grout.");
    expect(p.notes).toHaveLength(1);
    expect(p.activity).toHaveLength(1);
    expect(p.k.outbox()).toEqual([]);
  });

  it("a try that never reached Homebase is sent again with the same id", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && /notes/.test(r.url) ? "off" : undefined);
    await p.k.addNote(6001, "Gray grout.");
    p.net.rule = () => undefined;
    await p.k.flush();
    const keys = p.sent.filter((r) => r.method === "POST" && r.url.endsWith("/notes")).map((r) => r.headers["Idempotency-Key"]);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(p.notes).toHaveLength(1);
  });

  it("a lookup that fails after an unclear try never turns into a second copy", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && /notes/.test(r.url) ? "lost" : undefined);
    await p.k.addNote(6001, "Gray grout.");
    p.net.rule = (r) => (r.url.endsWith("/notes") ? 429 : undefined);
    await p.k.flush();
    expect(p.k.outbox()).toHaveLength(1);
    p.net.rule = (r) => (r.url.includes("/projects?") ? 429 : undefined);
    await p.again().flush();
    p.net.rule = () => undefined;
    const k = p.again(); await k.flush();
    expect(p.notes).toHaveLength(1);
    expect(k.outbox()).toEqual([]);
  });

  it("the same words already on the job from before don't swallow a new note or call", async () => {
    const p = phone();
    p.notes.push({ body: "Walk done", postedAt: NOW.toISOString() });
    expect((await p.k.logCall(6001, { who: "Dana", subject: "Left a voicemail" })).sent).toBe(true);
    vi.setSystemTime(NOW.getTime() + 3 * 3600e3);
    p.net.rule = (r) => (r.method === "POST" && /notes|activity/.test(r.url) ? "off" : undefined);
    await p.k.logCall(6001, { who: "Dana", subject: "Left a voicemail" });
    await p.k.addNote(6001, "done");
    p.net.rule = () => undefined;
    await p.k.flush();
    expect(p.activity).toHaveLength(2);
    expect(p.notes.map((n) => n.body)).toEqual(["Walk done", "done"]);
  });

  it("a note Homebase shows with Keystone's mark in front is recognised", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && /notes/.test(r.url) ? "lost" : undefined);
    await p.k.addNote(6001, "Gray grout.");
    p.notes[0].body = "🧮 Estimating hub\nGray grout.";
    p.net.rule = () => undefined;
    await p.k.flush();
    expect(p.notes).toHaveLength(1);
  });

  it("one Homebase refuses waits for him, and doesn't hold up the others", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && r.url.includes("/p1/notes") ? 422 : undefined);
    expect(await p.k.addNote(6001, "A")).toMatchObject({ sent: false, refused: true });
    expect((await p.k.addNote(6002, "B")).sent).toBe(true);
    await p.k.flush();
    expect(p.sent.filter((r) => r.method === "POST" && r.url.includes("/p1/notes"))).toHaveLength(1);
    p.net.rule = () => undefined;
    await p.k.retryWaiting();
    expect(p.notes.map((n) => n.body)).toEqual(["B", "A"]);
  });

  it("a booking whose save fails after Yes says so, asks once, and lands on the calendar once", async () => {
    const p = phone();
    p.net.rule = (r) => (r.method === "POST" && r.url.includes("/calendar/") ? "lost" : undefined);
    const r = await p.k.quick("schedule a scope walk with Forbes Thursday at 10");
    expect(r.text).toBe("It's not on your calendar yet (No signal). Scope walk - Forbes, Thursday, Dec 24, 10:00 AM–11:00 AM is saved on this phone and goes by itself when it can.");
    expect(p.asked).toHaveLength(1);
    p.net.rule = () => undefined;
    await p.k.flush();
    expect(p.events.size).toBe(1);
    expect([...p.events.keys()][0]).toMatch(/^[0-9a-v]{5,}$/); // what Google allows as an event id
    expect(p.k.outbox()).toEqual([]);
    p.net.rule = (x) => (x.method === "POST" && x.url.includes("/calendar/") ? 400 : undefined);
    expect((await p.k.quick("schedule a scope walk with Forbes Friday at 10")).text).toMatch(/^I couldn't add it: Google: nope/);
  });

  it("nothing is queued on a no", async () => {
    const p = phone({ yes: false });
    await p.k.quick("schedule a scope walk with Forbes Thursday at 10");
    await p.k.tools.find((t: any) => t.decl.name === "add_note").run({ jobNumber: 6001, body: "x" });
    expect(p.k.outbox()).toEqual([]);
  });
});

describe("the AI's answers", () => {
  const empty = { candidates: [{ content: {}, finishReason: "MALFORMED_FUNCTION_CALL" }] };
  it("an empty answer is tried again, then the next model, and never called done", async () => {
    const p = phone({ ai: [empty, text("Hi")] });
    expect((await p.k.ask("hello", [])).text).toBe("Hi");
    const q = phone({ ai: [empty, empty, empty, empty] });
    await expect(q.k.ask("tell homebase forbes picked oak", [])).rejects.toThrow("The AI didn't answer. Nothing was saved.");
    expect(q.sent.filter((r) => r.url.includes("models/m2"))).toHaveLength(2);
  });

  it("a note that saved is said even when the AI then hits its limit, and the conversation is kept", async () => {
    const p = phone({ ai: [calls("add_note", { jobNumber: 6001, body: "Oak." })], store: cards([card(6001)]) });
    let n = 0;
    p.net.rule = (r) => (r.url.includes("generativelanguage") && n++ > 0 ? 429 : undefined);
    const r = await p.k.ask("note", []);
    expect(r.text).toBe("Saved the note on #6001 Forbes. The AI stopped after that, so ask again for anything else you wanted.");
    expect(r.history.at(-1)).toEqual({ role: "model", parts: [{ text: r.text }] });
    expect(p.notes).toHaveLength(1);
  });

  it("Cancel stops it before anything more is written", async () => {
    const p = phone({ ai: [calls("add_note", { jobNumber: 6001, body: "Oak." })] });
    await expect(p.k.ask("note", [], undefined, { stopped: () => true })).rejects.toThrow("Nothing was saved");
    expect(p.notes).toHaveLength(0);
  });
});

describe("cancelled while the phone is still looking the job up", () => {
  it("shows no card afterwards", async () => {
    const p = phone();
    let stopped = false;
    p.net.rule = () => { stopped = true; return undefined; };
    await p.k.quick("schedule a scope walk with Forbes Thursday at 10", { stopped: () => stopped });
    expect(p.asked).toEqual([]);
    expect(p.events.size).toBe(0);
  });
});

describe("email", () => {
  const msg = (from: string, subject = "Tile") => ({ messages: [{ internalDate: String(NOW.getTime()), snippet: "When can you start?", payload: { headers: [{ name: "From", value: from }, { name: "To", value: "hunter@forefrontteam.com" }, { name: "Subject", value: subject }, { name: "Message-ID", value: "<m1@example.com>" }, { name: "References", value: "<m0@example.com>" }] } }] });
  it("My day has email from people on the job cards added since the phone was connected, not from coworkers", async () => {
    const p = phone({ threads: { t1: msg("Nancy <nancy@new.example>"), t2: msg("Old <old@example.com>"), t3: msg("Pat <pat@forefrontteam.com>") }, store: cards([card(6001, { people: [{ name: "Nancy Newman", role: "Homeowner", email: "Nancy@new.example" }, { name: "Pat Example", role: "PM", email: "pat@forefrontteam.com" }] })]) });
    const e = await p.k.emailWaiting();
    expect(e.map((x: any) => [x.from, x.jobNumber]).sort()).toEqual([["Nancy Newman", 6001], ["Old Customer", 6002]]);
  });

  it("an adjuster on two jobs stays on My day until both are dealt with", async () => {
    const people = [{ name: "Alex Adjuster", role: "Adjuster", email: "alex@ins.example" }];
    const gone = new Date(NOW.getTime() + 60_000).toISOString();
    const reply = async (a: object, b: object) => {
      const p = phone({ threads: { t1: msg("Alex <alex@ins.example>", "Forbes claim") }, store: cards([card(6002, { people, ...a }), card(6001, { people, ...b })]) });
      return (await p.k.dayList(true)).items.filter((x: any) => x.kind === "email").length;
    };
    expect(await reply({ repliesGoneAt: gone }, {})).toBe(1);
    expect(await reply({ repliesGoneAt: gone }, { repliesGoneAt: gone })).toBe(0);
  });

  it("a drafted reply goes in the same conversation, to the person who wrote", async () => {
    const p = phone({ ai: [calls("gmail_draft", { to: ["wrong@example.com"], subject: "Starting", body: "Monday." }), text("Drafted."), calls("gmail_draft", { to: ["bob@example.com"], subject: "Bob", body: "Hi" }), text("Drafted.")] });
    await p.k.ask("reply", [], undefined, { reply: { threadId: "t1", messageId: "<m1@example.com>", references: "<m0@example.com>", subject: "RE: Tile", to: "nancy@new.example" } });
    await p.k.ask("draft an email to Bob", []);
    const drafts = p.sent.filter((r) => r.url.endsWith("/drafts")).map((r) => JSON.parse(r.body!).message);
    const raw = Buffer.from(drafts[0].raw, "base64url").toString();
    expect(drafts[0].threadId).toBe("t1");
    expect(raw).toContain("To: nancy@new.example\r\n");
    expect(raw).toContain("In-Reply-To: <m1@example.com>\r\nReferences: <m0@example.com> <m1@example.com>\r\nSubject: Re: Tile\r\n");
    expect(p.asked[0].lines[0]).toBe("To: nancy@new.example");
    expect(drafts[1].threadId).toBeUndefined();
    expect(Buffer.from(drafts[1].raw, "base64url").toString()).toContain("To: bob@example.com");
  });
});

describe("a reply that also asks for an email to someone else", () => {
  it("doesn't send the other person's words to the one being answered", async () => {
    const p = phone({ ai: [calls("gmail_draft", { to: ["old@example.com"], subject: "Heads up", body: "For the other one" }), calls("gmail_draft", { to: ["nancy@new.example"], subject: "Tile", body: "Monday." }), text("Drafted both.")] });
    await p.k.ask("reply, and tell the other one too", [], undefined, { reply: { threadId: "t1", messageId: "<m1@example.com>", references: "", subject: "Tile", to: "nancy@new.example" } });
    expect(p.asked.map((a) => a.lines[0])).toEqual(["To: old@example.com", "To: nancy@new.example"]);
    expect(p.sent.filter((r) => r.url.endsWith("/drafts")).map((r) => JSON.parse(r.body!).message.threadId)).toEqual([undefined, "t1"]);
  });
});

describe("the day and the job list", () => {
  it("an event already under way is today's, and never hides the next appointment", async () => {
    const events = [{ summary: "Office trip", start: { date: "2026-12-20" }, end: { date: "2026-12-24" } }, { summary: "Night shift", start: { dateTime: hour("2026-12-20", 22) }, end: { dateTime: hour("2026-12-21", 2) } }, { summary: "Scope walk", start: { dateTime: hour("2026-12-21", 14) }, end: { dateTime: hour("2026-12-21", 15) }, location: "412 Maple St" }, { summary: "Day off", start: { date: "2026-12-22" }, end: { date: "2026-12-23" } }];
    const p = phone({ events });
    const titles = (await p.k.dayList(false)).items.filter((x: any) => x.kind === "cal").map((x: any) => x.title);
    expect(titles).toEqual(["All day Office trip", "Until 2am Night shift", "2pm Scope walk", "Tomorrow All day Day off"]);
    const g = await p.k.homeSummary(null);
    expect(g.next).toMatchObject({ title: "Scope walk", when: "2:00 PM", map: expect.stringContaining("Maple") });
    // Once it's over the all-day one is what's left; tomorrow it says which day.
    expect(p.k.nextUp(g.upcoming, Date.parse(hour("2026-12-21", 16)))).toMatchObject({ title: "Office trip", when: "All day" });
    expect(p.k.nextUp([{ title: "Walk", start: hour("2026-12-22", 9), end: hour("2026-12-22", 10) }])).toMatchObject({ when: "Tue 9:00 AM" });
  });

  it("says what couldn't be read, and keeps the jobs last read", async () => {
    const p = phone();
    await p.k.myJobs(true);
    p.net.rule = () => "off";
    const d = await p.k.dayList(true);
    expect(d.note).toBe("No signal");
    expect(d.items.map((x: any) => x.title)).toContain("Book a walk with Forbes");
    p.net.rule = (r) => (r.url.includes("oauth2") ? 400 : undefined);
    expect((await p.again().dayList(false)).note).toBe("Couldn't read your email, calendar and tasks");
  });

  it("one email that couldn't be read is said, not taken for a clear day", async () => {
    const p = phone({ threads: { t1: {}, t2: {} } });
    p.net.rule = (r) => (/threads\/t2/.test(r.url) ? 500 : undefined);
    const d = await p.k.dayList(false);
    expect([d.note, d.unread]).toEqual(["Couldn't read your email", ["email"]]);
  });

  it("a stage moved on the phone shows in the saved lists too", async () => {
    const p = phone({ store: cards([card(6001)]) });
    await p.k.myJobs(false);
    vi.setSystemTime(NOW.getTime() + 60e3);
    await p.k.setStage(6001, "Estimating");
    expect((await p.k.myJobs(false)).find((j: any) => j.jobNumber === 6001).stage).toBe("Estimating");
    expect(p.again().savedJob(6001).stage).toBe("Estimating");
  });

  it("a job whose read fails once is read again; if it still fails the old copy stays and the list isn't kept for the day", async () => {
    const p = phone();
    let n = 0;
    p.net.rule = (r) => (r.url.endsWith("/projects/p2") && n++ === 0 ? 429 : undefined);
    expect((await p.k.myJobs(true)).every((j: any) => j.mine)).toBe(true);
    p.net.rule = (r) => (r.url.endsWith("/projects/p2") ? 429 : undefined);
    expect((await p.k.myJobs(true)).find((j: any) => j.jobNumber === 6002).mine).toBe(true);
    p.net.rule = () => undefined;
    vi.setSystemTime(NOW.getTime() + 6 * 60e3);
    const before = p.sent.length;
    await Promise.all([p.k.myJobs(false), p.k.myJobs(false), p.k.myJobs(false)]);
    expect(p.sent.length - before).toBe(1 + JOBS.length); // read again, and only once for the three
  });
});

describe("small things", () => {
  it("dials an extension after the number, and texts without it", () => {
    const { k } = phone();
    for (const x of ["303-555-0100 ext. 4471", "(303) 555-0100 x4471", "3035550100 #4471", "1-303-555-0100, 4471"]) { expect(k.telNumber(x)).toBe("3035550100,4471"); expect(k.smsNumber(x)).toBe("3035550100"); }
    expect(k.fmtPhone("303-555-0100x4471")).toBe("(303) 555-0100 ext. 4471");
    expect(k.telNumber("(303) 555-0100")).toBe("3035550100");
  });

  it("warns from two days before the app stops opening", () => {
    const { k } = phone();
    expect(k.expiry("")).toBeNull();
    expect(k.expiry("2026-12-25T01:10:00Z")).toEqual({ text: "Thursday, Dec 24 at 6:10 PM", soon: "" });
    expect(k.expiry("2026-12-24T01:10:00Z").soon).toBe("Keystone stops opening Wednesday at 6:10 PM. Plug into the PC and refresh it in Sideloadly before then.");
    expect(k.expiry("2026-12-22T01:10:00Z").soon).toContain("today at 6:10 PM");
  });

  it("reads what's still on the phone from the app, and nothing from an app that doesn't say", () => {
    const { k } = phone();
    expect(k.unsent("")).toEqual([]);
    expect(k.unsent("nonsense")).toEqual([]);
    expect(k.unsent(JSON.stringify([{ kind: "scan", job: 6001, name: "Forbes", count: 2 }, { kind: "photo", job: -3, name: "", count: 1 }, { kind: "scan", job: 1, count: 0 }])).map((x: any) => [x.job, x.title])).toEqual([[6001, "2 scans"], [-3, "1 photo"]]);
  });
});
