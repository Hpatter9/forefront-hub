/** The desktop page (src/server/ui.html) in a real browser against a mock-mode server: made-up data, nothing outside
 *  this computer is reached (every other address is blocked). DESK_UI=<file> tries another copy of the page. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HUB_ROOT } from "../src/core/config.js";

/** Chromium: Playwright's own, or one already on this machine (/opt/pw-browsers). */
function browserPath(): string | undefined {
  const own = chromium.executablePath();
  if (own && existsSync(own)) return own;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  if (!existsSync(root)) return undefined;
  return readdirSync(root)
    .flatMap((d) => ["chrome-linux64/chrome", "chrome-linux/chrome"].map((x) => path.join(root, d, x)))
    .find((x) => existsSync(x));
}
const exe = browserPath();
if (!exe) console.warn("desk-page.test.ts skipped: no Chromium on this computer (npx playwright install chromium).");

const freePort = () =>
  new Promise<number>((ok) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => ok(port));
    });
  });

type Mock = (body: any, url: URL, method: string) => unknown;
const HOLD = Symbol("never answers");
const fail = (status: number, error?: string) => ({ __status: status, ...(error ? { error } : {}) });

describe.skipIf(!exe)("the desktop page", () => {
  let server: ChildProcess, browser: Browser, base = "", page: Page;
  let calls: { method: string; path: string; body: any }[] = [];

  beforeAll(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "desk-page-"));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--import", "tsx", "src/server/main.ts"], {
      cwd: HUB_ROOT,
      env: {
        ...process.env, HUB_MODE: "mock", HUB_PORT: String(port), HUB_HOST: "127.0.0.1", HUB_DATA_DIR: path.join(root, "data"), JOBS_ROOT: path.join(root, "jobs"),
        DOWNLOADS_DIR: path.join(root, "Downloads"), GEMINI_FREE_API_KEY: "", GEMINI_API_KEY: "", ANTHROPIC_API_KEY: "", IPHONE_AUTO_BACKUP: "off", TZ: "America/Denver",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((ok, no) => {
      let out = "";
      const see = (d: Buffer) => { out += d; if (/running at/i.test(out)) ok(); };
      server.stdout!.on("data", see); server.stderr!.on("data", see);
      server.on("exit", (c) => no(new Error(`the server stopped (${c}): ${out}`)));
    });
    browser = await chromium.launch({ executablePath: exe });
  }, 90_000);
  afterAll(async () => { await browser?.close(); server?.kill(); });
  afterEach(async () => { await page?.context().close(); });

  /** Opens the page. `mocks` answers some addresses itself ("POST /api/x" or a RegExp source after the method). */
  async function open(mocks: Record<string, Mock> = {}, o: { width?: number; height?: number } = {}) {
    calls = [];
    const ctx = await browser.newContext({ viewport: { width: o.width ?? 1440, height: o.height ?? 900 }, timezoneId: "America/Denver", locale: "en-US" });
    await ctx.route("**/*", async (route) => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      if (url.origin !== base) return route.abort();
      if (url.pathname === "/" && process.env.DESK_UI) return route.fulfill({ contentType: "text/html", body: readFileSync(process.env.DESK_UI, "utf8") });
      const body = (() => { try { return req.postDataJSON(); } catch { return null; } })();
      if (method !== "GET") calls.push({ method, path: url.pathname, body });
      for (const [k, fn] of Object.entries(mocks)) {
        const [m, p] = k.split(" ");
        if (m !== method || !new RegExp(`^${p}$`).test(url.pathname)) continue;
        const r = (await fn(body, url, method)) as any;
        if (r === HOLD) return;
        if (r === "down") return route.abort();
        const { __status, ...rest } = r && !Array.isArray(r) ? r : { __status: undefined, ...r };
        return route.fulfill({ status: __status ?? 200, contentType: "application/json", body: JSON.stringify(Array.isArray(r) ? r : rest) }).catch(() => {});
      }
      return route.continue();
    });
    page = await ctx.newPage();
    page.on("dialog", (d) => void d.accept());
    await page.goto(base);
    await page.waitForSelector("#today .todayhead");
    await page.waitForFunction("jobs.length > 0");
    await page.addStyleTag({ content: ".ms { width: 1em; overflow: hidden }" }); // the icon font isn't reachable here: its names would be drawn as words
    return page;
  }
  const js = <T = unknown>(code: string) => page.evaluate(code) as Promise<T>;
  const event = (e: unknown) => js(`es.onmessage({ data: ${JSON.stringify(JSON.stringify(e))} })`);
  const visible = (sel: string) => page.locator(sel).isVisible();
  const thread = (id: string, messages: any[]) => ({ id, subject: messages[0].subject, labels: [], labelIds: ["INBOX"], jobs: [], messages: messages.map((m, i) => ({ id: `${id}-m${i}`, threadId: id, to: ["hunter@forefrontteam.com"], cc: [], date: "2026-11-05T21:10:00Z", attachments: [], body: "", ...m })) });

  describe("typed text survives redraws", () => {
    it("the dashboard's task and note boxes", async () => {
      await open();
      await page.fill("#dash-tk-title", "Call the sample customer");
      await js("loadToday()");
      expect(await page.inputValue("#dash-tk-title")).toBe("Call the sample customer");
      expect(await js("document.activeElement.id")).toBe("dash-tk-title");
    });
    it("a dashboard refresh that fails leaves the dashboard up", async () => {
      let down = false;
      await open({ "GET /api/dashboard": async (_b, u) => (down ? fail(500, "nope") : (await fetch(`${base}${u.pathname}`)).json()) });
      down = true;
      await page.fill("#dash-tk-title", "Order tile");
      await js("loadToday()");
      expect(await page.inputValue("#dash-tk-title")).toBe("Order tile");
    });
    it("a job's Details boxes and its timeline note", async () => {
      await open();
      await js("showTab('jobs'), openJob(9001)");
      await page.waitForSelector("#jobbody");
      await js("jobTab = 'details', renderJob()");
      const box = page.locator("#jobbody input[data-key=claimNumber]");
      await box.fill("EX-99999");
      await js("openJob(9001, true)");
      expect(await box.inputValue()).toBe("EX-99999");
      expect(await page.locator("#savebtn").isEnabled()).toBe(true);
      await js("jobTab = 'timeline', renderJob()");
      await page.fill("#tl-note", "Half a note");
      await js("openJob(9001, true)");
      expect(await page.inputValue("#tl-note")).toBe("Half a note");
      // Another job doesn't show it; coming back does.
      await js("openJob(9002)");
      expect(await page.inputValue("#tl-note")).toBe("");
      await js("openJob(9001)");
      expect(await page.inputValue("#tl-note")).toBe("Half a note");
    });
    it("a No on the note's card, or a failed save, leaves the note in its box", async () => {
      let id = 0;
      await open({ "POST /api/jobs/9001/note": () => ({ taskId: `t${++id}` }) });
      await js("showTab('jobs'), openJob(9001)");
      await page.waitForSelector("#tl-note, #jobbody");
      await js("jobTab = 'timeline', renderJob()");
      await page.fill("#tl-note", "Tile is in");
      await page.click("#job [data-act=note]");
      await expect.poll(() => calls.length).toBe(1);
      await expect.poll(() => js("waitingTasks.size")).toBe(1);
      await event({ type: "task", id: "t1", label: "Note", state: "done", declined: true });
      expect(await page.inputValue("#tl-note")).toBe("Tile is in");
      await page.click("#job [data-act=note]");
      await expect.poll(() => calls.length).toBe(2);
      await expect.poll(() => js("waitingTasks.size")).toBe(1);
      await event({ type: "task", id: "t2", label: "Note", state: "error", error: "Homebase is down" });
      expect(await page.inputValue("#tl-note")).toBe("Tile is in");
      await page.click("#job [data-act=note]");
      await expect.poll(() => calls.length).toBe(3);
      await expect.poll(() => js("waitingTasks.size")).toBe(1);
      await event({ type: "task", id: "t3", label: "Note", state: "done" });
      expect(await page.inputValue("#tl-note")).toBe("");
    });
    it("with the real server: No keeps the note (as he fixed it on the card), Yes adds it and empties the box", async () => {
      await open();
      await js("showTab('jobs'), openJob(9001)");
      await js("jobTab = 'timeline', renderJob()");
      await page.fill("#tl-note", "Tile is inn");
      await page.click("#job [data-act=note]");
      await page.locator("#ap-text").waitFor();
      await page.fill("#ap-text", "Tile is in");
      await page.click("#ap-no");
      await expect.poll(() => page.locator("#snack").innerText().catch(() => "")).toContain("What you typed is still there");
      expect(await page.inputValue("#tl-note")).toBe("Tile is in");
      await page.click("#job [data-act=note]");
      await page.locator("#ap-text").waitFor();
      await page.click("#ap-yes");
      await expect.poll(() => page.inputValue("#tl-note")).toBe("");
    });
    it("an adjuster Homebase refuses comes back in the box", async () => {
      await open({ "POST /api/jobs/9001/adjuster": () => ({ taskId: "adj1" }) });
      await js("showTab('jobs'), openJob(9001)");
      await page.waitForSelector("#jobbody");
      await js("openAdjuster(2)");
      await page.fill("#adj-first", "Alex"); await page.fill("#adj-last", "Example"); await page.press("#adj-last", "Enter");
      await expect.poll(() => calls.at(-1)?.body?.last).toBe("Example");
      expect(calls.at(-1)!.body.slot).toBe(2);
      await event({ type: "task", id: "adj1", label: "Set adjuster", state: "error", error: "Homebase refused the adjuster" });
      await expect.poll(async () => [await visible("#adjdlg"), await page.inputValue("#adj-first")]).toEqual([true, "Alex"]);
    });
    it("Details: a No keeps the edit, and after a save Homebase's own way of writing it shows", async () => {
      let phone = "303-555-0101", id = 0;
      await open({
        "GET /api/jobs/9001": async (_b, u) => { const v = (await (await fetch(`${base}${u.pathname}`)).json()) as any; v.customer.phone = phone; return v; },
        "POST /api/jobs/9001/contact": () => ({ taskId: `c${++id}` }),
      });
      await js("showTab('jobs'), openJob(9001)");
      await page.waitForSelector("#jobbody");
      await js("jobTab = 'details', renderJob()");
      await page.fill("#c-phone", "3035550199");
      await page.click("#savebtn");
      await expect.poll(() => id).toBe(1);
      await event({ type: "task", id: "c1", label: "Update", state: "done", declined: true });
      await js("openJob(9001, true)");
      expect(await page.inputValue("#c-phone")).toBe("3035550199");
      await page.click("#savebtn");
      await expect.poll(() => id).toBe(2);
      phone = "303-555-0199";
      await event({ type: "task", id: "c2", label: "Update", state: "done" });
      await js("openJob(9001, true)");
      expect(await page.inputValue("#c-phone")).toBe("303-555-0199");
      expect(await page.locator("#savebtn").isEnabled()).toBe(false);
    });
    it("a pick half typed under one finish stays when another finish changes", async () => {
      const cat = (id: string) => ({ id, name: `Finish ${id}`, unit: "SF", quantity: 10, budgetPerUnit: 5, budgetTotal: 50, status: "open", picks: [] });
      await open({ "GET /api/jobs/9001/selections": () => ({ hasEstimate: true, claude: false, summary: { budget: 100, picked: 0, diff: 0, open: 2, count: 2 }, categories: [cat("a"), cat("b")] }), "POST /api/jobs/9001/selections/pick": () => ({}) });
      await js("showTab('jobs'), openJob(9001)");
      await js("jobTab = 'selections', renderJob()");
      await page.fill("[data-cat=a] [name=url]", "Oak plank");
      await page.fill("[data-cat=b] [name=url]", "White tile");
      await page.press("[data-cat=b] [name=url]", "Enter");
      await expect.poll(() => calls.length).toBe(1);
      await expect.poll(() => page.locator("[data-cat=b] [name=url]").inputValue()).toBe("");
      expect(await page.inputValue("[data-cat=a] [name=url]")).toBe("Oak plank");
    });
    it("the Estimator's note is kept per job until it has been sent", async () => {
      await open({ "POST /api/jobs/9001/drive-send": () => ({ taskId: "d1" }) });
      await js("showTab('est'), openEst(9001)");
      await page.waitForSelector("#ho-note");
      await page.fill("#ho-note", "Only the bathroom");
      await js("openEst(9002)");
      await expect.poll(() => js("estData?.job.jobNumber")).toBe(9002);
      expect(await page.inputValue("#ho-note")).toBe("");
      await js("openEst(9001)");
      await expect.poll(() => js("estData?.job.jobNumber")).toBe(9001);
      expect(await page.inputValue("#ho-note")).toBe("Only the bathroom");
      await js("renderHandoff(estData)");
      expect(await page.inputValue("#ho-note")).toBe("Only the bathroom");
    });
  });

  describe("dialogs and the calendar", () => {
    const ev = { id: "e1", calendarId: "primary", title: "Conference", start: "2026-12-14", end: "2026-12-18", allDay: true, writable: true, color: "#5b8def" };
    it("Enter in an event's title saves it; it doesn't delete it", async () => {
      await open({ "PATCH /api/cal/.*": () => ({}), "DELETE /api/cal/.*": () => ({}) });
      await js(`openEvent(${JSON.stringify({ ...ev, allDay: false, start: "2026-12-14T17:07:00Z", end: "2026-12-14T18:07:00Z" })})`);
      await page.fill("#ev-title", "Walk at the sample house");
      await page.press("#ev-title", "Enter");
      await expect.poll(() => calls.filter((c) => c.path.startsWith("/api/cal/")).length).toBe(1);
      expect(calls.find((c) => c.path.startsWith("/api/cal/"))!.method).toBe("PATCH");
    });
    it("a new title on a four-day event leaves its days alone, and moving it keeps four days", async () => {
      await open({ "PATCH /api/cal/.*": () => ({}) });
      await js(`openEvent(${JSON.stringify(ev)})`);
      await page.fill("#ev-title", "Trade show");
      await page.press("#ev-title", "Enter");
      await expect.poll(() => calls.length).toBe(1);
      expect(calls[0].body.title).toBe("Trade show");
      expect(calls[0].body.end).toBeUndefined();
      await js(`openEvent(${JSON.stringify(ev)})`);
      await page.fill("#ev-date", "2026-12-21");
      await page.dispatchEvent("#ev-date", "change");
      await page.press("#ev-title", "Enter");
      await expect.poll(() => calls.length).toBe(2);
      expect(calls[1].body).toMatchObject({ start: "2026-12-21", end: "2026-12-25", allDay: true });
    });
    it("Esc after a save doesn't save again, and a save that fails brings the box back", async () => {
      let bad = false;
      await open({ "PATCH /api/cal/.*": () => (bad ? fail(500, "Google is busy") : {}) });
      await js(`openEvent(${JSON.stringify(ev)})`);
      await page.press("#ev-title", "Enter");
      await expect.poll(() => calls.length).toBe(1);
      await js(`openEvent(${JSON.stringify(ev)})`);
      await page.press("#ev-title", "Escape");
      await page.waitForTimeout(300);
      expect(calls.length).toBe(1);
      bad = true;
      await js(`openEvent(${JSON.stringify(ev)})`);
      await page.fill("#ev-title", "Kept title");
      await page.press("#ev-title", "Enter");
      await expect.poll(() => calls.length).toBe(2);
      await expect.poll(() => visible("#evdlg")).toBe(true);
      expect(await page.inputValue("#ev-title")).toBe("Kept title");
    });
    it("an early morning and a late evening event are drawn on the grid", async () => {
      await open({ "GET /api/cal/events": () => [{ ...ev, id: "a", title: "Flight", allDay: false, start: "2026-12-15T11:30:00Z", end: "2026-12-15T12:30:00Z" }, { ...ev, id: "b", title: "Emergency", allDay: false, start: "2026-12-17T05:00:00Z", end: "2026-12-17T06:30:00Z" }] });
      await js("calView = 'week', calDate = new Date('2026-12-15T12:00'), showTab('cal'), renderCal()");
      const flight = page.locator("#cal-body .ev", { hasText: "Flight" });
      await flight.waitFor();
      const tops = await js<number[]>("[...document.querySelectorAll('#cal-body .ev')].filter((x) => /Flight|Emergency/.test(x.textContent)).map((x) => parseFloat(x.style.top))");
      expect(tops.length).toBe(2);
      expect(Math.min(...tops)).toBeGreaterThanOrEqual(0);
      expect(await js("H0 <= 4 && H1 >= 24")).toBe(true);
    });
    it("the weeks the clocks change have seven different days", async () => {
      await open();
      for (const d of ["2026-11-01", "2026-03-08"]) {
        await js(`calView = "week", calDate = new Date("${d}T12:00")`);
        const r = await js<string[]>("(() => { const r = calRange(); return [r.start.getHours(), r.end.getHours(), (r.end.getDay() - r.start.getDay() + 7) % 7].map(String); })()");
        expect(r).toEqual(["0", "0", "0"]);
      }
      await js("calDate = new Date('2026-11-04T12:00'), calEvents = [], calTasks = [], renderWeek(calRange().start, 7)");
      const days = await js<string[]>("[...document.querySelectorAll('#cal-body [data-day]')].map((x) => x.dataset.day)");
      expect(new Set(days).size).toBe(7);
    });
    it("the last week asked for is the one shown", async () => {
      let slow: () => void = () => {};
      await open({ "GET /api/cal/events": async (_b, u) => { const first = (u.searchParams.get("start") ?? "").startsWith("2026-12-0"); if (first) await new Promise<void>((ok) => { slow = ok; }); return [{ ...ev, id: "x", title: first ? "Old week" : "New week", allDay: false, start: first ? "2026-12-08T17:00:00Z" : "2026-12-22T17:00:00Z", end: first ? "2026-12-08T18:00:00Z" : "2026-12-22T18:00:00Z" }]; } });
      await js("showTab('cal'), void 0");
      await js("calView = 'week', calDate = new Date('2026-12-08T12:00'), void renderCal()");
      await page.waitForTimeout(200);
      await js("calDate = new Date('2026-12-22T12:00'), renderCal()");
      slow();
      await page.waitForTimeout(300);
      expect(await js("calEvents.map((e) => e.title)")).toEqual(["New week"]);
    });
  });

  describe("Gmail", () => {
    const threads: Record<string, any> = {
      a: thread("a", [{ from: "Pat Sample <pat@example.com>", subject: "First email", body: "one" }]),
      b: thread("b", [{ from: "Lee Example <lee@example.com>", subject: "Second email", body: "two" }]),
      f: thread("f", [{ from: "Pat Sample <pat@example.com>", subject: "Fwd: Repair photos", html: '<div class="gmail_quote"><div>---------- Forwarded message ---------</div><p>The whole message is here.</p></div>' }]),
      q: thread("q", [{ from: "Pat Sample <pat@example.com>", subject: "Re: Estimate", html: '<p>Looks good.</p><div class="gmail_quote">On Monday Hunter wrote: <p>old text</p></div>' }]),
    };
    const mail = (over: Record<string, Mock> = {}) => ({ ...over, "GET /api/mail/threads/.*": over["GET /api/mail/threads/.*"] ?? ((_b: unknown, u: URL) => threads[u.pathname.split("/").pop()!]), "POST /api/mail/threads/.*": () => ({}) });

    const inbox = async (id?: string) => { await js("(async () => { mailMode = 'inbox'; showTab('mail'); await loadMail(); })()"); if (id) await js(`openThread('${id}')`); };

    it("clicking a second email while the first loads shows the second, and its buttons act on it", async () => {
      let slow: () => void = () => {};
      await open(mail({ "GET /api/mail/threads/.*": async (_b, u) => { const id = u.pathname.split("/").pop()!; if (id === "a") await new Promise<void>((ok) => { slow = ok; }); return threads[id]; } }));
      await inbox();
      await js("void openThread('a')");
      await page.waitForTimeout(150);
      await js("openThread('b')");
      slow();
      await page.waitForTimeout(300);
      expect(await page.locator("#reader").innerText()).toContain("Second email");
      expect(await js("[mailThread, threadView.id]")).toEqual(["b", "b"]);
    });
    it("an email that's only being read refreshes when the mail changes; one with a reply being typed doesn't", async () => {
      let reads = 0;
      await open(mail({ "GET /api/mail/threads/.*": (_b, u) => { reads++; return threads[u.pathname.split("/").pop()!]; }, "POST /api/mail/compose/save": () => ({ draftId: "d1", messageId: "dm1" }) }));
      await inbox("a");
      const was = reads;
      await event({ type: "changed", what: "mail" });
      await expect.poll(() => reads).toBeGreaterThan(was);
      await page.waitForSelector("#gm-replies");
      await js("document.querySelector('#reader')._reply('reply', 0)");
      await page.locator("#reader [contenteditable=true]").last().click();
      await page.keyboard.type("Half an answer");
      await event({ type: "changed", what: "mail" });
      await page.waitForTimeout(300);
      expect(await page.locator("#reader [contenteditable=true]").last().innerText()).toContain("Half an answer");
    });
    it("a draft made somewhere else shows up on coming back, even with an email being written", async () => {
      const row = (id: string, subject: string) => ({ id, subject, from: "Hunter <hunter@forefrontteam.com>", to: "pat@example.com", date: "2026-11-05T20:00:00Z", snippet: "", messageCount: 1, labelIds: ["DRAFT"] });
      let list = [row("d1", "First draft")];
      await open(mail({ "GET /api/mail/threads": () => ({ threads: list }) }));
      await inbox();
      await page.click('#labels [data-label="DRAFT"]');
      await expect.poll(() => page.locator("#threads").innerText()).toContain("First draft");
      await js("openCompose({})");
      await page.waitForSelector("#composedlg[open]");
      await page.click("#cp-min");
      list = [row("d2", "Made in a chat"), ...list];
      await js("mailAt = 0, window.dispatchEvent(new Event('focus')), void 0");
      await expect.poll(() => page.locator("#threads").innerText()).toContain("Made in a chat");
      list = [row("d3", "Made on the phone"), ...list];
      await js("showTab('today'), mailAt = 0, showTab('mail'), void 0");
      await expect.poll(() => page.locator("#threads").innerText()).toContain("Made on the phone");
    });
    it("AI drafts says where the others are, and goes there", async () => {
      await open(mail());
      await inbox();
      await page.click('#labels [data-label="HUB_DRAFTS"]');
      await page.click("[data-alldrafts]");
      expect(await js("mailLabel")).toBe("DRAFT");
    });
    it("a forwarded email shows its message; an ordinary reply still folds the old text", async () => {
      await open(mail());
      await inbox("f");
      const inFrame = (t: string) => page.frameLocator("#reader iframe").getByText(t);
      await inFrame("The whole message is here.").waitFor({ timeout: 5000 });
      await js("openThread('q')");
      await inFrame("Looks good.").waitFor();
      await page.waitForTimeout(200);
      expect(await inFrame("old text").isVisible()).toBe(false);
    });
    it("switching a reply to Forward or to another message keeps what was typed", async () => {
      await open(mail({ "POST /api/mail/compose/save": () => ({ draftId: "d1", messageId: "dm1" }) }));
      await inbox("a");
      await js("document.querySelector('#reader')._reply('reply', 0)");
      const body = page.locator("#reader [contenteditable=true]").last();
      await body.click();
      await page.keyboard.type("My long answer. ");
      await js("document.querySelector('#reader')._reply('forward', 0)");
      expect(await page.locator("#reader [contenteditable=true]").last().innerText()).toContain("My long answer.");
    });
    it("popping a reply out while it saves uses the same draft", async () => {
      let n = 0;
      await open(mail({ "POST /api/mail/compose/save": async (b) => { await new Promise((ok) => setTimeout(ok, 1500)); return { draftId: b.draftId || `new${++n}`, messageId: "x" }; } }));
      await inbox("a");
      await js("document.querySelector('#reader')._reply('reply', 0)");
      await page.locator("#reader [contenteditable=true]").last().click();
      await page.keyboard.type("Typed before popping out. ");
      await expect.poll(() => calls.filter((c) => c.path.endsWith("/save")).length, { timeout: 8000, interval: 20 }).toBe(1);
      await page.locator("#reader .ge-pop").last().click(); // the first save hasn't come back yet
      await page.locator("#cp-host [contenteditable=true]").last().click();
      await page.keyboard.type("And after. ");
      await page.waitForTimeout(5000);
      expect(n).toBe(1);
    });
    it("a reply popped out with a second save still waiting its turn keeps everything typed", async () => {
      let first: (() => void) | undefined, saved = "";
      await open(mail({ "POST /api/mail/compose/save": async (b) => { if (!first) await new Promise<void>((ok) => { first = ok; }); saved = b.body; return { draftId: "d1", messageId: "x" }; } }));
      await inbox("a");
      await js("document.querySelector('#reader')._reply('reply', 0)");
      await page.locator("#reader [contenteditable=true]").last().click();
      await page.keyboard.type("First part. ");
      await expect.poll(() => !!first, { timeout: 8000 }).toBe(true);
      await page.keyboard.type("Second part. ");
      await page.waitForTimeout(2300); // that one is queued behind the first
      await page.locator("#reader .ge-pop").last().click();
      first!();
      await page.waitForTimeout(300);
      await page.click("#cp-x");
      await expect.poll(() => saved).toContain("Second part.");
    });
    it("closing an email Gmail can't save brings it back, and a refresh offers it again", async () => {
      await open(mail({ "POST /api/mail/compose/save": () => fail(500, "Gmail is busy") }));
      await js("void openCompose({ to: 'pat@example.com', subject: 'Schedule', body: 'We can start Monday.', dirty: true })");
      await page.click("#cp-x");
      await expect.poll(() => calls.filter((c) => c.path.endsWith("/save")).length).toBeGreaterThan(0);
      await expect.poll(() => page.locator("#composedlg").innerText().catch(() => "")).toContain("We can start Monday.");
      await page.reload();
      await page.waitForSelector("#unsavedchip");
      await page.click("#unsavedchip");
      expect(await page.locator("#cp-host").innerText()).toContain("We can start Monday.");
    });
    it("with the real server: Send says which task to wait for, and asks first", async () => {
      await open();
      await js("void openCompose({ to: 'pat@example.com', subject: 'Schedule', body: 'We can start Monday.', dirty: true })");
      const [r] = await Promise.all([page.waitForResponse(/compose\/send/), page.click("#cp-host .ge-send")]);
      expect((await r.json()).taskId).toBeTruthy();
      await page.locator("#ap-no").click();
    });
    it("a send that Gmail refuses brings the email back", async () => {
      await open(mail({ "POST /api/mail/compose/save": () => ({ draftId: "d9", messageId: "m9" }), "POST /api/mail/compose/send": () => ({ ok: true, taskId: "s1" }) }));
      await js("void openCompose({ to: 'pat@example.com', subject: 'Schedule', body: 'We can start Monday.', dirty: true })");
      await page.click("#cp-host .ge-send");
      await expect.poll(() => visible("#composedlg")).toBe(false);
      await event({ type: "task", id: "s1", label: "Send", state: "error", error: "The email couldn't be saved to Gmail, so it wasn't sent: busy" });
      expect(await page.locator("#cp-host").innerText()).toContain("We can start Monday.");
    });
  });

  describe("questions and answers", () => {
    const card = (id: string, action: string, more = {}) => ({ type: "approval", id, action, details: [], ...more });
    it("a card Keystone no longer knows says so instead of looking done", async () => {
      await open({ "POST /api/approvals/.*": (_b, u) => (u.pathname.endsWith("gone") ? fail(410, "That question ran out, so nothing was done.") : fail(404)) });
      await event(card("gone", "Move Sample to Job Won?"));
      await page.click("#ap-yes");
      await expect.poll(() => page.locator("#snack").innerText()).toContain("That question ran out");
      await event(card("old", "Move Sample to Job Won?"));
      await page.click("#ap-yes");
      await expect.poll(() => page.locator("#snack").innerText()).toContain("Keystone restarted, so this wasn't done");
    });
    it("after Keystone restarts, a card it no longer has goes away and says so; one it still has stays", async () => {
      await open();
      await event(card("old", "Old question?"));
      await event(card("kept", "Kept question?"));
      await js("es.onerror(), es.onopen()");
      await event(card("kept", "Kept question?")); // Keystone sends its open questions on every connection
      await expect.poll(() => page.locator("#ap-title").innerText(), { timeout: 4000 }).toContain("Kept question?");
      expect(await page.locator("#snack").innerText()).toContain("Old question?");
      expect(await js("approvals.length")).toBe(1);
    });
    it("a card stays up when Keystone can't be reached", async () => {
      await open({ "POST /api/approvals/.*": () => "down" });
      await event(card("c1", "Move Sample to Job Won?"));
      await page.click("#ap-yes");
      await expect.poll(() => page.locator("#snack").innerText()).toContain("nothing was done");
      expect(await visible("#approve")).toBe(true);
    });
    it("a second card doesn't replace the one being answered", async () => {
      await open();
      await event(card("c1", "First question?"));
      await page.fill("#ap-reply", "not yet, wait for Alex");
      await event(card("c2", "Second question?"));
      expect(await page.locator("#ap-title").innerText()).toContain("First question?");
      expect(await page.inputValue("#ap-reply")).toBe("not yet, wait for Alex");
    });
    it("an answer that was waiting doesn't cover the draft that just opened", async () => {
      const d = { ...thread("dr", [{ from: "Hunter <hunter@forefrontteam.com>", to: ["pat@example.com"], subject: "Drafted", body: "The draft.", labelIds: ["DRAFT"], draft: { id: "g1" } }]) };
      await open({ "GET /api/mail/threads/dr": () => d });
      await js("asking.set('1', {}), asking.set('2', {}), asking.set('3', {}), void 0");
      const a = (id: string, conv: string, text: string, drafts: object[] = []) => ({ id, conv, prompt: "q", text, drafts, jobs: [], contacts: [] });
      await js(`onAnswer(${JSON.stringify(a("1", "one", "First answer."))})`);
      await page.fill("#ans-input", "yes, draft it");
      await js(`onAnswer(${JSON.stringify(a("2", "two", "Second answer."))})`);
      await js(`onAnswer(${JSON.stringify(a("3", "one", "", [{ threadId: "dr", subject: "Drafted", to: [] }]))})`);
      await page.waitForTimeout(200);
      expect([await visible("#composedlg"), await visible("#answerdlg")]).toEqual([true, false]);
      await page.click("#cp-x");
      await expect.poll(() => visible("#answerdlg")).toBe(true);
      expect(await page.locator("#ans-body").innerText()).toContain("Second answer.");
    });
    it("an answer waits while a reply to another one is being typed", async () => {
      await open();
      await js("asking.set('1', {}), asking.set('2', {}), void 0");
      const a = (id: string, conv: string, text: string) => ({ id, conv, prompt: "q", text, drafts: [], jobs: [], contacts: [] });
      await js(`onAnswer(${JSON.stringify(a("1", "one", "First answer."))})`);
      await page.fill("#ans-input", "and the carrier?");
      await js(`onAnswer(${JSON.stringify(a("2", "two", "Second answer."))})`);
      expect(await page.locator("#ans-body").innerText()).toContain("First answer.");
      expect(await page.inputValue("#ans-input")).toBe("and the carrier?");
      await js("document.querySelector('#answerdlg').close()");
      await expect.poll(() => page.locator("#ans-body").innerText()).toContain("Second answer.");
    });
  });

  describe("finding things", () => {
    it("search finds a job by claim number, person and phone, and a house number isn't a job number", async () => {
      await open();
      for (const q of ["EX-12345", "alex adjuster", "(303) 555-0101"]) {
        await page.fill("#globalq", q);
        await page.press("#globalq", "Enter");
        await expect.poll(() => page.locator("#list").innerText(), { message: q }).toContain("Sample");
        await js("showTab('today')");
      }
      await page.fill("#globalq", "4471");
      await page.press("#globalq", "Enter");
      await page.locator("#list [data-look=people]").waitFor();
      expect(await page.locator("#job").innerText()).not.toContain("Couldn't load");
    });
    it("a closed job's number, which isn't in the list, can still be opened", async () => {
      await open();
      await page.fill("#globalq", "2950"); await page.press("#globalq", "Enter");
      const [r] = await Promise.all([page.waitForRequest(/api\/jobs\/2950$/), page.getByRole("button", { name: "Open job #2950" }).click()]);
      expect(r.method()).toBe("GET");
    });
    it("the newest contact search is the one shown", async () => {
      let slow: () => void = () => {};
      await open({ "GET /api/contacts": async (_b, u) => { const q = u.searchParams.get("q"); if (q === "pa") await new Promise<void>((ok) => { slow = ok; }); return { contacts: [{ id: q || "all", name: `Result ${q}`, jobs: [], emails: [], phones: [] }], total: 1 }; } });
      await js("void loadPeople('pa')");
      await page.waitForTimeout(150);
      await js("loadPeople('pat')").catch(() => {});
      slow();
      await page.waitForTimeout(300);
      expect(await js("pplList.map((p) => p.name)")).toEqual(["Result pat"]);
    });
    it("the send-off asks for the Itemized Estimate, not the Xactimate one", async () => {
      await open();
      await js("showTab('jobs'), openJob(9001)");
      await js("openSendoff()");
      const t = await page.locator("#sendoff").innerText();
      expect(t).toContain("Adjuster: Itemized Estimate + photo report");
      expect(t).not.toContain("no Xactimate Estimate PDF");
    });
  });

  describe("room to work", () => {
    for (const [width, height, bars, list] of [[1100, 700, 150, 260], [1440, 900, 130, 450]] as const)
      it(`at ${width}x${height}`, async () => {
        await open({}, { width, height });
        await js("log('Synced the jobs'), showTab('jobs')");
        await page.waitForTimeout(200);
        const m = await js<Record<string, number>>("(() => { const h = (s) => document.querySelector(s).getBoundingClientRect().height; return { bars: h('.side-nav') + h('.topbar'), list: h('#list'), wide: document.documentElement.scrollWidth - innerWidth }; })()");
        expect(m.bars).toBeLessThan(bars);
        expect(m.list).toBeGreaterThan(list);
        expect(m.wide).toBeLessThanOrEqual(1);
      });
    it("Activity stays folded until it's opened, and Settings holds colors, menu and text size", async () => {
      await open();
      await js("log('Synced the jobs')");
      expect(await visible("#console")).toBe(false);
      expect(await visible("#themebtn")).toBe(false);
      await page.click("#setbtn");
      expect(await visible("#themebtn")).toBe(true);
      expect(await visible("#gamebtn")).toBe(true);
    });
  });

  describe("one click, no AI", () => {
    const dash = (more: object): Record<string, Mock> => ({ "GET /api/dashboard": async (_b, u) => ({ ...((await (await fetch(`${base}${u.pathname}`)).json()) as object), ...more }) });
    it("a finished estimate that hasn't gone out has its own group, and Send opens the send-off", async () => {
      await open(dash({ finishedNotSent: [{ jobNumber: 9001, name: "Sample", files: ["Sample - Itemized Estimate.pdf"], finishedAt: "2026-12-18T17:00:00Z" }] }));
      const g = page.locator("#today .group", { hasText: "Finished, not sent" });
      expect(await g.innerText()).toContain("Sample - Itemized Estimate.pdf");
      await g.getByRole("button", { name: "Send" }).click();
      await expect.poll(() => visible("#sendoff")).toBe(true);
      expect(await page.locator("#sendoff").innerText()).toContain("Sample");
    });
    it("follow-up rows and the insurance card open his own template in the compose window", async () => {
      const rows = { reminders: [{ kind: "adjuster", jobNumber: 9001, name: "Sample", title: "No word in 12 days" }, { kind: "followup", jobNumber: 9002, name: "Example", title: "Proposal sent 9 days ago" }], insurance: [{ jobNumber: 9001, name: "Sample", stage: "Estimating", days: 12, adjuster: { name: "Alex Adjuster", email: "alex.adjuster@carrier.example", phone: "" } }] };
      await open(dash(rows));
      const go = async (sel: string, to: string) => {
        await page.locator(sel).first().click();
        await expect.poll(() => visible("#composedlg")).toBe(true);
        await expect.poll(() => page.locator("#cp-host").innerText()).toContain(to);
        await js("popEd.detach(), popEd = null, document.querySelector('#composedlg').close()");
      };
      await go("#today .rem [data-t=adjusterFollowup]", "Hi Alex");
      await go("#today .rem [data-t=homeownerFollowup]", "Hi Sam");
      await go("#today table [data-t=adjusterFollowup]", "Hi Alex");
      expect(calls.filter((c) => /ask|agent|chat/.test(c.path))).toEqual([]);
    });
  });
});
