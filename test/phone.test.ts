import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { lockSetup, PAIR_TRIES, phoneSetup, servePairing } from "../src/workflows/phone.js";
import { testHub } from "./helpers.js";

const K = createRequire(import.meta.url)("../phone/assets/app.js");

/** What the phone app does with the laptop's locked setup and the typed code. */
function unlock(box: ReturnType<typeof lockSetup>, code: string) {
  const data = Buffer.from(box.data, "base64");
  const aes = createDecipheriv("aes-256-gcm", pbkdf2Sync(code, Buffer.from(box.salt, "base64"), box.rounds, 32, "sha256"), Buffer.from(box.iv, "base64"));
  aes.setAuthTag(data.subarray(data.length - 16));
  return JSON.parse(Buffer.concat([aes.update(data.subarray(0, data.length - 16)), aes.final()]).toString("utf8"));
}

describe("connecting the phone", () => {
  it("hands over the setup locked with the code: the right code opens it, a wrong one doesn't", async () => {
    const { hub } = testHub();
    const s = await servePairing(hub, { port: 0, code: "482913" });
    try {
      const box = await (await fetch(`http://127.0.0.1:${s.port}/pair`)).json();
      expect(JSON.stringify(box)).not.toContain("482913");
      expect(JSON.stringify(box)).not.toContain(hub.cfg.homebase.url);
      const setup = unlock(box, "482913");
      expect(setup).toMatchObject({ homebase: { url: hub.cfg.homebase.url }, me: { name: hub.cfg.homebase.me } });
      expect(() => unlock(box, "482914")).toThrow();
      expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toContain("Keystone for your phone");
      expect((await fetch(`http://127.0.0.1:${s.port}/pair`, { method: "POST" })).status).toBe(405);
    } finally {
      s.server.close();
    }
  });

  it("gives the locked keys only to the device Hunter says yes to, a few times, then closes", async () => {
    const { hub } = testHub();
    const asked: string[] = [], said: string[] = [];
    const s = await servePairing(hub, { port: 0, code: "482913", lingerMs: 50, say: (m) => said.push(m), approve: async (d) => { asked.push(d); return d !== "127.0.0.9"; } });
    const from = (localAddress: string) => new Promise<{ status: number; body: string }>((ok, bad) => {
      http.get({ host: "127.0.0.1", port: s.port, path: "/pair", localAddress, agent: false }, (res) => { let b = ""; res.on("data", (c) => (b += c)).on("end", () => ok({ status: res.statusCode!, body: b })); }).on("error", bad);
    });
    try {
      expect(await from("127.0.0.9")).toEqual({ status: 403, body: "" }); // a stranger, turned down at the laptop
      const mine = await from("127.0.0.1");
      expect(unlock(JSON.parse(mine.body), "482913").homebase.url).toBe(hub.cfg.homebase.url);
      expect(await from("127.0.0.8")).toEqual({ status: 403, body: "" }); // nobody else after that
      expect(asked).toEqual(["127.0.0.9", "127.0.0.1"]);
      for (let i = 1; i < PAIR_TRIES; i++) expect((await from("127.0.0.1")).status).toBe(200); // a mistyped code asks again
      expect((await from("127.0.0.1")).status).toBe(403);
      expect(said.join("\n")).toContain("127.0.0.8");
      await s.done;
    } finally {
      s.server.close();
    }
  });

  it("sends a copy of the contacts that have a number or an email", () => {
    const { hub } = testHub();
    expect(phoneSetup(hub).contacts.every((c) => c.name && (c.phones.length || c.emails.length))).toBe(true);
  });
});

