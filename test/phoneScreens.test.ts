import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * The phone app's screens (phone/assets/index.html) in a real browser at iPhone sizes, with a pretend `window.Native`
 * whose network is a small Homebase, Google and Gemini inside the page. Needs a Chromium (Playwright's, or CHROMIUM);
 * PHONE_SHOTS=<folder> saves a picture of each screen.
 */
const exe = [process.env.CHROMIUM, chromium.executablePath(), "/opt/pw-browsers/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
const PAGE = `file://${path.resolve(import.meta.dirname, "../phone/assets/index.html")}`;
const SHOTS = process.env.PHONE_SHOTS;
const MON = "2026-12-21T17:00:00Z"; // 10:00 in Denver
const SMALL = { width: 375, height: 667 }, BIG = { width: 393, height: 852 };

/** Runs in the page before it loads. `T` is what a test changes and reads. */
function native(saved: Record<string, string>) {
  const w = window as any;
  const store: Record<string, string> = { readAloud: "off", ...JSON.parse(sessionStorage.getItem("kv") || "null") ?? saved };
  const keep = () => sessionStorage.setItem("kv", JSON.stringify(store));
  const T = (w.T = {
    store, sent: [] as any[], opened: [] as string[], spoken: [] as string[], hears: [] as string[], listens: 0, photosDone: () => {}, scans: [] as any[], notes: [] as any[], events: [] as any[], ai: [] as any[], aiDelay: 0,
    offline: false, googleBad: false, mailBad: false, delay: {} as Record<string, number>, calendar: [] as any[], tasks: [] as any[], threads: {} as Record<string, any>,
    jobs: [["p1", 6001, "Forbes", "412 Maple St, Denver, CO", "Lead"], ["p2", 6002, "Whitlock", "5925 E Evans Ave, Denver, CO", "Estimating"], ["p3", 6003, "McCandless", "19 Foxtail Ln, Boulder, CO", "Proposal Submitted"]] as any[][],
  });
  const brief = (j: any[]) => ({ id: j[0], jobNumber: j[1], name: j[2], address: j[3], stage: j[4] });
  const answer = (r: any): any => {
    const u = new URL(r.url), body = r.body && /json/.test(r.headers["Content-Type"] || "") ? JSON.parse(r.body) : null, m = u.pathname.match(/\/projects\/(\w+)(\/\w+)?$/);
    if (/generativelanguage/.test(r.url)) return T.ai.length ? T.ai.shift() : { __status: 429 };
    if (/oauth2/.test(r.url)) return T.googleBad ? { __status: 400 } : { access_token: "at", expires_in: 3600 };
    if (/\/calendar\//.test(r.url)) { if (r.method === "POST") { T.events.push(body); return {}; } const a = Date.parse(u.searchParams.get("timeMin")!), b = Date.parse(u.searchParams.get("timeMax")!); return { items: T.calendar.filter((e) => Date.parse(e.end.dateTime) > a && Date.parse(e.start.dateTime) < b) }; }
    if (/tasks\.googleapis/.test(r.url)) return /@me\/lists/.test(r.url) ? { items: [{ id: "L" }] } : r.method === "PATCH" ? {} : { items: T.tasks };
    if (/\/threads\?/.test(r.url)) return T.mailBad ? { __status: 500 } : { threads: Object.keys(T.threads).map((id) => ({ id })) };
    if (/\/threads\//.test(r.url)) return T.threads[u.pathname.split("/").pop()!];
    if (/\/drive\//.test(r.url)) return { files: [] };
    if (/\/projects\?/.test(r.url)) { const q = (u.searchParams.get("q") || "").toLowerCase(); return { projects: T.jobs.filter((j) => !q || j.join(" ").toLowerCase().includes(q)).map(brief) }; }
    if (/vocabulary/.test(r.url)) return { stages: ["Lead", "Estimating", "Job Prep"] };
    if (m) {
      const j = T.jobs.find((x) => x[0] === m[1])!;
      if (m[2] === "/stage") { j[4] = body.stage; return {}; }
      if (m[2]) { if (r.method === "POST") { T.notes.push(body); return {}; } return { notes: [], activity: [] }; }
      return { project: { ...brief(j), people: { estimator: "Hunter Patterson" }, dates: { stageChanged: "2026-12-16T17:00:00Z" }, brief: { carrier: { name: "Example Mutual" } }, platform: { access: { lockboxCode: "4471", gateCode: "#0912", parking: "Alley behind the garage, not on the street" } }, contacts: [{ name: "Dana Forbes", roles: ["Homeowner"], mobile: "303-555-0100 ext. 4471", email: "dana@example.com" }] } };
    }
    return {};
  };
  const back = (id: string, r: any, ms = 0) => setTimeout(() => w.nativeDone(id, r), ms);
  w.Native = {
    platform: "ios", version: () => "1.0 (build 1)", get: (k: string) => store[k] ?? "", set: (k: string, v: string) => { if (v) store[k] = String(v); else delete store[k]; keep(); },
    http: (id: string, method: string, url: string, headers: string, body: string | null) => {
      const r = { method, url, headers: JSON.parse(headers), body }; T.sent.push(r);
      if (T.offline) return back(id, { error: "No connection. Check your signal and try again." });
      const a = answer(r), d = Object.entries(T.delay).find(([k]) => url.endsWith(k))?.[1] ?? (/generativelanguage/.test(url) ? T.aiDelay : 0);
      back(id, { status: a?.__status ?? 200, body: JSON.stringify(a ?? {}) }, d);
    },
    listen: (id: string) => { T.listens++; const t = T.hears.shift(); if (t !== undefined) back(id, { text: t }); },
    addPhotos: (id: string) => { T.photosDone = () => back(id, { uploaded: 2, failed: 0 }); }, speak: (t: string) => { T.spoken.push(t); setTimeout(() => w.onSpoken(), 0); }, quiet: () => {}, open: (u: string) => T.opened.push(u), pair: () => {},
    scan: (id: string, j: any) => { T.scans.push(j); back(id, { rooms: 0, sent: false }); },
  };
}

const setup = { homebase: { url: "https://hb.example", token: "tok" }, me: { name: "Hunter Patterson", email: "hunter@forefrontteam.com" }, google: { clientId: "i", clientSecret: "s", refreshToken: "r" }, gemini: { key: "k", model: "m1" }, contacts: [{ name: "Dana Forbes", emails: ["dana@example.com"], phones: [], jobs: [{ jobNumber: 6001, name: "Forbes", role: "Homeowner" }] }] };
const CARD = { jobNumber: 6001, name: "Forbes", label: "Forbes", folder: "6001 Forbes", address: "412 Maple St, Denver, CO", stage: "Lead", stageSince: "2026-12-16T17:00:00Z", access: { lockboxCode: "4470", gateCode: "#0911" }, team: { estimator: "Hunter Patterson" }, money: {}, insurance: { waitDays: 12, carrier: "Example Mutual" }, people: [{ name: "Dana Forbes", role: "Homeowner", phone: "3035550100", email: "dana@example.com" }, { name: "Alex Adjuster", role: "Adjuster", phone: "303-555-0142 x12", email: "" }], teamNotes: ["2026-12-18 Pat Example: Dry-out finished."], syncedAt: "2026-12-21T14:40:00Z" };
const saved = (extra: Record<string, string> = {}) => ({ setup: JSON.stringify(setup), jobCards: JSON.stringify({ at: Date.parse(MON), jobsFolder: "", jobs: [CARD, { ...CARD, jobNumber: 6003, name: "McCandless", label: "McCandless", address: "19 Foxtail Ln, Boulder, CO", stage: "Proposal Submitted", insurance: { waitDays: 9 } }] }), ...extra });
const ev = (title: string, day: string, h: number, location = "") => ({ summary: title, location, start: { dateTime: `${day}T${String(h).padStart(2, "0")}:00:00-07:00` }, end: { dateTime: `${day}T${String(h + 1).padStart(2, "0")}:00:00-07:00` } });
const thread = { messages: [{ internalDate: String(Date.parse(MON) - 36e5), snippet: "When can you start?", payload: { headers: [{ name: "From", value: "Dana <dana@example.com>" }, { name: "To", value: "hunter@forefrontteam.com" }, { name: "Subject", value: "Tile" }, { name: "Message-ID", value: "<m1@example.com>" }] } }] };

describe.skipIf(!exe)("the phone's screens", () => {
  let browser: Browser, page: Page, errors: string[] = [];
  beforeAll(async () => { browser = await chromium.launch({ executablePath: exe!, args: ["--disable-component-update"] }); });
  afterAll(async () => { await browser?.close(); });
  afterEach(async () => { await page?.context().close(); expect(errors).toEqual([]); });

  async function open(size = SMALL, o: { store?: Record<string, string>; before?: (T: any) => void } = {}) {
    errors = [];
    const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: "America/Denver" });
    page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.install({ time: new Date(MON) });
    await page.addInitScript(native, o.store ?? saved());
    if (o.before) await page.addInitScript(o.before.toString().replace(/^/, "(") .concat(")(window.T)"));
    await page.goto(PAGE);
    await settle();
    return page;
  }
  /** Lets timers of up to `ms` run in the page. */
  const settle = async (ms = 400) => { for (let i = 0; i < 4; i++) { await page.clock.runFor(ms / 4); await page.evaluate(() => 0); } };
  const T = <R>(f: (T: any) => R) => page.evaluate(`(${f.toString()})(window.T)`) as Promise<R>;
  const text = (s: string) => page.locator(s).innerText();
  const shot = async (name: string) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}-${page.viewportSize()!.width}.png`) }); } };
  const job = async (n = 6001) => { await page.evaluate(`void openJob(${n})`); await settle(); };
  /** Nothing is wider than the phone. */
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".view:not([hidden]) *, .sheet *")].every((e) => e.getBoundingClientRect().right <= innerWidth + 1))).toBe(true);

  const busyDay = (T: any) => {
    T.calendar = [{ summary: "Scope walk - Hendricks water loss, second visit", location: "2210 Sample Street, Denver", start: { dateTime: "2026-12-21T14:00:00-07:00" }, end: { dateTime: "2026-12-21T15:00:00-07:00" } }, { summary: "Office meeting", start: { dateTime: "2026-12-22T09:00:00-07:00" }, end: { dateTime: "2026-12-22T10:00:00-07:00" } }];
    T.tasks = [{ id: "t1", title: "Forbes - order tile", due: "2026-12-21T00:00:00Z" }];
  };

  it.each([["small", SMALL], ["larger", BIG]])("Home fits or scrolls to Jobs on a %s iPhone, with every notice showing", async (_n, size) => {
    await open(size, { store: saved({ expires: "2026-12-23T01:10:00Z", unsent: JSON.stringify([{ kind: "scan", job: 6001, name: "Forbes", count: 2 }, { kind: "photo", job: 6003, name: "McCandless", count: 4 }]), outbox: JSON.stringify([{ id: "x1", kind: "note", jobNumber: 6001, data: { body: "Gray grout." }, sig: "s", at: MON, stuck: true, problem: "Homebase: 422", tried: false }]) }), before: busyDay });
    await shot("home");
    const home = await text("#v-home");
    for (const x of ["stops opening tomorrow at 6:10 PM", "1 waiting to send", "2 scans and 4 photos not sent", "2:00 PM", "days quiet"]) expect(home).toContain(x);
    expect(await page.locator("#h-glance a[href^='tel:']").first().getAttribute("href")).toBe("tel:3035550142,12");
    await fits();
    await page.locator('#v-home [data-go="jobs"]').scrollIntoViewIfNeeded();
    const b = (await page.locator('#v-home [data-go="jobs"]').boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(size.height);
    await shot("home-bottom");
    await page.click('[data-n="here"]'); await shot("unsent");
    await page.click(".sheet [data-c='0']"); await settle();
    expect(await T((t) => t.scans)).toEqual([expect.objectContaining({ jobNumber: 6001, name: "Forbes" })]);
    await page.click('[data-n="wait"]'); await shot("waiting");
    expect(await text("#waitlist")).toContain("Not accepted: Homebase: 422");
    await page.click('[data-t="now"]'); await settle();
    expect(await text("#waitlist")).toBe("All sent.");
    expect(await T((t) => t.notes.length)).toBe(1);
  });

  it("Home moves on by itself: the walk that's over, a new day, and coming back to the app", async () => {
    await open(SMALL, { before: busyDay });
    expect(await text("#h-glance")).toContain("Scope walk - Hendricks");
    await page.clock.setSystemTime(new Date("2026-12-21T22:30:00Z")); // 3:30 pm: the walk is over
    await page.clock.runFor(61000); await settle();
    expect(await text("#h-glance")).toMatch(/NEXT\s+Tue 9:00 AM Office meeting/i);
    await T((t) => { t.calendar = [{ summary: "New walk", start: { dateTime: "2026-12-22T11:00:00-07:00" }, end: { dateTime: "2026-12-22T12:00:00-07:00" } }]; });
    await page.clock.setSystemTime(new Date("2026-12-22T15:00:00Z"));
    await page.evaluate("onForeground()"); await settle();
    expect(await text("#h-glance")).toMatch(/NEXT\s+11:00 AM New walk/i);
    expect(await text("#h-glance")).not.toContain("Hendricks");
  });

  it("no signal is never 'all clear', and clears up once signal is back", async () => {
    await open(SMALL, { store: { setup: JSON.stringify(setup) }, before: (t) => { t.offline = true; } });
    expect(await text("#h-day")).toBe("No signal");
    await page.click('[data-go="day"]'); await settle();
    expect(await text("#d-sub")).toBe("Monday · No signal");
    expect(await text("#day")).toContain("there may be things that aren't here");
    await shot("day-offline");
    await T((t) => { t.offline = false; });
    await page.clock.runFor(61000);
    await page.click('#v-day [data-go="home"]'); await settle();
    expect(await text("#h-day")).toMatch(/^\d things?$/);
    await T((t) => { t.googleBad = true; });
  });

  it.each([["small", SMALL], ["larger", BIG]])("a job opens at once from the phone, codes on top, with and without signal (%s)", async (_n, size) => {
    await open(size);
    await T((t) => { t.delay["/projects/p1"] = 3000; });
    await page.evaluate("void openJob(6001)");
    expect(await text(".codes")).toMatch(/Lockbox\s+4470\s+Gate\s+#0911/);
    expect(await text("#job-age")).toBe("As of 7:40 this morning. Checking Homebase…");
    await settle(3500);
    expect(await text(".codes")).toMatch(/Lockbox\s+4471\s+Gate\s+#0912/);
    await shot("job"); await fits();
    expect(await page.locator("#job a[href^='tel:']").first().getAttribute("href")).toBe("tel:3035550100,4471");
    expect(await page.locator("#job a[href^='sms:']").first().getAttribute("href")).toBe("sms:3035550100");
    await T((t) => { t.offline = true; });
    await page.clock.setSystemTime(new Date("2026-12-22T15:00:00Z"));
    await job();
    expect(await text(".codes")).toContain("4471");
    expect(await text("#job-age")).toBe("Couldn't reach Homebase. This is as of yesterday at 10:00 AM.");
    await shot("job-offline");
  });

  it("photos picked while the job is being read again still say how it went", async () => {
    await open(); await job();
    await page.click('[data-act="photos"]'); await settle();
    await page.evaluate("void refreshJob(6001)"); await settle();
    expect(await text("#photo-state")).toContain("Pick or take the photos");
    await T((t) => t.photosDone()); await settle();
    expect(await text("#photo-state")).toContain("2 photos added to #6001 Forbes");
  });

  it("a booking or a part that can't be read doesn't empty Home", async () => {
    await open(SMALL, { before: busyDay });
    await T((t) => { t.offline = true; });
    await page.evaluate("readAgain(); show('home')"); await settle();
    expect(await text("#h-glance")).toContain("Scope walk - Hendricks");
    expect(await text("#h-glance")).toContain("order tile");
    expect(await text("#h-day")).toContain("No signal");
    // Email fails but a new task arrives: the new one shows too.
    await T((t) => { t.offline = false; t.tasks.push({ id: "t2", title: "Whitlock - call back", due: "2026-12-21T00:00:00Z" }); t.delay = {}; });
    await page.evaluate("dayData.items.unshift({ id: 'e:old', kind: 'email', warn: true, title: 'Reply to Dana', sub: '' })");
    await T((t) => { t.mailBad = true; });
    await page.evaluate("readAgain(); show('day')"); await settle();
    const day = await text("#day");
    expect(day).toContain("Whitlock - call back");
    expect(day).toContain("Reply to Dana");
    expect(await text("#d-sub")).toContain("Couldn't read your email");
  });

  it("a slow job never replaces the one he opened after it", async () => {
    await open();
    await T((t) => { t.delay["/projects/p2"] = 3000; });
    await page.evaluate("void openJob(6002)");
    await job(6003); await settle(4000);
    expect(await text("#job h1")).toBe("#6003 McCandless");
    expect(await page.evaluate("jobOpen.jobNumber")).toBe(6003);
  });

  it("a note from the job page: his words, his Yes, no AI; with no signal it waits and goes once", async () => {
    await open();
    await job();
    await T((t) => { t.offline = true; t.hears = ["homeowner picked the gray grout"]; });
    await page.click('[data-act="note"]'); await settle();
    expect(await page.inputValue('.write [data-f="body"]')).toBe("Homeowner picked the gray grout");
    await shot("note");
    await page.click('.write [data-a="no"]');
    expect(await page.evaluate("K.outbox().length")).toBe(0);
    await page.click('[data-act="note"]'); await settle();
    await page.fill('.write [data-f="body"]', "Homeowner picked the gray grout.");
    await page.click('.write [data-a="yes"]'); await settle();
    expect(await text(".undo")).toBe("No signal. Note is saved on this phone and goes by itself.");
    expect(await text("#job-wait")).toContain("Homeowner picked the gray grout.");
    await shot("job-waiting");
    await T((t) => { t.offline = false; });
    await page.reload(); await settle(); await settle(); // (it looks in Homebase first, so a few requests one after another) the app was closed; it goes when opened again
    expect(await T((t) => t.notes)).toEqual([expect.objectContaining({ body: "Homeowner picked the gray grout." })]);
    expect(await T((t) => t.sent.some((r: any) => /generativelanguage/.test(r.url)))).toBe(false);
    expect(await page.locator('[data-n="wait"]').count()).toBe(0);
  });

  it("a waiting note goes by itself while the app stays open", async () => {
    await open(); await job();
    await T((t) => { t.offline = true; });
    await page.click('[data-act="note"]'); await page.fill('.write [data-f="body"]', "A"); await page.click('.write [data-a="yes"]'); await settle();
    await T((t) => { t.offline = false; });
    await page.clock.runFor(61000); await settle();
    expect(await T((t) => t.notes.length)).toBe(1);
    expect(await page.locator("#job-wait").isHidden()).toBe(true);
  });

  it("a call and a booking from the job page, without the AI", async () => {
    await open(SMALL); await job();
    await page.click('[data-act="call"]'); await shot("call"); await fits();
    await page.click('.write [data-a="yes"]');
    expect(await text(".write [data-m]")).toContain("what was said");
    await page.fill('.write [data-f="body"]', "Tile is in. She wants it Monday.");
    await page.click('.write [data-a="yes"]'); await settle();
    expect(await T((t) => t.notes)).toEqual([{ kind: "call", direction: "Outbound", who: "Dana Forbes", subject: "Tile is in", details: "Tile is in. She wants it Monday." }]);
    await page.click('[data-act="sched"]');
    await T((t) => { t.hears = ["Thursday from 10 to 12"]; });
    await page.click('.write [data-a="mic"]'); await settle(); await shot("book"); await fits();
    expect(await page.locator(".undo").count()).toBe(0);
    await page.click('.write [data-a="yes"]'); await settle();
    expect(await T((t) => t.events)).toEqual([expect.objectContaining({ summary: "Scope walk - Forbes", location: "412 Maple St, Denver, CO", start: { dateTime: "2026-12-24T10:00:00", timeZone: "America/Denver" }, end: { dateTime: "2026-12-24T12:00:00", timeZone: "America/Denver" } })]);
    expect(await T((t) => t.sent.some((r: any) => /generativelanguage/.test(r.url)))).toBe(false);
  });

  it("what he types while it's thinking stays in the box, and Cancel frees it", async () => {
    await open();
    await T((t) => { t.aiDelay = 20000; t.ai = [{ candidates: [{ content: { parts: [{ text: "late" }] } }] }]; });
    await page.click('[data-go="talk"]'); await page.click("#typebtn");
    const type = async (s: string) => { await page.fill("#text", s); await page.click("#typeform button"); await settle(); };
    await type("tell me something about grout");
    await type("Dana picked the oak floor");
    expect(await page.inputValue("#text")).toBe("Dana picked the oak floor");
    expect(await text("#talk")).toContain("Still working on the last one.");
    await shot("talk-busy");
    await page.click(".working button"); await settle();
    expect(await text("#talk")).toContain("Okay, I stopped.");
    await settle(24000);
    expect(await text("#talk")).not.toContain("late");
    // A Yes/No card can be answered by typing; anything else stays in the box.
    await type("schedule a scope walk with Forbes Thursday at 10");
    await type("make it 11");
    expect(await page.inputValue("#text")).toBe("make it 11");
    await type("yes but make it 11");
    expect(await T((t) => t.events.length)).toBe(0);
    await type("no");
    expect(await text("#talk")).toContain("Okay, I didn't add it.");
    expect(await T((t) => t.events.length)).toBe(0);
  });

  it("an address answer has a map link to tap, and the web address isn't read out", async () => {
    await open(SMALL, { store: saved({ readAloud: "on" }) });
    await page.evaluate(`send("address for Forbes")`); await settle();
    expect(await page.locator("#talk .ai a").getAttribute("href")).toMatch(/^https:\/\/maps\.google\.com\/\?q=412/);
    expect(await text("#talk .ai a")).toBe("Open in Maps");
    expect(await T((t) => t.spoken.at(-1))).toBe("Forbes (412 Maple St)\n412 Maple St, Denver, CO");
    expect((await page.evaluate("history") as any[]).map((h) => h.role)).toEqual(["user", "model"]);
    await shot("talk");
  });

  it("a ticked line stays ticked when another is taken off", async () => {
    await open(SMALL, { before: busyDay });
    await page.click('[data-go="day"]'); await settle();
    await shot("day");
    const tile = page.locator(".rowbtn", { hasText: "Forbes - order tile" });
    await tile.locator("input").check(); await settle();
    await page.locator("#day .rowbtn", { hasNotText: "order tile" }).first().locator(".x").click();
    expect(await tile.locator("input").isChecked()).toBe(true);
    expect(await tile.getAttribute("class")).toContain("done");
  });

  it("'Draft a reply' carries the conversation", async () => {
    await open(SMALL, { before: new Function("t", `t.threads = { th1: ${JSON.stringify(thread)} }`) as any });
    await page.click('[data-go="day"]'); await settle();
    await page.click('#day [data-open="0"]'); await page.click(".sheet [data-c='0']");
    expect(await page.evaluate("about.reply")).toEqual({ threadId: "th1", messageId: "<m1@example.com>", references: "", subject: "Tile", to: "dana@example.com" });
  });

  it("a job that isn't on the phone's list is found in Homebase, and Refresh is always there", async () => {
    await open(BIG);
    await page.click('[data-go="jobs"]'); await settle();
    expect(await page.locator("#j-refresh").isVisible()).toBe(true);
    await shot("jobs");
    await T((t) => { t.jobs.push(["p9", 6010, "Zimmerman", "1 New St, Denver, CO", "Lead"]); });
    await page.fill("#j-q", "Zimmer"); await settle(1200);
    expect(await text("#jobs")).toContain("#6010 Zimmerman");
    await page.fill("#j-q", "Nobody"); await settle(1200);
    expect(await text("#jobs")).toBe("No job matches that, here or in Homebase.");
    // With no signal the saved list still shows.
    await T((t) => { t.offline = true; });
    await page.fill("#j-q", ""); await page.click("#j-refresh"); await settle();
    expect(await text("#jobs")).toContain("These are the jobs saved on this phone.");
    expect(await text("#jobs")).toContain("#6001 Forbes");
  });

  it("a stage moved on the job page shows in Jobs and My day", async () => {
    await open();
    page.on("dialog", (d) => void d.accept());
    await job();
    await page.click('[data-act="stage"]'); await page.click('.sheet [data-s="Estimating"]'); await settle();
    await page.click('#v-job [data-go="jobs"]'); await settle();
    expect(await text('[data-job="6001"]')).toContain("Estimating");
    await page.click('#v-jobs [data-go="home"]'); await page.click('#v-home [data-go="day"]'); await settle();
    expect(await text("#day")).not.toContain("Book a walk with Forbes");
  });

  it("Settings says how long the app is good for, and an older app that can't say shows nothing", async () => {
    await open(SMALL, { store: saved({ expires: "2026-12-26T01:10:00Z" }) });
    await page.click('[data-go="menu"]');
    expect(await text("#s-expires")).toBe("The app is good until Friday, Dec 25 at 6:10 PM");
    await page.context().close();
    await open();
    expect(await text("#h-notices")).toBe("");
    await page.click('[data-go="menu"]');
    expect(await page.locator("#s-expires").isHidden()).toBe(true);
  });
});