describe("the phone app's logic", () => {
  const setup = { homebase: { url: "https://hb.example", token: "tok" }, me: { name: "Hunter Patterson", email: "hunter@example.com" }, google: { clientId: "id", clientSecret: "sec", refreshToken: "ref" }, gemini: { key: "k", model: "m1", fallbacks: ["m2"] }, contacts: [{ name: "Heather Hanley", company: "Westwind HOA", emails: ["heather@example.com"], phones: ["7205550142"], jobs: [{ jobNumber: 6001, name: "Forbes", role: "Property manager" }] }] };
  /** A phone with canned answers from Gemini (in order) and a pretend Homebase and Google. */
  function phone(answers: any[], yes = true) {
    const sent: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
    const store: Record<string, string> = { setup: JSON.stringify(setup) };
    const asked: string[] = [];
    const io = {
      get: (k: string) => store[k] ?? "",
      set: (k: string, v: string) => void (store[k] = v),
      confirm: async (title: string) => { asked.push(title); return yes; },
      http: async (r: any) => {
        sent.push(r);
        const ok = (o: unknown) => ({ status: 200, body: JSON.stringify(o) });
        if (r.url.includes("generativelanguage")) return ok({ candidates: [{ content: { role: "model", parts: answers.shift() } }] });
        if (r.url.includes("/projects?")) return ok({ projects: [{ id: "p1", jobNumber: 6001, name: "Forbes", address: "412 Maple St", stage: "Estimating" }] });
        if (r.url.includes("oauth2.googleapis.com")) return ok({ access_token: "at", expires_in: 3600 });
        return ok({ ok: true, contacts: [] });
      },
    };
    return { k: K.create(io), sent, asked };
  }

  it("turns a spoken update into a Homebase note, after a yes", async () => {
    const p = phone([[{ functionCall: { name: "find_jobs", args: { query: "Forbes" } } }], [{ functionCall: { name: "add_note", args: { jobNumber: 6001, body: "Homeowner approved the tile." } } }], [{ text: "Added the note to Forbes." }]]);
    const r = await p.k.ask("tell homebase the forbes homeowner approved the tile", []);
    expect(r.text).toBe("Added the note to Forbes.");
    expect(p.asked).toEqual(["Add this note to #6001 in Homebase?"]);
    const post = p.sent.find((x) => x.method === "POST" && x.url === "https://hb.example/api/v1/projects/p1/notes")!;
    expect(JSON.parse(post.body!)).toMatchObject({ body: "Homeowner approved the tile." });
    expect(post.headers).toMatchObject({ Authorization: "Bearer tok", "X-Acting-User-Email": "hunter@example.com" });
    expect(r.history.at(-1).role).toBe("model");
  });

  it("writes nothing when the answer is no", async () => {
    const p = phone([[{ functionCall: { name: "add_note", args: { jobNumber: 6001, body: "x" } } }], [{ text: "Okay, I left it." }]], false);
    await p.k.ask("add a note", []);
    expect(p.sent.some((x) => x.method === "POST" && x.url.includes("/notes"))).toBe(false);
  });

  it("finds a contact Hunter named in Keystone, with a tappable number", async () => {
    const p = phone([]);
    expect(await p.k.findContact("heather")).toEqual([expect.objectContaining({ name: "Heather Hanley", phones: ["(720) 555-0142"], from: "Keystone" })]);
  });

  it("email is a Gmail draft copied to the job's Homebase address, and calendar invites go out only after a yes", async () => {
    const p = phone([]);
    await p.k.gmailDraft({ to: ["dana@example.com"], subject: "Tile", body: "Hi Dana,\nThe tile is in.", jobNumber: 6001 });
    const d = p.sent.find((x) => x.url.endsWith("/users/me/drafts"))!;
    const raw = Buffer.from(JSON.parse(d.body!).message.raw, "base64url").toString("utf8");
    expect(raw).toContain("To: dana@example.com");
    expect(raw).toContain("Bcc: office+6001@forefrontteam.com");
    expect(p.sent.some((x) => /messages\/send/.test(x.url))).toBe(false);
    const no = phone([[{ functionCall: { name: "calendar_create", args: { title: "Forbes walk", start: "2026-11-12T10:00:00", end: "2026-11-12T11:00:00", attendees: ["dana@example.com"] } } }], [{ text: "Left it off." }]], false);
    await no.k.ask("set up a walk", []);
    expect(no.sent.some((x) => x.url.includes("calendar/v3"))).toBe(false);
  });

  it("changes a job's stage only after a yes, with Homebase's own stage name; Closed Lost stays on the laptop", async () => {
    const stageCalls: string[] = [];
    const mk = (answers: any[], yes: boolean) => {
      const p = phone(answers, yes);
      const http = (p.k as any);
      return { ...p, http };
    };
    const sent: any[] = [];
    const store: Record<string, string> = { setup: JSON.stringify(setup) };
    let yes = true;
    const io = {
      get: (k: string) => store[k] ?? "", set: (k: string, v: string) => void (store[k] = v), confirm: async (t: string) => { stageCalls.push(t); return yes; },
      http: async (r: any) => {
        sent.push(r);
        const ok = (o: unknown) => ({ status: 200, body: JSON.stringify(o) });
        if (r.url.endsWith("/vocabulary")) return ok({ stages: ["Lead", "Scope Walk Scheduled", "Estimating", "Closed Lost"] });
        if (r.url.includes("/projects?")) return ok({ projects: [{ id: "p1", jobNumber: "6001", name: "Forbes", stage: "Lead", address: { street: "412 Maple St", city: "Denver", state: "CO", zip: "80211" } }] });
        if (r.url.endsWith("/projects/p1")) return ok({ project: { id: "p1", jobNumber: "6001", name: "Forbes", stage: "Lead", people: { estimator: "Hunter Patterson" }, dates: { stageChanged: new Date(Date.now() - 5 * 864e5).toISOString() } } });
        return ok({ ok: true });
      },
    };
    void mk;
    const k = K.create(io);
    const tool = k.tools.find((t: any) => t.decl.name === "set_stage");
    expect(await tool.run({ jobNumber: 6001, stage: "scope walk scheduled" })).toMatchObject({ done: true, from: "Lead", to: "Scope Walk Scheduled" });
    expect(stageCalls).toEqual(["Move #6001 to Scope Walk Scheduled in Homebase?"]);
    expect(JSON.parse(sent.find((x) => x.method === "PATCH").body)).toEqual({ stage: "Scope Walk Scheduled", fromStage: "Lead" });
    yes = false;
    const before = sent.filter((x) => x.method === "PATCH").length;
    expect(await tool.run({ jobNumber: 6001, stage: "Estimating" })).toMatchObject({ done: false });
    expect((await tool.run({ jobNumber: 6001, stage: "Sold" })).error).toMatch(/isn't a Homebase stage/);
    await expect(k.setStage(6001, "Closed Lost")).rejects.toThrow(/laptop/);
    expect(sent.filter((x) => x.method === "PATCH").length).toBe(before);
    // The job list knows which jobs are his, shows the address as text, and is kept on the phone for the day.
    const jobs = await k.myJobs(true);
    expect(jobs).toEqual([expect.objectContaining({ jobNumber: 6001, mine: true, address: "412 Maple St, Denver, CO 80211", stage: "Lead" })]);
    expect(JSON.parse(store.myJobs).jobs).toHaveLength(1);
  });

  it("today's list keeps going when one part can't be read, and shop stock comes from the copy on the phone", async () => {
    const store: Record<string, string> = { setup: JSON.stringify({ ...setup, google: null, stock: [{ type: "LVP / LVT", product: "Sample plank", color: "Oak", amount: "20 boxes", location: "Shop", status: "", notes: "" }, { type: "Tile", product: "Sample tile", color: "Sand", amount: "", location: "Shop", status: "", notes: "" }] }) };
    const io = {
      get: (k: string) => store[k] ?? "", set: (k: string, v: string) => void (store[k] = v), confirm: async () => true,
      http: async (r: any) => {
        const ok = (o: unknown) => ({ status: 200, body: JSON.stringify(o) });
        if (r.url.includes("/projects?")) return ok({ projects: [{ id: "p1", jobNumber: "6001", name: "Forbes", stage: "Proposal Submitted" }, { id: "p2", jobNumber: "6002", name: "Tollas", stage: "Lead" }] });
        if (/\/projects\/p\d$/.test(r.url)) return ok({ project: { id: r.url.slice(-2), jobNumber: r.url.endsWith("p1") ? "6001" : "6002", name: r.url.endsWith("p1") ? "Forbes" : "Tollas", stage: r.url.endsWith("p1") ? "Proposal Submitted" : "Lead", people: { estimator: "Hunter Patterson" }, dates: { stageChanged: new Date(Date.now() - 3 * 864e5).toISOString() }, money: { proposalAmount: 18450 } } });
        return ok({});
      },
    };
    const k = K.create(io);
    const d = await k.today(true);
    expect(d.calendar.problem).toMatch(/Google isn't connected/);
    expect(d.tasks.problem).toMatch(/Google isn't connected/);
    expect(d.leads.items.map((j: any) => [j.jobNumber, j.days])).toEqual([[6002, 3]]);
    expect(d.proposals.items.map((j: any) => [j.jobNumber, j.proposalAmount])).toEqual([[6001, 18450]]);
    expect(k.findStock("lvp oak").map((x: any) => x.product)).toEqual(["Sample plank"]);
    expect(k.findStock("")).toHaveLength(2);
  });

  it("my day is one short list, most pressing first, and a line ticked off stays off for the day", async () => {
    const store: Record<string, string> = { setup: JSON.stringify({ ...setup, google: null }) };
    const io = {
      get: (k: string) => store[k] ?? "", set: (k: string, v: string) => void (store[k] = v), confirm: async () => true,
      http: async (r: any) => {
        const ok = (o: unknown) => ({ status: 200, body: JSON.stringify(o) });
        const P: Record<string, any> = { p1: ["6001", "Forbes", "Proposal Submitted", 6], p2: ["6002", "Tollas", "Lead", 3], p3: ["6003", "Greene", "Proposal Submitted", 1] };
        if (r.url.includes("/projects?")) return ok({ projects: Object.entries(P).map(([id, v]) => ({ id, jobNumber: v[0], name: v[1], stage: v[2] })) });
        const m = r.url.match(/\/projects\/(p\d)$/);
        if (m) { const v = P[m[1]]; return ok({ project: { id: m[1], jobNumber: v[0], name: v[1], stage: v[2], people: { estimator: "Hunter Patterson" }, dates: { stageChanged: new Date(Date.now() - v[3] * 864e5).toISOString() } } }); }
        return ok({});
      },
    };
    const k = K.create(io);
    const d = await k.dayList(true);
    expect(d.items.map((x: any) => [x.title, x.sub])).toEqual([["Book a walk with Tollas", "Lead · 3 days"], ["Follow up with Forbes", "Proposal out 6 days"], ["Follow up with Greene", "Proposal out 1 day"]]);
    expect(d.problems[0]).toMatch(/Google isn't connected/);
    k.markDone(d.items[0].id, true);
    expect((await k.dayList(false)).items.map((x: any) => x.jobNumber)).toEqual([6001, 6003]);
    k.markDone(d.items[0].id, false);
    expect((await k.dayList(false)).items).toHaveLength(3);
    // ✕ takes a line off for good (not just today); undo brings it back.
    k.removeItem(d.items[1], false);
    expect((await k.dayList(false)).items.map((x: any) => x.jobNumber)).toEqual([6002, 6003]);
    k.removeItem(d.items[1], true);
    expect((await k.dayList(false)).items).toHaveLength(3);
    // The laptop's job cards: a walk on the calendar and dashboard items he took off there drop off here too.
    store.jobCards = JSON.stringify({ at: Date.now(), jobs: [{ jobNumber: 6002, calendar: { walkedAt: "2026-11-30T17:00:00Z", nextAt: "", nextTitle: "" }, dismissed: [] }, { jobNumber: 6003, calendar: {}, dismissed: ["followup"] }] });
    const k2 = K.create(io);
    expect((await k2.dayList(false)).items.map((x: any) => x.jobNumber)).toEqual([6001]);
  });

  it("my day leaves out email that needs no answer and leads already walked or booked", () => {
    const k = K.create({ get: () => "", set: () => {}, confirm: async () => true, http: async () => ({ status: 200, body: "{}" }) });
    expect(k.noReply({ subject: "Re: Flooring", snippet: "Thanks Hunter!", fromEmail: "dana@example.com" }, [])).toBe(true);
    expect(k.noReply({ subject: "Automatic reply: Estimate", snippet: "I'm out", fromEmail: "a@example.com" }, [])).toBe(true);
    expect(k.noReply({ subject: "Envelope", snippet: "Please sign", fromEmail: "dse@docusign.net" }, [])).toBe(true);
    expect(k.noReply({ subject: "Re: Flooring", snippet: "Thanks, when can you start?", fromEmail: "dana@example.com" }, [])).toBe(false);
    const cards = [{ jobNumber: 7102, replyCheck: { subject: "Flooring", needsReply: false } }];
    expect(k.noReply({ subject: "RE: Flooring", snippet: "Here is the photo of the hallway as promised", fromEmail: "dana@example.com", jobNumber: 7102 }, cards)).toBe(true);
    const lead = { jobNumber: 7101, name: "Forbes", address: "412 Maple St, Denver" };
    expect(k.walkKnown(lead, null, [{ title: "Scope walk", location: "412 Maple Street" }])).toBe(true);
    expect(k.walkKnown(lead, null, [{ title: "Dentist", location: "" }])).toBe(false);
    const day = Date.parse("2026-12-01T12:00:00Z"), at = (h: number) => new Date(day + h * 3600e3).toISOString();
    // Taken off on the laptop: that email and older ones stay off; the next one in the conversation shows.
    expect([-1, 0, 1].map((h) => k.replyGone({ at: at(h) }, { dismissed: ["reply"], repliesGoneAt: at(0) }))).toEqual([true, true, false]);
    expect(k.replyGone({ at: at(0) }, { dismissed: ["reply"] })).toBe(false);
    expect(k.noReply({ subject: "RE: Flooring", snippet: "The ceiling is leaking", fromEmail: "dana@example.com", jobNumber: 7102, at: at(5) }, [{ jobNumber: 7102, replyCheck: { subject: "Flooring", needsReply: false, at: at(0) } }])).toBe(false);
    expect(k.walkKnown({ jobNumber: 1, name: "Ona", address: "4500 W 38th Ave, Denver" }, null, [{ title: "Scope walk", location: "4500 West 38th Avenue" }])).toBe(true);
    expect(k.walkKnown({ jobNumber: 1, name: "Ona", address: "5925 E Evans Ave" }, null, [{ title: "Scope walk", location: "5925 East Evans Avenue" }])).toBe(true);
    expect(k.walkKnown({ jobNumber: 1, name: "Ona", address: "1600 Court Pl" }, null, [{ title: "Scope walk", location: "1600 Court Place" }])).toBe(true);
    expect(k.walkKnown(lead, { calendar: { nextAt: new Date(Date.now() + 864e5).toISOString() } }, [])).toBe(true);
  });
});

describe("the phone's instant contact lookups", () => {
  const setup = { homebase: { url: "https://hb.example", token: "tok" }, me: { email: "hunter@example.com" }, contacts: [
    { name: "Heather Hanley", company: "Westwind HOA", emails: ["heather@example.com"], phones: ["7205550142"], jobs: [{ jobNumber: 6001, name: "Forbes", role: "Property manager" }] },
    { name: "Dana Forbes", emails: ["dana@example.com"], phones: ["3035550199"], jobs: [{ jobNumber: 6001, name: "Forbes", role: "Homeowner" }] },
    { name: "Alex Adjuster", company: "Example Mutual", emails: ["alex@carrier.example"], phones: [], jobs: [{ jobNumber: 6001, name: "Forbes", role: "Adjuster" }] },
  ] };
  const make = () => {
    const sent: string[] = [];
    const k = K.create({ get: (key: string) => (key === "setup" ? JSON.stringify(setup) : ""), set: () => {}, confirm: async () => true, http: async (r: any) => (sent.push(r.url), { status: 200, body: JSON.stringify({ contacts: [] }) }) });
    return { k, sent };
  };

  it("answers number and email questions from the phone's contacts, with no AI", async () => {
    const { k, sent } = make();
    expect((await k.quickContact("What's Heather's number?"))!.text).toBe("Heather Hanley (Westwind HOA, Property manager on Forbes): (720) 555-0142");
    expect((await k.quickContact("phone number for the Forbes homeowner"))!.text).toBe("Dana Forbes (Homeowner on Forbes): (303) 555-0199");
    expect((await k.quickContact("email for the forbes adjuster"))!.text).toBe("Alex Adjuster (Example Mutual, Adjuster on Forbes): alex@carrier.example");
    expect((await k.quickContact("how do I reach Dana"))!.text).toContain("(303) 555-0199 · dana@example.com");
    expect(sent.some((u) => u.includes("generativelanguage"))).toBe(false);
  });

  it("leaves everything else to the AI", async () => {
    const { k } = make();
    expect(await k.quickContact("tell homebase the forbes homeowner approved the tile")).toBeNull();
    expect(await k.quickContact("email Dana about the tile")).toBeNull();
    expect(await k.quickContact("what's Zed's number")).toBeNull(); // no one by that name: the AI gets a go
  });
});

describe("the phone answers what it can before asking the AI", () => {
  const setup = { homebase: { url: "https://hb.example", token: "tok" }, me: { name: "Hunter Patterson", email: "hunter@example.com" }, google: { clientId: "id", clientSecret: "sec", refreshToken: "ref" }, gemini: { key: "k", model: "m1" }, contacts: [] };
  const projects = [
    { id: "p1", jobNumber: 6001, name: "Forbes", address: { street: "412 Maple St", city: "Denver", state: "CO", zip: "80211" }, stage: "Estimating" },
    { id: "p2", jobNumber: 6002, name: "LCP Development", address: { street: "5925 E Evans Ave", unit: "#302", city: "Denver", state: "CO" }, stage: "Proposal Submitted" },
    { id: "p3", jobNumber: 6003, name: "LCP Development", address: { street: "5925 E Evans Ave", unit: "#114", city: "Denver", state: "CO" }, stage: "Estimating" },
  ];
  function make(yes = true) {
    const sent: any[] = [];
    const asked: { title: string; lines: string[] }[] = [];
    const io = {
      get: (k: string) => (k === "setup" ? JSON.stringify(setup) : ""),
      set: () => {},
      confirm: async (title: string, lines: string[]) => (asked.push({ title, lines }), yes),
      http: async (r: any) => {
        sent.push(r);
        const ok = (o: unknown) => ({ status: 200, body: JSON.stringify(o) });
        if (r.url.includes("generativelanguage")) throw new Error("the AI shouldn't be asked");
        if (r.url.includes("oauth2.googleapis.com")) return ok({ access_token: "at", expires_in: 3600 });
        if (r.url.includes("/calendar/v3/") && r.method === "GET") return ok({ items: [{ summary: "Scope walk - Forbes", start: { dateTime: "2026-12-03T10:00:00-07:00" }, end: { dateTime: "2026-12-03T11:00:00-07:00" }, location: "412 Maple St, Denver" }] });
        if (r.url.includes("/calendar/v3/")) return ok({ htmlLink: "https://cal/x" });
        if (r.url.includes("tasks.googleapis.com") && r.url.includes("/lists?")) return ok({ items: [{ id: "L" }] });
        if (r.url.includes("tasks.googleapis.com")) return ok({ items: [{ id: "t1", title: "Forbes - order tile", due: "2020-01-01T00:00:00Z" }] });
        if (r.url.includes("/projects?")) { const q = new URL(r.url).searchParams.get("q")?.toLowerCase() ?? ""; return ok({ projects: projects.filter((p) => !q || JSON.stringify(p).toLowerCase().includes(q)) }); }
        if (r.url.endsWith("/projects/p1")) return ok({ project: { ...projects[0], platform: { access: { lockboxCode: "4471", gateCode: null } }, brief: { claimNumber: "CL-9", carrier: { name: "Example Mutual" }, adjuster1: { name: "Alex Adjuster", phone: "3035550100", email: "alex@carrier.example" } }, contacts: [{ name: "Dana Forbes", roles: ["Homeowner"], mobile: "3035550199", email: "dana@example.com" }], people: { projectManager: "Shannon Hoag" } } });
        return ok({ contacts: [] });
      },
    };
    return { k: K.create(io), sent, asked };
  }

  it("reads dates and times the way Hunter says them", () => {
    const { k } = make();
    const now = new Date("2026-11-30T17:00:00Z"); // a Monday in Denver
    expect(k.parseDay("today", now)).toBe("2026-11-30");
    expect(k.parseDay("tomorrow", now)).toBe("2026-12-01");
    expect(k.parseDay("thursday at 10", now)).toBe("2026-12-03");
    expect(k.parseDay("next monday", now)).toBe("2026-12-07");
    expect(k.parseDay("12/4", now)).toBe("2026-12-04");
    expect(k.parseDay("Jan 5", now)).toBe("2027-01-05");
    expect(k.parseTime("at 10")).toBe("10:00");
    expect(k.parseTime("at 2")).toBe("14:00");
    expect(k.parseTime("at 9:30 am")).toBe("09:30");
    expect(k.parseTime("3pm")).toBe("15:00");
    expect(k.parseTime("noon")).toBe("12:00");
  });

  it("answers job questions straight from Homebase", async () => {
    const { k } = make();
    expect((await k.quick("What's the lockbox code at Forbes?"))!.text).toBe("Forbes (412 Maple St)\n4471");
    expect((await k.quick("gate code for forbes"))!.text).toContain("No gate code in Homebase");
    expect((await k.quick("address for the Forbes job"))!.text).toContain("412 Maple St, Denver, CO 80211\nhttps://maps.google.com/?q=");
    expect((await k.quick("who's the adjuster on Forbes"))!.text).toContain("Alex Adjuster · (303) 555-0100 · alex@carrier.example");
    expect((await k.quick("claim number for 6001"))!.text).toContain("Claim #: CL-9");
    expect((await k.quick("who's the PM on Forbes"))!.text).toContain("Shannon Hoag");
    // Two jobs fit: it asks which, instead of guessing.
    expect((await k.quick("lockbox code for LCP Evans"))!.text).toMatch(/^Which one\?\n• LCP Development: 5925 E Evans Ave #302/);
  });

  it("reads the calendar and tasks, and books a time after a yes", async () => {
    const { k, sent, asked } = make();
    expect((await k.quick("what's on my calendar thursday"))!.text).toMatch(/Scope walk - Forbes \(412 Maple St\)/);
    expect((await k.quick("my tasks"))!.text).toContain("Forbes - order tile (overdue)");
    const r = await k.quick("schedule a scope walk with Forbes thursday at 10");
    expect(asked.at(-1)!.title).toBe("Add this to your calendar?");
    expect(asked.at(-1)!.lines[0]).toBe("Scope walk - Forbes");
    expect(r!.text).toMatch(/^Added: Scope walk - Forbes, Thursday/);
    const post = sent.find((x) => x.method === "POST" && x.url.includes("/calendar/v3/"));
    const ev = JSON.parse(post.body);
    expect(ev).toMatchObject({ summary: "Scope walk - Forbes", location: "412 Maple St, Denver, CO 80211", start: { timeZone: "America/Denver" } });
    expect(ev.start.dateTime).toMatch(/T10:00:00$/);
    expect(ev.end.dateTime).toMatch(/T11:00:00$/);
  });

  it("writes nothing on a no, and leaves actions and anything unclear to the AI", async () => {
    const { k, sent } = make(false);
    expect((await k.quick("book a walk with Forbes tomorrow at 2"))!.text).toBe("Okay, I didn't add it.");
    expect(sent.some((x) => x.method === "POST" && !x.url.includes("oauth2.googleapis.com"))).toBe(false); // signing in to Google isn't a write
    expect(await k.quick("add a note to Forbes that the lockbox code changed to 1234")).toBeNull();
    expect(await k.quick("email the Forbes adjuster for an update")).toBeNull();
    expect(await k.quick("schedule a walk with Forbes")).toBeNull(); // no day or time: the AI asks
    expect(await k.quick("lockbox code for Zebulon")).toBeNull(); // no such job
  });
});

describe("the phone works from the job cards in Google Drive", () => {
  const setup = { homebase: { url: "https://hb.example", token: "tok" }, me: { name: "Hunter Patterson", email: "hunter@example.com" }, google: { clientId: "id", clientSecret: "sec", refreshToken: "ref" }, contacts: [] };
  const index = { jobs: [
    { jobNumber: 6001, name: "Forbes", label: "Forbes", folder: "6001 Forbes", address: "412 Maple St, Denver, CO 80211", stage: "Estimating", access: { lockboxCode: "4471" }, team: { projectManager: "Shannon Hoag" }, money: { proposal: 18450, contract: null }, insurance: { carrier: "Example Mutual", claimNumber: "CL-9", waitDays: 12, waitSince: "estimate sent, no word since" },
      people: [{ name: "Dana Forbes", role: "Homeowner", phone: "3035550199", email: "dana@example.com", company: "" }, { name: "Alex Adjuster", role: "Adjuster", phone: "3035550100", email: "alex@carrier.example", company: "Example Mutual" }] },
  ] };
  function make(o: { gate?: string } = {}) {
    const sent: any[] = [];
    const store: Record<string, string> = { setup: JSON.stringify(setup) };
    const io = {
      get: (k: string) => store[k] ?? "",
      set: (k: string, v: string) => void (store[k] = v),
      confirm: async () => true,
      http: async (r: any) => {
        sent.push(r);
        const ok = (x: unknown) => ({ status: 200, body: JSON.stringify(x) });
        if (r.url.includes("oauth2.googleapis.com")) return ok({ access_token: "at", expires_in: 3600 });
        if (r.url.includes("/drive/v3/files?") && r.method === "GET") {
          const q = new URL(r.url).searchParams.get("q") ?? "";
          if (q.includes("keystone-jobs.json")) return ok({ files: [{ id: "IDX", parents: ["JOBS"] }] });
          if (q.includes("name = '6001 Forbes'") && q.includes("'JOBS' in parents")) return ok({ files: [{ id: "F6001" }] });
          if (q.includes("name = 'phone'")) return ok({ files: [] });
          return ok({ files: [] });
        }
        if (r.url.includes("/drive/v3/files/IDX?alt=media")) return ok(index);
        if (r.url.includes("/drive/v3/files?") && r.method === "POST") return ok({ id: "PHONE6001" });
        if (r.url.includes("/upload/drive/v3/files")) return ok({ id: "NEWFILE" });
        if (r.url.includes("/projects?")) return ok({ projects: [{ id: "p1", jobNumber: 6001, name: "Forbes", address: "412 Maple St", stage: "Estimating" }] });
        if (r.url.endsWith("/projects/p1")) return ok({ project: { jobNumber: 6001, name: "Forbes", platform: { access: { gateCode: o.gate ?? null } } } });
        if (r.url.includes("generativelanguage")) throw new Error("the AI shouldn't be asked");
        return ok({ ok: true, contacts: [] });
      },
    };
    return { k: K.create(io), sent };
  }

  it("answers from Drive without asking Homebase", async () => {
    const { k, sent } = make();
    expect((await k.quick("lockbox code at Forbes"))!.text).toBe("Forbes (412 Maple St)\n4471");
    expect((await k.quick("who's the PM on Forbes"))!.text).toContain("Shannon Hoag");
    expect((await k.quick("what's Dana's number"))!.text).toContain("Dana Forbes (Homeowner on Forbes): (303) 555-0199");
    expect(sent.some((x) => x.url.startsWith("https://hb.example"))).toBe(false);
    // The cards are kept on the phone for a while: asking again doesn't read Drive again.
    const reads = sent.filter((x) => x.url.includes("IDX?alt=media")).length;
    await k.quick("lockbox code at Forbes");
    expect(sent.filter((x) => x.url.includes("IDX?alt=media")).length).toBe(reads);
  });

  it("asks Homebase when the card hasn't got the answer", async () => {
    const { k, sent } = make({ gate: "#9911" });
    expect((await k.quick("gate code for Forbes"))!.text).toBe("Forbes (412 Maple St)\n#9911");
    expect(sent.some((x) => x.url === "https://hb.example/api/v1/projects/p1")).toBe(true);
  });

  it("puts the top of the day and the claims waiting on adjusters on the home screen", async () => {
    const { k } = make();
    const g = await k.homeSummary({ items: [{ title: "Reply to Dana", warn: true }, { title: "B" }, { title: "C" }, { title: "D" }] });
    expect(g.top.map((x: any) => x.title)).toEqual(["Reply to Dana", "B", "C"]);
    expect(g.insurance).toEqual([{ jobNumber: 6001, name: "Forbes", days: 12, since: "estimate sent, no word since", adjuster: expect.objectContaining({ name: "Alex Adjuster", phone: "3035550100" }) }]);
  });

  it("saves a note in the job's Drive folder as well as Homebase", async () => {
    const { k, sent } = make();
    const t = k.tools.find((x: any) => x.decl.name === "add_note");
    const r = await t.run({ jobNumber: 6001, body: "Homeowner picked the gray LVP." });
    expect(r).not.toMatchObject({ done: false });
    expect(sent.some((x) => x.method === "POST" && x.url === "https://hb.example/api/v1/projects/p1/notes")).toBe(true);
    const mk = sent.find((x) => x.method === "POST" && x.url.includes("/drive/v3/files?"));
    expect(JSON.parse(mk.body)).toMatchObject({ name: "phone", parents: ["F6001"] });
    const up = sent.find((x) => x.url.includes("/upload/drive/v3/files"));
    expect(up.body).toContain('"parents":["PHONE6001"]');
    expect(up.body).toContain('"kind":"note","text":"Homeowner picked the gray LVP."');
  });
});
