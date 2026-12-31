/*
 * Keystone on the phone: the part that thinks. No screen code here (that's index.html) and nothing Android-specific:
 * everything outside goes through `io`, which the Android app provides (and tests fake):
 *   io.http({ method, url, headers, body }) -> Promise<{ status, body }>   (the app's own network, so no browser limits)
 *   io.get(key) / io.set(key, value)                                       (kept on this phone only)
 *   io.confirm(title, lines) -> Promise<boolean>                           (a Yes/No card before anything is written)
 *
 * The phone talks straight to Homebase, Google (Calendar, Gmail drafts) and Gemini with the keys it got from
 * Keystone on the laptop when it was paired. Email is drafts only; anything that writes asks first.
 */
(function (root) {
  "use strict";

  const NOTE_PREFIX = "🧮 Estimating hub";
  const TZ = "America/Denver";
  const digits = (s) => String(s || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  /** A number and its extension ("303-555-0100 ext. 4471", "x4471", "#4471"), kept apart so the extension isn't dialed as part of it. */
  const splitPhone = (p) => {
    const m = String(p || "").match(/^(.*?\d.*?)\s*(?:[,;]|\bext(?:ension)?\.?|ext\.?|x|#)\s*(\d{1,6})\s*$/i);
    return m && digits(m[1]).length >= 10 ? { num: digits(m[1]), ext: m[2] } : { num: digits(p), ext: "" };
  };
  const plus = (p) => (/^\s*\+(?!1)/.test(String(p || "")) ? "+" : "");
  /** For a tel: link (a comma pauses, then sends the extension) and for an sms: link (never the extension). */
  const telNumber = (p) => { const x = splitPhone(p); return plus(p) + x.num + (x.ext ? `,${x.ext}` : ""); };
  const smsNumber = (p) => plus(p) + splitPhone(p).num;
  const fmtPhone = (p) => {
    const { num: d, ext } = splitPhone(p);
    return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}${ext ? ` ext. ${ext}` : ""}` : String(p || "").trim();
  };
  const NO_SIGNAL = "No connection. Check your signal and try again.";
  /** Waits for `p`, but no longer than `ms`. */
  const within = (p, ms, message) => {
    let t;
    return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(Object.assign(new Error(message || NO_SIGNAL), { offline: true })), ms); })]).finally(() => clearTimeout(t));
  };

  function create(io) {
    const setup = () => {
      try { return JSON.parse(io.get("setup") || "null"); } catch { return null; }
    };
    const paired = () => !!setup()?.homebase?.token;

    async function json(req) {
      let r;
      // (`offline`: no answer came back, so a write may or may not have landed. The app gives up at 90 seconds; the limit
      // here is for an answer that never comes at all, which would hold up everything waiting to send.)
      try { r = await within(io.http(req), 100000); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { offline: true }); }
      let j = {};
      try { j = r.body ? JSON.parse(r.body) : {}; } catch { j = {}; }
      return { status: r.status, ok: r.status >= 200 && r.status < 300, json: j, text: r.body || "" };
    }

    // ------------------------------------------------------------------ Homebase
    async function hb(method, path, body, key) {
      const s = setup();
      if (!s?.homebase?.token) throw new Error("This phone isn't connected to Keystone yet.");
      const headers = { Accept: "application/json", Authorization: `Bearer ${s.homebase.token}` };
      if (s.me?.email) headers["X-Acting-User-Email"] = s.me.email;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (method !== "GET") headers["Idempotency-Key"] = `phone:${key || newId()}`;
      const r = await json({ method, url: `${s.homebase.url}/api/v1${path}`, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!r.ok || r.json.ok === false) {
        const e = r.json.error || {};
        throw Object.assign(new Error(r.status === 401 || r.status === 403 ? "Homebase didn't accept this phone's sign-in. Connect the phone again from the laptop." : `Homebase: ${r.status} ${e.message || e.code || ""}`.trim()), { status: r.status });
      }
      return r.json;
    }
    const ids = new Map();
    const addressText = (a) => (!a ? "" : typeof a === "string" ? a : [[a.street, a.unit].filter(Boolean).join(" "), a.city, [a.state, a.zip || a.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "));
    const brief = (p) => ({ jobNumber: Number(p.jobNumber), name: p.name || p.customer || "", address: addressText(p.address), stage: p.stage || "" });
    async function findJobs(query) {
      const q = String(query || "").trim();
      const get = async (active) => (await hb("GET", `/projects?${new URLSearchParams({ ...(q ? { q } : { department: "reconstruction" }), active, limit: q ? "20" : "200" })}`)).projects || [];
      let rows = await get("1");
      if (!rows.length && q) rows = await get("0");
      for (const r of rows) ids.set(Number(r.jobNumber), r.id);
      return rows.filter((r) => /^\d+$/.test(String(r.jobNumber))).map(brief);
    }
    async function projectId(n) {
      if (ids.has(n)) return ids.get(n);
      await findJobs(String(n));
      if (!ids.has(n)) throw new Error(`Homebase has no job #${n}.`);
      return ids.get(n);
    }
    async function getJob(n) {
      const id = await projectId(Number(n));
      const r = await hb("GET", `/projects/${id}`);
      const p = r.project || r;
      const saved = savedJob(n);
      const notes = await hb("GET", `/projects/${id}/notes`).then((x) => x.notes || []).catch(() => null);
      const at = new Date().toISOString();
      const { access, accessAsOf } = mergeAccess(p, saved, at);
      const contacts = (p.contacts || []).map((c) => ({ name: c.name || "", roles: (c.roles || []).join(", ") || (c.isPrimary ? "Primary" : ""), phone: fmtPhone(c.mobile || c.phone || ""), email: c.email || "", company: c.accountName || "" }));
      for (const a of [p.brief?.adjuster1, p.brief?.adjuster2]) if (a && typeof a === "object" && a.name && !contacts.some((c) => c.name === a.name)) contacts.push({ name: a.name, roles: "Adjuster", phone: fmtPhone(a.mobile || a.phone || ""), email: a.email || "", company: "" });
      const job = {
        ...brief(p),
        stageSince: p.dates?.stageChanged || "",
        nextAppointment: p.nextAppointment || p.appointment || null,
        people: p.people || {},
        carrier: typeof p.brief?.carrier === "object" && p.brief?.carrier ? p.brief.carrier.name || "" : p.brief?.carrier || "",
        claimNumber: p.brief?.claimNumber || "",
        proposalAmount: p.money?.proposalAmount ?? null,
        contractAmount: p.money?.contractAmount ?? null,
        contacts,
        access, accessAsOf,
        asOf: at,
        recentNotes: !notes ? saved?.recentNotes || [] : notes.slice(0, 6).map((x) => ({ at: x.postedAt, author: x.author || "", body: String(x.body || "").slice(0, 500) })),
        intakeEmail: `office+${Number(n)}@forefrontteam.com`,
      };
      keepPage(job);
      return job;
    }
    const ACCESS = ["lockboxCode", "gateCode", "accessNotes", "alarm", "parking", "pets"];
    /** Homebase takes the access notes as "accessNotes" and gives them back as "otherAccessNotes". */
    const ACCESS_AS = { accessNotes: ["accessNotes", "otherAccessNotes"] };
    /** Lockbox, gate, alarm, parking, pets from a job read. A read that carries a lockbox or gate field, or an access
     *  block, is the whole answer; otherwise a code it doesn't mention keeps the saved one, with the saved date. */
    function mergeAccess(p, saved, at) {
      const places = [p, p.brief, p.platform, p.platform?.access, p.access].filter((x) => x && typeof x === "object");
      const whole = places.some((x) => "lockboxCode" in x || "gateCode" in x) || [p.platform?.access, p.access].some((x) => x && typeof x === "object" && ACCESS.some((k) => (ACCESS_AS[k] || [k]).some((as) => as in x)));
      const access = {};
      let kept = false;
      for (const k of ACCESS) {
        const v = places.flatMap((x) => (ACCESS_AS[k] || [k]).map((as) => x[as])).find((x) => x != null && String(x).trim());
        if (v != null) access[k] = String(v).trim();
        else if (!whole && saved?.access?.[k] && !places.some((x) => (ACCESS_AS[k] || [k]).some((as) => as in x))) { access[k] = saved.access[k]; kept = true; }
      }
      return { access, accessAsOf: kept ? saved.accessAsOf || "" : at };
    }

    // ------------------------------------------------------------------ Jobs as last read, for no signal
    const load = (key, empty) => { try { return JSON.parse(io.get(key) || "null") || empty; } catch { return empty; } };
    let pagesMem = null;
    const pages = () => (pagesMem ||= load("jobPages", {}));
    /** Keeps the last 40 job pages read from Homebase on the phone. */
    function keepPage(job) {
      const all = pages();
      all[job.jobNumber] = job;
      for (const old of Object.values(all).sort((a, b) => String(b.asOf).localeCompare(String(a.asOf))).slice(40)) delete all[old.jobNumber];
      io.set("jobPages", JSON.stringify(all));
    }
    const isMine = (people) => { const me = (setup()?.me?.name || "").toLowerCase(); return !me || Object.values(people || {}).some((v) => String(v || "").toLowerCase() === me); };
    /** What's already on the phone about a job (its Drive card or its last Homebase read, whichever is newer), at once and with no signal; null when there's nothing. `asOf` says how old it is. */
    function savedJob(n) {
      const page = pages()[Number(n)] || null;
      const mem = savedCards();
      const c = (mem?.jobs || []).find((x) => x.jobNumber === Number(n));
      if (!c) return page;
      const asOf = c.syncedAt || new Date(mem.at).toISOString();
      if (page && String(page.asOf) >= asOf && (page.accessAsOf || "") >= asOf) return page;
      const card = {
        jobNumber: c.jobNumber, name: c.name || c.label || "", address: c.address || "", stage: c.stage || "", stageSince: c.stageSince || "", nextAppointment: null,
        people: { estimator: c.team?.estimator || "", projectManager: c.team?.projectManager || "" },
        carrier: c.insurance?.carrier || "", claimNumber: c.insurance?.claimNumber || "", proposalAmount: c.money?.proposal ?? null, contractAmount: c.money?.contract ?? null,
        contacts: (c.people || []).map((p) => ({ name: p.name || "", roles: p.role || "", phone: fmtPhone(p.phone || ""), email: p.email || "", company: p.company || "" })),
        access: c.access || {}, accessAsOf: asOf, asOf,
        recentNotes: (c.teamNotes || []).map((t) => { const m = String(t).match(/^(\d{4}-\d\d-\d\d)? ?([^:]*): ([\s\S]*)$/); return m ? { at: m[1] ? `${m[1]}T12:00:00Z` : "", author: m[2], body: m[3] } : { at: "", author: "", body: String(t) }; }),
        intakeEmail: `office+${c.jobNumber}@forefrontteam.com`,
      };
      return page && String(page.asOf) >= asOf ? { ...page, access: card.access, accessAsOf: asOf } : card;
    }
    /** A saved job in the shape Homebase's job read has, so the same answers work from either. */
    const jobAsRaw = (j) => ({
      address: j.address, stage: j.stage, dates: { stageChanged: j.stageSince || "" },
      platform: { access: j.access || {} }, brief: { claimNumber: j.claimNumber || "", carrier: j.carrier || "" },
      money: { proposalAmount: j.proposalAmount ?? null, contractAmount: j.contractAmount ?? null }, people: j.people || {},
      contacts: (j.contacts || []).map((p) => ({ name: p.name, roles: p.roles ? [p.roles] : [], mobile: p.phone, email: p.email, accountName: p.company })),
    });
    /** "7:40 this morning", "yesterday at 4:10 PM", "Dec 12". */
    function ageText(iso) {
      if (!iso || Number.isNaN(Date.parse(iso))) return "";
      const day = localDate(new Date(iso)), t = clock(iso);
      if (day === localDate()) return `${t.replace(/ [AP]M$/, "")} this ${/AM$/.test(t) ? "morning" : /^([5-9]|1[01]):/.test(t) ? "evening" : "afternoon"}`;
      if (day === addDays(localDate(), -1)) return `yesterday at ${t}`;
      return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ });
    }

    // ------------------------------------------------------------------ Waiting to send: notes, calls and bookings
    /*
     * Everything Hunter said yes to is put on this phone first, then sent. If it can't go (no signal, Homebase down),
     * it waits here and goes by itself later (`flush`: when the app opens, comes back, or signal returns). Nothing goes
     * twice: each item keeps one id for good (Homebase's Idempotency-Key, Google's event id), and after a try whose
     * answer never came back, Homebase is looked at before it's sent again.
     */
    const newId = () => `${Date.now().toString(32)}${Math.random().toString(32).slice(2, 12)}`; // (0-9 a-v: what Google allows in an event id)
    let boxMem = null, sentMem = null, flushing = null;
    const outbox = () => (boxMem ||= load("outbox", []));
    function setBox(list) {
      boxMem = list;
      io.set("outbox", list.length ? JSON.stringify(list) : "");
      try { io.onOutbox?.(list); } catch { /* the screen redraws next time */ }
    }
    const patchItem = (id, p) => setBox(outbox().map((x) => (x.id === id ? { ...x, ...p } : x)));
    const sentLately = () => (sentMem ||= load("outboxSent", [])).filter((x) => Date.now() - x.at < 864e5);
    const nameOf = (n) => { const j = savedJobs().find((x) => x.jobNumber === Number(n)); return j?.name ? `#${n} ${j.name}` : `#${n}`; };

    /** Puts one thing in the list and tries to send it: { sent }, { waiting, problem } or { refused, problem }. Call it only after his yes. */
    async function save(kind, jobNumber, data) {
      const sig = JSON.stringify([kind, Number(jobNumber) || 0, data]);
      // The same note or booking again right after it went ("no answer, say it again") is the same one. A second identical call can be real.
      if (kind !== "call" && sentLately().some((x) => x.sig === sig && Date.now() - x.at < 10 * 60e3)) return { sent: true };
      let item = outbox().find((x) => x.sig === sig && (kind !== "call" || Date.now() - Date.parse(x.at) < 2 * 60e3));
      if (!item) {
        item = { id: newId(), kind, jobNumber: Number(jobNumber) || null, data, sig, at: new Date().toISOString(), tried: false, stuck: false, problem: "" };
        setBox([...outbox(), item]);
      } else if (item.stuck) patchItem(item.id, { stuck: false });
      // On a weak signal he isn't kept waiting: it goes on in the background.
      await within(flush(), 8000).catch(() => {});
      const left = outbox().find((x) => x.id === item.id);
      if (!left) return { sent: true };
      return left.stuck ? { sent: false, refused: true, problem: left.problem } : { sent: false, waiting: true, problem: left.problem || "The signal is weak." };
    }
    /** Sends what's waiting, oldest first. One at a time, however many callers ask. */
    function flush() {
      flushing ||= (async () => {
        const seen = new Set();
        for (;;) {
          const x = outbox().find((i) => !i.stuck && !seen.has(i.id));
          if (!x) return;
          seen.add(x.id);
          const step = { posted: false };
          try {
            await sendItem(x, step);
          } catch (e) {
            // Refused outright: it waits for him (Try again / Remove). Anything else is tried again later.
            const later = e.offline || e.signin || [401, 403, 408, 409, 429].includes(e.status) || e.status >= 500;
            const unclear = e.offline || e.status >= 500 || e.status === 408 || e.status === 409; // it may have landed
            patchItem(x.id, { stuck: !later, problem: e.offline ? "No signal" : e.message, tried: step.posted ? !!unclear : x.tried });
            if (e.offline) return;
            continue;
          }
          sentMem = [...sentLately(), { sig: x.sig, at: Date.now() }];
          io.set("outboxSent", JSON.stringify(sentMem));
          setBox(outbox().filter((i) => i.id !== x.id));
          if (x.kind === "note") await phoneSave(x.jobNumber, { kind: "note", text: x.data.body }, x);
          if (x.kind === "call") await phoneSave(x.jobNumber, { kind: "call", who: x.data.who, direction: x.data.direction, text: [x.data.subject, x.data.details].filter(Boolean).join(": ") }, x);
        }
      })().finally(() => { flushing = null; });
      return flushing;
    }
    async function sendItem(x, step) {
      const d = x.data;
      if (x.kind === "event") {
        await googleToken();
        try {
          await google("POST", `https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=${d.attendees.length ? "all" : "none"}`, { id: x.id, summary: d.title, location: d.location || undefined, description: d.description || undefined, start: { dateTime: d.start, timeZone: TZ }, end: { dateTime: d.end, timeZone: TZ }, attendees: d.attendees.map((email) => ({ email })) });
        } catch (e) { if (e.status !== 409) throw e; } // that id is on the calendar: an earlier try got there
        return;
      }
      const id = await projectId(x.jobNumber);
      if (x.tried && (await alreadyThere(x, id))) return;
      patchItem(x.id, { tried: true });
      step.posted = true;
      if (x.kind === "note") await hb("POST", `/projects/${id}/notes`, { body: d.body, prefix: NOTE_PREFIX }, x.id);
      else await hb("POST", `/projects/${id}/activity`, { kind: "call", direction: d.direction, who: d.who || undefined, subject: d.subject, details: d.details || undefined }, x.id);
    }
    /** After a try whose answer was lost: is it on the job in Homebase already? */
    async function alreadyThere(x, id) {
      const flat = (s) => String(s || "").replace(/\s+/g, " ").trim();
      let from = Date.parse(x.at) - 10 * 60e3;
      const words = (n) => { const b = flat(n.body); return b.startsWith("🧮") ? b.replace(NOTE_PREFIX, "").replace(/^[^\p{L}\p{N}]+/u, "") : b; };
      const mine = flat(x.data.body);
      let same;
      try {
        if (x.kind === "note") same = ((await hb("GET", `/projects/${id}/notes`)).notes || []).filter((n) => (flat(n.body) === mine || words(n) === mine.replace(/^[^\p{L}\p{N}]+/u, "")) && !(Date.parse(n.postedAt) < from));
        // (A call only carries its day, so the same call sent earlier that day is counted too.)
        else { from = Date.parse(`${localDate(new Date(from))}T00:00:00${offsetOn(localDate(new Date(from)))}`); same = ((await hb("GET", `/projects/${id}/activity`)).activity || []).filter((a) => flat(a.subject) === flat(x.data.subject) && flat(a.who) === flat(x.data.who) && flat(a.details) === flat(x.data.details) && !(String(a.on || "").slice(0, 10) < localDate(new Date(from)))); }
      } catch (e) {
        if (e.offline) throw e;
        if (e.status === 404) return false; // no list to look at: the same Idempotency-Key covers it
        throw Object.assign(new Error("Couldn't check whether it already saved."), { status: 503 });
      }
      // The same words sent and confirmed earlier are someone else's row, not this one's.
      return same.length > sentLately().filter((s) => s.sig === x.sig && s.at >= from).length;
    }
    const removeWaiting = (id) => setBox(outbox().filter((x) => x.id !== id));
    function retryWaiting() { setBox(outbox().map((x) => ({ ...x, stuck: false }))); return flush(); }

    const addNote = (n, body) => save("note", n, { body: String(body) });
    const logCall = (n, o) => save("call", n, { who: String(o.who || ""), direction: o.direction === "Inbound" ? "Inbound" : "Outbound", subject: String(o.subject || "Call").slice(0, 250), details: String(o.details || "") });
    let stagesCache = null;
    /** Where a photo for job n goes: Homebase's Documents for that job, with this phone's sign-in. */
    async function photoTarget(n) {
      const s = setup();
      if (!s?.homebase?.token) throw new Error("This phone isn't connected to Keystone yet.");
      const id = await projectId(n);
      const headers = { Accept: "application/json", Authorization: `Bearer ${s.homebase.token}` };
      if (s.me?.email) headers["X-Acting-User-Email"] = s.me.email;
      return { url: `${s.homebase.url}/api/v1/projects/${id}/documents`, headers };
    }

    async function stages() {
      if (!stagesCache) stagesCache = (await hb("GET", "/vocabulary")).stages || [];
      return stagesCache;
    }
    let stageMoves = null;
    /** Stages moved on this phone since the laptop wrote the cards. */
    function applyMoves(cards) {
      const moves = (stageMoves ||= load("stageMoves", {}));
      for (const c of cards || []) { const m = moves[c.jobNumber]; if (m && String(c.syncedAt || "") < m.at) { c.stage = m.stage; c.stageSince = m.at; } }
      return cards;
    }
    /** Moves a job to another stage. Closed Lost needs a reason, so that one stays on the laptop. */
    async function setStage(n, stage) {
      const all = await stages();
      const want = all.find((x) => x.toLowerCase() === String(stage).trim().toLowerCase());
      if (!want) throw new Error(`"${stage}" isn't one of Homebase's stages. They are: ${all.join(", ")}.`);
      if (want === "Closed Lost") throw new Error("Closed Lost needs a loss reason. Do that one in Keystone on the laptop or in Homebase.");
      const id = await projectId(Number(n));
      const r = await hb("GET", `/projects/${id}`);
      const from = (r.project || r).stage;
      if (from === want) return { from, to: want, unchanged: true };
      await hb("PATCH", `/projects/${id}/stage`, { stage: want, fromStage: from });
      // The saved copies get the new stage too, so Jobs, My day and the job page don't show the old one until the next read.
      const at = new Date().toISOString(), num = Number(n);
      stageMoves = { ...Object.fromEntries(Object.entries(stageMoves || load("stageMoves", {})).filter(([, m]) => Date.now() - Date.parse(m.at) < 14 * 864e5)), [num]: { stage: want, at } };
      io.set("stageMoves", JSON.stringify(stageMoves));
      const list = storedJobs();
      const j = list?.jobs.find((x) => x.jobNumber === num);
      if (j) { j.stage = want; j.stageSince = at; io.set("myJobs", JSON.stringify(list)); }
      if (savedCards()) applyMoves(savedCards().jobs);
      if (pages()[num]) keepPage({ ...pages()[num], stage: want, stageSince: at });
      return { from, to: want };
    }

    // ------------------------------------------------------------------ My jobs (the ones Hunter is on)
    // Who's on a job is only on the job's own page, so the open jobs are read once (a few at a time) and kept for the
    // day on the phone.
    let mine = null, jobsRead = null;
    const storedJobs = () => (mine ||= load("myJobs", null));
    /** The jobs already on the phone, however old (with the Drive cards' for any that aren't): for the screen at once and for no signal. */
    function savedJobs() {
      const list = storedJobs()?.jobs || [], cards = savedCards()?.jobs || [];
      return [...list, ...cards.filter((c) => !list.some((j) => j.jobNumber === c.jobNumber)).map((c) => ({ jobNumber: c.jobNumber, name: c.name || c.label || "", address: c.address || "", stage: c.stage || "", stageSince: c.stageSince || "", proposalAmount: c.money?.proposal ?? null, nextAppointment: null, customerPhone: "", mine: isMine(c.team) }))].sort((a, b) => b.jobNumber - a.jobNumber);
    }
    const jobsReadAt = () => storedJobs()?.at || 0;
    async function myJobs(force) {
      const have = storedJobs();
      // (A list with a job that couldn't be read is read again soon, not kept for the day.)
      if (!force && have && Date.now() - have.at < (have.partial ? 5 * 60e3 : 12 * 3600e3)) return have.jobs;
      // My day, Jobs and the home screen opening together share one read.
      jobsRead ||= readJobs().finally(() => { jobsRead = null; });
      return jobsRead;
    }
    async function readJobs() {
      const before = storedJobs()?.jobs || [];
      const rows = (await hb("GET", `/projects?${new URLSearchParams({ department: "reconstruction", active: "1", limit: "200" })}`)).projects || [];
      for (const r of rows) ids.set(Number(r.jobNumber), r.id);
      const list = rows.filter((r) => /^\d+$/.test(String(r.jobNumber)));
      const out = [];
      let next = 0, partial = false;
      const read = (r) => hb("GET", `/projects/${r.id}`).then((x) => x.project || x);
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (next < list.length) {
          const r = list[next++];
          const d = await read(r).catch(() => new Promise((res) => setTimeout(res, 1200)).then(() => read(r))).catch(() => null);
          if (!d) {
            partial = true;
            const old = before.find((j) => j.jobNumber === Number(r.jobNumber));
            if (old) { out.push({ ...old, stage: r.stage || old.stage }); continue; }
          }
          const people = d?.people || (savedCards()?.jobs || []).find((c) => c.jobNumber === Number(r.jobNumber))?.team || { owner: r.owner, projectManager: r.projectManager };
          out.push({ ...brief(d || r), address: addressText(d?.address) || addressText(r.address), mine: isMine(people), stageSince: d?.dates?.stageChanged || "", proposalAmount: d?.money?.proposalAmount ?? null, nextAppointment: d?.nextAppointment || d?.appointment || null, customerPhone: fmtPhone(r.mainContact?.mobile || r.mainContact?.phone || "") });
        }
      }));
      out.sort((a, b) => b.jobNumber - a.jobNumber);
      mine = { at: Date.now(), jobs: out, ...(partial ? { partial } : {}) };
      io.set("myJobs", JSON.stringify(mine));
      return out;
    }

    // ------------------------------------------------------------------ Contacts
    /** Keystone's own contacts (a copy from the laptop, as of pairing) plus whatever Homebase knows. */
    async function findContact(query) {
      const q = String(query || "").trim().toLowerCase();
      if (q.length < 2) return [];
      const words = q.split(/\s+/);
      const mine = (setup()?.contacts || [])
        .filter((p) => {
          const hay = `${p.name} ${p.company || ""} ${(p.emails || []).join(" ")} ${(p.phones || []).join(" ")} ${(p.jobs || []).map((j) => `#${j.jobNumber} ${j.name}`).join(" ")}`.toLowerCase();
          return words.every((w) => hay.includes(w)) || (digits(q).length >= 4 && (p.phones || []).some((ph) => digits(ph).includes(digits(q))));
        })
        .slice(0, 8)
        .map((p) => ({ name: p.name, company: p.company || "", title: p.title || "", phones: (p.phones || []).map(fmtPhone), emails: p.emails || [], jobs: (p.jobs || []).map((j) => `#${j.jobNumber} ${j.name} (${j.role})`), from: "Keystone" }));
      let theirs = [];
      if (q.length >= 3) {
        theirs = await hb("GET", `/contacts?${new URLSearchParams({ q })}`)
          .then((r) => (r.contacts || []).slice(0, 8).map((c) => ({ name: c.name || "", company: c.accountName || "", title: c.title || "", phones: (c.phones?.length ? c.phones.map((x) => x.number) : [c.mobile, c.phone]).filter(Boolean).map(fmtPhone), emails: c.email ? [c.email] : [], jobs: [], from: "Homebase" })))
          .catch(() => []);
      }
      const seen = new Set(mine.map((p) => p.name.toLowerCase()));
      return [...mine, ...theirs.filter((p) => !seen.has(p.name.toLowerCase()))];
    }

    /**
     * "What's Heather's number?", "phone number for the Forbes homeowner", "email for Dana": answered straight from
     * the contacts on the phone (then one Homebase search), with no AI round trip, so it's instant. Anything that
     * isn't plainly a lookup returns null and goes to the AI as before.
     */
    const ROLE_WORDS = { homeowner: "homeowner|owner|customer|primary|insured", owner: "homeowner|owner|customer|primary|insured", customer: "homeowner|owner|customer|primary|insured", adjuster: "adjuster", pm: "property manager|manager", manager: "manager", tenant: "tenant|occupant" };
    const FILLER = new Set("the a an on for of at from job jobs's s please number numbers phone cell mobile email e-mail contact info information address".split(" "));
    function lookupQuery(text) {
      let t = String(text || "").trim().replace(/[?.!]+$/, "").replace(/^(hey |ok |okay )?(keystone,? )?/i, "")
        .replace(/^(what'?s|what is|whats|give me|get me|find|look up|lookup|pull up|send me|i need|do you have|can you (?:find|get|give me))\s+/i, "");
      const want = /e-?mail/i.test(t) && !/phone|number|cell|mobile/i.test(t) ? "email" : /phone|number|cell|mobile/i.test(t) && !/e-?mail/i.test(t) ? "phone" : "both";
      let m = t.match(/^(?:the\s+)?(?:phone\s+number|cell(?:\s+number)?|mobile(?:\s+number)?|number|phone|e-?mail(?:\s+address)?|contact(?:\s+info(?:rmation)?)?)\s+(?:for|of)\s+(.+)$/i)
        || t.match(/^(.+?)['’]s?\s+(?:phone\s+number|cell(?:\s+number)?|mobile(?:\s+number)?|number|phone|e-?mail(?:\s+address)?|contact(?:\s+info(?:rmation)?)?)$/i)
        || t.match(/^how (?:do|can) i (?:reach|get (?:a )?hold of|contact)\s+(.+)$/i);
      return m ? { q: m[1].trim(), want } : null;
    }
    async function quickContact(text) {
      const L = lookupQuery(text);
      if (!L) return null;
      const words = L.q.toLowerCase().replace(/['’]s\b/g, "").split(/\s+/).filter((w) => w && !FILLER.has(w));
      const roles = words.filter((w) => ROLE_WORDS[w]).map((w) => new RegExp(ROLE_WORDS[w], "i"));
      const names = words.filter((w) => !ROLE_WORDS[w]);
      if (!names.length) return null;
      const fromCards = ((await driveCards(false).catch(() => null))?.jobs || []).flatMap((c) => (c.people || []).map((p) => ({ name: p.name, company: p.company || "", title: "", emails: p.email ? [p.email] : [], phones: p.phone ? [p.phone] : [], jobs: [{ jobNumber: c.jobNumber, name: c.label || c.name, role: p.role }] })));
      const book = [...(setup()?.contacts || [])];
      for (const p of fromCards) if (!book.some((x) => x.name.toLowerCase() === p.name.toLowerCase())) book.push(p);
      const hits = book.filter((p) => {
        const hay = `${p.name} ${p.company || ""} ${(p.jobs || []).map((j) => `${j.jobNumber} ${j.name}`).join(" ")}`.toLowerCase();
        const role = `${p.title || ""} ${(p.jobs || []).map((j) => j.role).join(" ")}`;
        return names.every((w) => hay.includes(w)) && roles.every((r) => r.test(role));
      }).map((p) => ({ name: p.name, company: p.company || "", phones: (p.phones || []).map(fmtPhone), emails: p.emails || [], jobs: (p.jobs || []).map((j) => `${j.role ? `${j.role} on ` : ""}${j.name}`) }));
      let found = hits;
      if (!found.length && !roles.length) found = (await findContact(names.join(" ")).catch(() => [])).map((p) => ({ ...p, jobs: p.jobs || [] }));
      if (!found.length) return null; // the AI gets a go (it can read the job's own contacts)
      const lines = found.slice(0, 3).map((p) => {
        const what = [L.want !== "email" && p.phones.length ? p.phones.join(", ") : "", L.want !== "phone" && p.emails.length ? p.emails.join(", ") : ""].filter(Boolean).join(" · ") || (L.want === "email" ? "no email on file" : "no number on file");
        const who = [p.company, p.jobs.slice(0, 2).join("; ")].filter(Boolean).join(", ");
        return `${p.name}${who ? ` (${who})` : ""}: ${what}`;
      });
      return { text: lines.join("\n") + (found.length > 3 ? `\n…and ${found.length - 3} more. Say a bit more of the name.` : "") };
    }

    // ------------------------------------------------------------------ Google Drive: the job cards, and the phone's saves
    /*
     * Keystone on the laptop keeps every open job's card in one Drive file (keystone-jobs.json in the Jobs folder):
     * lockbox and gate codes, address, people and numbers, stage, money, the estimate. The phone reads it (kept here
     * and refreshed behind the scenes once it's 10 minutes old), so answers come from Drive even with the laptop off. What the phone writes in Homebase (notes,
     * calls) is also saved as a new file in the job's folder (<job>/phone/), which the laptop and Claude read.
     * Anything Drive can't do (not shared, no permission) quietly falls back to Homebase.
     */
    const DRIVE = "https://www.googleapis.com/drive/v3";
    const qq = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    async function driveList(q) {
      return (await google("GET", `${DRIVE}/files?${new URLSearchParams({ q, fields: "files(id,name,parents,modifiedTime)", orderBy: "modifiedTime desc", pageSize: "10", supportsAllDrives: "true", includeItemsFromAllDrives: "true" })}`)).files || [];
    }
    let cardsMem = null, cardsRead = null, cardsFailedAt = 0;
    function savedCards() {
      if (!cardsMem) { cardsMem = load("jobCards", null); if (cardsMem) applyMoves(cardsMem.jobs ||= []); }
      return cardsMem;
    }
    function refreshCards() {
      cardsRead ||= (async () => {
        try {
          const f = (await driveList(`name = 'keystone-jobs.json' and trashed = false`))[0];
          if (!f) throw new Error("No job cards in Drive.");
          const data = await google("GET", `${DRIVE}/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`);
          cardsMem = { at: Date.now(), jobsFolder: (f.parents || [])[0] || "", jobs: applyMoves(data.jobs || []) };
          cardsFailedAt = 0;
          io.set("jobCards", JSON.stringify(cardsMem));
        } catch { cardsFailedAt = Date.now(); /* not shared, no Drive permission or no signal: the saved copy or Homebase answers instead */ }
        return savedCards();
      })().finally(() => { cardsRead = null; });
      return cardsRead;
    }
    /** The job cards from Drive: { at, jobsFolder, jobs }, or null when Drive can't be read. A saved copy answers at once
     *  and is refreshed behind; `wait` (ms) gives the refresh that long first. */
    async function driveCards(force, wait) {
      const have = savedCards();
      if (force) return refreshCards();
      const old = !have || Date.now() - have.at >= 10 * 60e3;
      if (!old || Date.now() - cardsFailedAt < 60e3) return have;
      const r = refreshCards();
      if (have && !wait) return have;
      return within(r, wait || 10000).catch(() => savedCards());
    }
    const folderIds = new Map();
    async function phoneFolder(n) {
      if (folderIds.has(n)) return folderIds.get(n);
      const cards = await driveCards(false);
      const c = (cards?.jobs || []).find((x) => x.jobNumber === Number(n));
      if (!c || !cards.jobsFolder) return null;
      const job = (await driveList(`name = '${qq(c.folder)}' and '${qq(cards.jobsFolder)}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`))[0];
      if (!job) return null;
      let ph = (await driveList(`name = 'phone' and '${qq(job.id)}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`))[0];
      if (!ph) ph = await google("POST", `${DRIVE}/files?supportsAllDrives=true&fields=id`, { name: "phone", mimeType: "application/vnd.google-apps.folder", parents: [job.id] });
      folderIds.set(n, ph.id);
      return ph.id;
    }
    /** Saves one note or call as a new file in the job's Drive folder. Returns true when it's there. */
    async function phoneSave(n, entry, item) {
      try {
        const folder = await phoneFolder(Number(n));
        if (!folder) return false;
        const at = item ? new Date(item.at) : new Date();
        const stamp = `${localDate(at)} ${at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ }).replace(":", "")}`;
        const meta = { name: `${stamp} ${entry.kind}-${item ? item.id.slice(-6) : Math.random().toString(36).slice(2, 6)}.json`, parents: [folder], mimeType: "application/json" };
        const b = `ks${Date.now()}`;
        const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ ...entry, at: at.toISOString() })}\r\n--${b}--`;
        const r = await json({ method: "POST", url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id", headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": `multipart/related; boundary=${b}` }, body });
        return r.ok;
      } catch { return false; }
    }

    // ------------------------------------------------------------------ Answered on the phone, without the AI
    /*
     * Plain questions and simple bookings are handled right here, straight from Homebase, the calendar and the phone's
     * own copy of the contacts: one or two quick lookups instead of several AI round trips. `quick(text)` returns
     * { text } when it handled it, or null when it isn't sure: then the AI gets the request, exactly as before.
     */
    const DOW = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const localDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: TZ });
    const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    /** Denver's UTC offset on that day, as "-07:00" / "-06:00". */
    function offsetOn(ymd) {
      const part = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(new Date(`${ymd}T18:00:00Z`)).find((x) => x.type === "timeZoneName")?.value || "GMT-7";
      const m = part.match(/GMT([+-])(\d{1,2})(?::(\d\d))?/);
      return m ? `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}` : "-07:00";
    }
    const dayName = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
    const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
    /** The day a phrase names ("today", "tomorrow", "Thursday", "next Tuesday", "12/4", "Dec 4", "the 4th"), or null. */
    function parseDay(t, now = new Date()) {
      const today = localDate(now);
      if (/\btoday\b|\btonight\b|\bthis (morning|afternoon|evening)\b/i.test(t)) return today;
      if (/\btomorrow\b/i.test(t)) return addDays(today, 1);
      const w = t.match(/\b(next\s+)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday)?\b/i);
      if (w) {
        const want = DOW.findIndex((d) => d.startsWith(w[2].toLowerCase().slice(0, 3)));
        const cur = new Date(`${today}T12:00:00Z`).getUTCDay();
        let n = (want - cur + 7) % 7;
        if (n === 0) n = w[1] ? 7 : 0;
        else if (w[1] && n < 7 && /\bnext\s+week\b/i.test(t)) n += 7;
        return addDays(today, n);
      }
      const yr = Number(today.slice(0, 4));
      const pick = (mo, da) => { const d = `${yr}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`; return d < addDays(today, -30) ? `${yr + 1}${d.slice(4)}` : d; };
      const num = t.match(/\b(1[0-2]|0?[1-9])\/([12]\d|3[01]|0?[1-9])\b/);
      if (num) return pick(Number(num[1]), Number(num[2]));
      const nm = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
      if (nm) return pick(MON.indexOf(nm[1].toLowerCase().slice(0, 3)) + 1, Number(nm[2]));
      const th = t.match(/\bthe\s+(\d{1,2})(?:st|nd|rd|th)\b/i);
      if (th) { const d = pick(Number(today.slice(5, 7)), Number(th[1])); return d < today ? pick(Number(today.slice(5, 7)) % 12 + 1, Number(th[1])) : d; }
      return null;
    }
    const WEEKDAY = "(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?";
    const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?";
    // What can follow a bare "at 10" for it to be a time and not a house number ("at 19 Foxtail").
    const AFTER_TIME = new RegExp(`^\\s*(?:$|[,.;!?]|(?:o'?clock|sharp|today|tonight|tomorrow|this|next|on|for|with|and|at|to|until|till|in|${WEEKDAY})\\b|${MONTH}\\s+\\d|the\\s+\\d|\\d{1,2}\\/\\d)`, "i");
    const CLOCK = "(\\d{1,2})(?::(\\d\\d))?(?:\\s*([ap])\\.?m\\b\\.?)?";
    const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    /** The time in a phrase: { start, mins (when it says until when), from, to } with from/to marking the words used; or null. */
    function findTime(t) {
      const evening = /\b(tonight|evening)\b/i.test(t);
      const mins = (h, m, ap) => {
        h = Number(h); m = Number(m || 0); ap = (ap || "").toLowerCase();
        if (h > 23 || m > 59) return null;
        if (ap === "p" && h < 12) h += 12;
        else if (ap === "a" && h === 12) h = 0;
        else if (!ap && ((h >= 1 && h <= 6) || (evening && h >= 7 && h <= 11))) h += 12;
        return h * 60 + m;
      };
      // "from 10 to 12", "between 1 and 3", "10am-noon", "2:30 until 4"
      const r = t.match(new RegExp(`(?<![\\d/:])(?:\\b(from|between|at)\\s+)?(?:\\b${CLOCK}|\\b(noon)\\b)\\s*(?:to|until|till|and|-|–)\\s*(?:${CLOCK}|(noon)\\b)(?![\\d/:])`, "i"));
      if (r && (!/\band\b/i.test(r[0]) || /^between/i.test(r[0]))) {
        const [, lead, h1, m1, a1, n1, h2, m2, a2, n2] = r;
        const plain = !(m1 || a1 || n1 || m2 || a2 || n2);
        const to = r.index + r[0].length;
        if ((!plain || lead) && (m2 || a2 || n2 || AFTER_TIME.test(t.slice(to)))) {
          let start = n1 ? 720 : mins(h1, m1, a1), end = null;
          if (start != null) {
            if (n2 || a2) {
              end = n2 ? 720 : mins(h2, m2, a2);
              // "8 to 10 pm": the start takes the later reading that still comes before the end.
              if (end != null && !a1 && !n1 && Number(h1) <= 12) { const b = (Number(h1) % 12) * 60 + Number(m1 || 0); start = b + 720 < end ? b + 720 : b; }
            } else if (Number(h2) <= 23 && Number(m2 || 0) <= 59) {
              end = Number(h2) * 60 + Number(m2 || 0);
              while (end <= start && end + 720 <= 1440) end += 720;
            }
            if (end != null && end > start) return { start: hhmm(start), mins: end - start, from: r.index, to };
          }
        }
      }
      const noon = t.match(/\b(?:at\s+)?noon\b/i);
      if (noon) return { start: "12:00", from: noon.index, to: noon.index + noon[0].length };
      // One time: with am/pm or minutes if there is one, else the last "at N" that isn't a house number.
      let pick = null;
      for (const m of t.matchAll(new RegExp(`(?<![\\d/:])(?:(\\bat|@|\\bfrom|\\baround)\\s*)?\\b${CLOCK}(?![\\d/:])`, "gi"))) {
        const sure = !!(m[3] || m[4]);
        const start = mins(m[2], m[3], m[4]);
        if (start == null || (!sure && (!m[1] || !AFTER_TIME.test(t.slice(m.index + m[0].length))))) continue;
        const c = { start: hhmm(start), from: m.index, to: m.index + m[0].length };
        if (sure) return c;
        pick = c;
      }
      return pick;
    }
    /** "10", "10am", "10:30", "2 pm", "noon" -> "HH:MM" (a bare 1-6 is the afternoon), or null. */
    const parseTime = (t) => findTime(t)?.start || null;
    const LENGTHS = [
      /\bfor\s+(?:about\s+)?(half\s+an?|a\s+half|an?|one|two|three|four|\d+(?:\.\d+)?)(\s+and\s+a\s+half)?[\s-]*(?:hours?|hrs?)\b(?:\s+and\s+(?:(a\s+half)\b|(\d{1,2})\s*(?:minutes?|mins?)\b))?/i,
      /\bfor\s+(?:about\s+)?(\d+)[\s-]*(?:minutes?|mins?)\b/i,
      /\bhalf an? hour\b/i,
    ];
    /** How long, in minutes: an hour unless he says; null when he says a length this can't read. */
    function parseLength(t) {
      const h = t.match(LENGTHS[0]);
      if (h) return Math.round((/half/i.test(h[1]) ? 0.5 : { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4 }[h[1].toLowerCase()] ?? Number(h[1])) * 60) + (h[2] || h[3] ? 30 : Number(h[4] || 0));
      const m = t.match(LENGTHS[1]);
      if (m) return Number(m[1]);
      if (LENGTHS[2].test(t)) return 30;
      return /\ball day\b|\bfor\b[^,]*\b(hours?|hrs?|minutes?|mins?)\b/i.test(t) ? null : 60;
    }

    /** Words that name a job ("the Forbes job", "5925 Evans", "3212") matched to one job, a few, or none. */
    const JOB_FILLER = new Set("the a an at on for of to in job jobs house home property project place unit what's whats what is are it there their them his her code number please me my tell give get find look up pull do you have i need know".split(" "));
    // A word counts only from its start, and a short one only whole: "Mark" isn't "Market".
    const tokens = (s) => String(s || "").toLowerCase().replace(/['’]s\b/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const wordIn = (w, toks) => toks.some((k) => (w.length <= 4 || /^\d+$/.test(w) ? k === w : k.startsWith(w)));
    const jobWords = (phrase) => tokens(phrase).filter((w) => !JOB_FILLER.has(w));
    async function jobsMatching(phrase) {
      const words = jobWords(phrase);
      if (!words.length) return [];
      let pool = [];
      pool = storedJobs()?.jobs || [];
      const cards = (await driveCards(false).catch(() => null))?.jobs || [];
      pool = [...cards.map((c) => ({ jobNumber: c.jobNumber, name: c.label || c.name, address: c.address, stage: c.stage })), ...pool.filter((j) => !cards.some((c) => c.jobNumber === j.jobNumber))];
      const hit = (j) => { const hay = tokens(`${j.jobNumber} ${j.name} ${j.address}`); return words.every((w) => wordIn(w, hay)); };
      let found = pool.filter(hit);
      if (!found.length) {
        const key = words.find((w) => /^\d{4}$/.test(w)) || [...words].sort((a, b) => b.length - a.length)[0];
        found = (await findJobs(key).catch(() => [])).filter(hit);
      }
      // A customer's name and a street both matching is the best sign; an exact job number wins outright.
      const exact = found.filter((j) => words.includes(String(j.jobNumber)));
      return exact.length ? exact : found;
    }
    const whichOne = (list) => `Which one?\n${list.slice(0, 5).map((j) => `• ${j.name}: ${j.address || "no address"} (${j.stage || "?"})`).join("\n")}${list.length > 5 ? `\n…and ${list.length - 5} more. Say a bit more.` : ""}`;
    // The question just asked, so "the Whitlock one" (or "the second one") answers it instead of starting over.
    let pending = null;
    const askWhich = (jobs, run) => { pending = { jobs, run, at: Date.now() }; return { text: whichOne(jobs) }; };
    async function answerWhich(t, o) {
      const p = pending;
      pending = null;
      if (!p || Date.now() - p.at > 3 * 60e3) return null;
      const nth = t.match(/^\s*(?:the\s+)?(first|second|third|fourth|fifth)(?:\s+one)?\s*$/i);
      let hits;
      if (nth) hits = p.jobs.slice(0, 5).slice(["first", "second", "third", "fourth", "fifth"].indexOf(nth[1].toLowerCase())).slice(0, 1);
      else {
        const words = jobWords(t).filter((w) => w !== "one");
        if (!words.length) return null;
        hits = p.jobs.filter((j) => { const hay = tokens(`${j.jobNumber} ${j.name} ${j.address} ${j.stage}`); return words.every((w) => wordIn(w, hay)); });
      }
      if (hits.length > 1) return askWhich(hits, p.run);
      if (!hits.length) return null;
      try { return await p.run(hits[0], o); } catch (e) { return { text: e.message }; }
    }

    /** What a question about a job is asking for. */
    const JOB_FACTS = [
      { rx: /\b(lock ?box|key ?box|combo|combination)\b/i, keys: ["lockboxCode"], notes: true, label: "Lockbox" },
      { rx: /\bgate\b/i, keys: ["gateCode"], notes: true, label: "Gate code" },
      { rx: /\balarm\b/i, keys: ["alarm"], label: "Alarm" },
      { rx: /\bparking\b|\bwhere (?:do|can|should) (?:i|we) park\b/i, keys: ["parking"], label: "Parking" },
      { rx: /\b(pets?|dogs?|cats?)\b/i, keys: ["pets"], label: "Pets" },
      { rx: /\b(access|get in|entry|codes)\b/i, keys: ACCESS, label: "Access" },
      { rx: /\b(address|where is|where's|wheres|location|directions)\b/i, keys: ["address"], label: "Address" },
      { rx: /\b(stage|status)\b/i, keys: ["stage"], label: "Stage" },
      { rx: /\bclaim\b/i, keys: ["claimNumber", "carrier"], label: "Claim" },
      { rx: /\b(carrier|insurance company|insurance)\b/i, keys: ["carrier", "claimNumber"], label: "Insurance" },
      { rx: /\b(proposal|bid|estimate (?:amount|total)|how much)\b/i, keys: ["proposalAmount"], label: "Proposal" },
      { rx: /\bcontract\b/i, keys: ["contractAmount"], label: "Contract" },
      { rx: /\b(pm|project manager)\b/i, keys: ["projectManager"], label: "Project manager" },
      { rx: /\badjuster\b/i, keys: ["adjuster"], label: "Adjuster" },
      { rx: /\b(homeowner|customer|owner)\b/i, keys: ["homeowner"], label: "Homeowner" },
    ];
    const ACTION = /\b(add|note|log|move|change|update|set|draft|e-?mail|text|send|tell homebase|remind|create|cancel|delete|remove|mark|order|call)\b/i;
    const usd = (n) => (n == null ? "" : `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`);
    async function jobFacts(n) {
      const id = await projectId(Number(n));
      const r = await hb("GET", `/projects/${id}`);
      return r.project || r;
    }
    const pickField = (raw, key) => { for (const as of ACCESS_AS[key] || [key]) for (const p of [raw, raw.brief, raw.money, raw.loss, raw.platform, raw.platform?.access, raw.access, raw.people]) if (p && p[as] != null && p[as] !== "") return p[as]; return null; };
    const OLD_CARD = 3 * 3600e3;
    async function quickJobFact(t, picked) {
      if (ACTION.test(t.replace(/\b(e-?mail|phone|number|text)\b(?=.*\b(for|of)\b)/gi, ""))) return null;
      // (Saying "address" settles it, whatever words are in the job's name or street.)
      const fact = JOB_FACTS.find((f) => f.label === "Address" && /\baddress\b/i.test(t)) || JOB_FACTS.find((f) => f.rx.test(t));
      if (!fact) return null;
      // The rest of the sentence names the job.
      let rest = t;
      for (const f of JOB_FACTS) rest = rest.replace(new RegExp(f.rx.source, "gi"), " ");
      rest = rest.replace(/\b(what'?s|whats|what|is|are|was|where|who'?s|who|which|how|do|we|have|has|the|code|number|amount|total|phone|cell|e-?mail|info|information|name|on file|again|for|at|on|of)\b/gi, " ");
      const jobs = picked ? [picked] : await jobsMatching(rest);
      if (!jobs.length) return null;
      if (jobs.length > 1) return askWhich(jobs, (j) => quickJobFact(t, j));
      const j = jobs[0];
      await driveCards(false).catch(() => null);
      const saved = savedJob(j.jobNumber);
      // The saved copy is as of the laptop's last sync: when it hasn't got the answer, or it's old, Homebase gets a few
      // seconds to answer; if it can't, the saved answer stands and says how old it is.
      const codes = fact.keys.some((k) => ACCESS.includes(k)), savedAt = codes ? saved?.accessAsOf : saved?.asOf;
      const old = !!saved && fact.label !== "Address" && Date.now() - Date.parse(savedAt) > OLD_CARD;
      let out = saved && render(jobAsRaw(saved), fact, j), asOf = "";
      if (!out || out.missing || old) {
        try {
          let raw = await within(jobFacts(j.jobNumber), saved ? 4000 : 20000);
          if (codes && saved) {
            // (A code Homebase's answer doesn't carry isn't "no code": the saved one stands, with its date.)
            const m = mergeAccess(raw, saved, ""), kept = m.accessAsOf && fact.keys.some((k) => m.access[k]);
            raw = jobAsRaw({ ...saved, access: m.access });
            if (kept) asOf = `\nThat's as of ${ageText(m.accessAsOf)}.`;
          }
          out = render(raw, fact, j);
        } catch (e) {
          if (!saved) throw e;
          asOf = `\nThat's as of ${ageText(savedAt)}. I couldn't reach Homebase to check.`;
        }
      }
      return { text: `${j.name}${j.address ? ` (${j.address.split(",")[0]})` : ""}\n${out.lines.join("\n") || "Nothing about that in Homebase."}${asOf}` };
    }
    function render(raw, fact, j) {
      const people = (raw.contacts || []).map((c) => ({ name: c.name || "", roles: (c.roles || []).join(", ") || (c.isPrimary ? "Primary" : ""), phone: fmtPhone(c.mobile || c.phone || ""), email: c.email || "" }));
      for (const a of [raw.brief?.adjuster1, raw.brief?.adjuster2]) if (a && typeof a === "object" && a.name && !people.some((c) => c.name === a.name)) people.push({ name: a.name, roles: "Adjuster", phone: fmtPhone(a.mobile || a.phone || ""), email: a.email || "" });
      const person = (p) => [p.name, p.phone, p.email].filter(Boolean).join(" · ");
      const lines = [];
      let missing = false;
      for (const k of fact.keys) {
        if (k === "address") { const a = addressText(raw.address) || j.address; if (a) lines.push(`${a}\nhttps://maps.google.com/?q=${encodeURIComponent(a)}`); else missing = true; continue; }
        if (k === "stage") { lines.push(`${raw.stage || j.stage}${raw.dates?.stageChanged ? ` since ${new Date(raw.dates.stageChanged).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}`); continue; }
        if (k === "adjuster" || k === "homeowner") {
          const rx = k === "adjuster" ? /adjuster/i : /homeowner|owner|customer|primary|insured/i;
          const ps = people.filter((p) => rx.test(p.roles));
          if (!ps.length) missing = true;
          lines.push(...(ps.length ? ps.map(person) : [`No ${k} on the job in Homebase.`]));
          continue;
        }
        if (k === "projectManager") { const pm = raw.people?.projectManager || raw.projectManager; if (!pm) missing = true; lines.push(pm || "No project manager on the job yet."); continue; }
        const v = pickField(raw, k);
        const label = { lockboxCode: "Lockbox", gateCode: "Gate code", accessNotes: "Access notes", alarm: "Alarm", parking: "Parking", pets: "Pets", claimNumber: "Claim #", carrier: "Carrier", proposalAmount: "Proposal", contractAmount: "Contract" }[k] || k;
        const shown = v == null ? null : /Amount$/.test(k) ? usd(v) : typeof v === "object" ? v.name || "" : String(v);
        if (shown) lines.push(fact.keys.length > 1 ? `${label}: ${shown}` : shown);
        else { missing = true; if (fact.keys.length === 1) lines.push(`No ${label.toLowerCase()} in Homebase for this job.`); }
      }
      // (How to get in is often only in the access notes: they come along with a lockbox or gate answer.)
      const more = fact.notes && pickField(raw, "accessNotes");
      if (more) lines.push(`Access notes: ${more}`);
      // (Asked for all the codes, one that's blank isn't a missing answer.)
      return { lines, missing: fact.keys.length > 1 ? !lines.length : missing };
    }

    async function quickCalendar(t) {
      const asks = /\b(calendar|schedule|agenda|appointments?|meetings?|booked|busy|free)\b|\bwhat (do|have) i (got|have)\b|\bwhat'?s (on )?(for |my )?(today|tomorrow)\b/i;
      if (!asks.test(t) || /^\s*(schedule|book|put|add|set up|make|create|move|cancel)\b/i.test(t)) return null;
      // Only a plain question about his own calendar on one day. Any other word (a name, "note", "tell", "this week",
      // "next meeting") means it's something else, and the AI gets it.
      const left = t.toLowerCase().replace(/[’]/g, "'")
        .replace(new RegExp(`\\b(?:next\\s+)?${WEEKDAY}\\b|\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,2}\\/\\d{1,2}\\b|\\bthe\\s+\\d{1,2}(?:st|nd|rd|th)\\b|\\b(?:today|tonight|tomorrow)\\b|\\b(?:this|in the|on)?\\s*(?:morning|afternoon|evening)\\b`, "g"), " ")
        .replace(/\b(calendar|schedule|agenda|appointments?|meetings?|booked|busy|free|what's|whats|what|is|are|am|do|have|has|got|i|my|me|the|a|an|any|anything|on|for|at|of|there|show|read|check|look|like|does|how's|how|hey|ok|okay|keystone|please|going)\b/g, " ");
      if (/[\p{L}\p{N}]/u.test(left)) return null;
      const day = parseDay(t) || localDate();
      const off = offsetOn(day);
      const ev = await calendarList(`${day}T00:00:00${off}`, `${addDays(day, 1)}T00:00:00${off}`);
      const head = day === localDate() ? "Today" : day === addDays(localDate(), 1) ? "Tomorrow" : dayName(day);
      if (!ev.length) return { text: `${head}: nothing on your calendar.` };
      return { text: `${head}:\n${ev.map((e) => `• ${String(e.start).length === 10 ? "All day" : `${clock(e.start)}–${clock(e.end)}`} ${e.title}${e.location ? ` (${e.location.split(",")[0]})` : ""}`).join("\n")}` };
    }

    /** What a booking phrase says: { what, prep, who, day, time, mins }, each empty when it isn't said. */
    function parseBooking(t) {
      const at = findTime(t);
      let body = at ? `${t.slice(0, at.from)} , ${t.slice(at.to)}` : t;
      for (const rx of LENGTHS) body = body.replace(rx, " ");
      body = body.replace(new RegExp(`\\b(?:(?:on|this|next)\\s+)*${WEEKDAY}\\b|\\b(?:today|tonight|tomorrow)\\b|\\b\\d{1,2}\\/\\d{1,2}\\b|\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\bthe\\s+\\d{1,2}(?:st|nd|rd|th)\\b|\\b(?:in the|this)\\s+(?:morning|afternoon|evening)\\b|\\bo'?clock\\b|\\bon (?:my|the) calendar\\b`, "gi"), " ")
        .replace(/[\s,]+/g, " ").replace(/^\s*(?:please\s+)?(?:schedule|book|put|add|set up|make)\s+(?:me\s+)?/i, "").replace(/(?:\s*\b(?:on|at|from|for|with|between|around)\b)+\s*$/i, "").trim();
      const split = body.match(/^(.*?)\s*\b(with|for|at|on)\s+(.+)$/i);
      return { what: (split ? split[1] : body).replace(/^(an?|the)\s+/i, "").trim(), prep: split ? split[2].toLowerCase() : "", who: split ? split[3].trim() : "", day: parseDay(t), time: at?.start || null, mins: at?.mins ?? parseLength(t) };
    }
    /** The calendar entry for a job (or not), with the words for the card. */
    function booking({ title, day, time, mins, location, jobNumber }) {
      const start = `${day}T${time}:00`;
      const endD = new Date(`${start}Z`); endD.setUTCMinutes(endD.getUTCMinutes() + mins);
      const end = endD.toISOString().slice(0, 19);
      const when = `${dayName(day)}, ${clock(`${start}${offsetOn(day)}`)}–${clock(`${end}${offsetOn(end.slice(0, 10))}`)}`;
      return { title, start, end, when, location: location || "", description: jobNumber ? `Job #${jobNumber}` : undefined, jobNumber: jobNumber || null, attendees: [] };
    }
    const bookedText = (b, r) => r.sent ? `Added: ${b.title}, ${b.when}${b.location ? ` at ${b.location.split(",")[0]}` : ""}.`
      : r.waiting ? `It's not on your calendar yet (${r.problem}). ${b.title}, ${b.when} is saved on this phone and goes by itself when it can.`
      : `I couldn't add it: ${r.problem} It's under Waiting to send on the home screen.`;

    async function quickBook(t, picked, o) {
      if (!/^\s*(?:please\s+)?(?:schedule|book|put|add|set up|make)\s+\S/i.test(t) || /\b(note|task|reminder to|to (?:my )?(?:list|tasks))\b/i.test(t) || /\b(invite|with\s+[\w.+-]+@)/i.test(t)) return null;
      // What it is and who/where it's for: the words left once the day, time and length are out.
      const { what: said, prep, who, day, time, mins } = parseBooking(t);
      if (!day || !time || !mins) return null;
      const what = said || "Appointment";
      let job = picked || null;
      if (who && !job) { const js = await jobsMatching(who); if (js.length > 1) return askWhich(js, (j, now) => quickBook(t, j, now)); job = js[0] || null; }
      // A name that only matched the job's street stays in the title.
      const inName = job && jobWords(who).some((w) => wordIn(w, tokens(`${job.jobNumber} ${job.name}`)));
      const extra = job && !picked && !inName && !/\d/.test(who) ? ` (${who})` : "";
      const title = `${what.charAt(0).toUpperCase()}${what.slice(1)}${job ? ` - ${job.name}${extra}` : who ? ` ${prep} ${who}` : ""}`;
      const b = booking({ title, day, time, mins, location: job?.address, jobNumber: job?.jobNumber });
      if (o?.stopped?.()) return { text: "Okay, I stopped." };
      if (!(await io.confirm("Add this to your calendar?", [b.title, b.when, b.location, "No invites"].filter(Boolean)))) return { text: "Okay, I didn't add it." };
      return { text: bookedText(b, await calendarCreate(b)) };
    }

    async function quickTasks(t) {
      if (!/\b(my )?(tasks|to-?dos?|to do list|todo list)\b|\bwhat'?s on my list\b/i.test(t) || /^\s*(add|create|mark|check off|finish|close|delete)\b/i.test(t)) return null;
      const all = await tasks();
      const today = localDate();
      const due = all.filter((x) => x.due && x.due <= today);
      const list = due.length ? due : all.slice(0, 10);
      if (!list.length) return { text: "No open tasks." };
      return { text: `${due.length ? "Due today or overdue" : "Your open tasks"}:\n${list.map((x) => `• ${x.title}${x.due && x.due < today ? " (overdue)" : ""}`).join("\n")}` };
    }

    /** Tries each quick answer in turn; null means "let the AI do it". Never throws. */
    async function quick(text, o) {
      const t = String(text || "").trim().replace(/[?!.]+$/, "");
      if (!t || t.length > 160) return null;
      const picked = await answerWhich(t, o);
      if (picked) return picked;
      for (const f of [quickBook, quickCalendar, quickTasks, quickContact, quickJobFact]) {
        try { if (o?.stopped?.()) return null; const r = await f(t, null, o); if (r) return r; } catch { /* the AI gets it */ }
      }
      return null;
    }

    // ------------------------------------------------------------------ Google (Calendar, Gmail drafts)
    let token = { value: "", until: 0 };
    async function googleToken() {
      const g = setup()?.google;
      if (!g?.refreshToken) throw new Error("Google isn't connected on this phone. Connect Gmail in Keystone on the laptop, then connect the phone again.");
      if (token.value && Date.now() < token.until) return token.value;
      const r = await json({ method: "POST", url: "https://oauth2.googleapis.com/token", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, refresh_token: g.refreshToken, grant_type: "refresh_token" }).toString() });
      if (!r.ok || !r.json.access_token) throw Object.assign(new Error("Google didn't accept this phone's sign-in. Connect the phone again from the laptop."), { signin: true });
      token = { value: r.json.access_token, until: Date.now() + (Number(r.json.expires_in || 3000) - 120) * 1000 };
      return token.value;
    }
    async function google(method, url, body) {
      const r = await json({ method, url, headers: { Authorization: `Bearer ${await googleToken()}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!r.ok) throw Object.assign(new Error(`Google: ${r.json?.error?.message || r.status}`), { status: r.status });
      return r.json;
    }
    async function calendarList(start, end) {
      const q = new URLSearchParams({ timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "40" });
      const r = await google("GET", `https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`);
      return (r.items || []).filter((e) => e.status !== "cancelled").map((e) => ({ title: e.summary || "(no title)", start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date, location: e.location || "", attendees: (e.attendees || []).map((a) => a.email) }));
    }
    /** Puts an event on his calendar (after his yes), or keeps it waiting: see `save`. */
    const calendarCreate = (o) => save("event", o.jobNumber || 0, { title: o.title, start: o.start, end: o.end, location: o.location || "", description: o.description || "", attendees: (o.attendees || []).filter(Boolean) });
    const b64url = (s) => {
      const bytes = new TextEncoder().encode(s);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`);
    /** `o.reply` ({ threadId, messageId, references, subject, to }) makes it a reply in that conversation, to its sender. */
    async function gmailDraft(o) {
      const re = o.reply;
      const line = (s) => String(s || "").replace(/[\r\n]+/g, " ").trim();
      const lines = [`To: ${re?.to ? line(re.to) : (o.to || []).join(", ")}`];
      const cc = (o.cc || []).filter((x) => !re?.to || emailOf(x) !== emailOf(re.to));
      if (cc.length) lines.push(`Cc: ${cc.join(", ")}`);
      if (o.jobNumber) lines.push(`Bcc: office+${Number(o.jobNumber)}@forefrontteam.com`);
      // (Gmail files a reply in the conversation only when the subject is the same one.)
      const subject = re?.subject ? `Re: ${line(re.subject).replace(/^((re|fwd?|fw)\s*:\s*)+/i, "")}` : o.subject || "";
      if (re?.messageId) lines.push(`In-Reply-To: ${line(re.messageId)}`, `References: ${line(`${re.references || ""} ${re.messageId}`)}`);
      lines.push(`Subject: ${encWord(subject)}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", String(o.body || "").replace(/\r?\n/g, "\r\n"));
      await google("POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts", { message: { raw: b64url(lines.join("\r\n")), ...(re?.threadId ? { threadId: re.threadId } : {}) } });
    }

    // ------------------------------------------------------------------ Google Tasks
    async function tasks() {
      const lists = (await google("GET", "https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=20")).items || [];
      const out = [];
      for (const l of lists) {
        const r = await google("GET", `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(l.id)}/tasks?${new URLSearchParams({ showCompleted: "false", maxResults: "100" })}`);
        for (const t of r.items || []) if (t.title?.trim()) out.push({ id: t.id, list: l.id, title: t.title.trim(), due: t.due ? t.due.slice(0, 10) : "", notes: (t.notes || "").slice(0, 200) });
      }
      // Overdue and due today first, then the dated ones, then the rest.
      return out.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
    }
    async function setTaskDone(list, id, done) {
      await google("PATCH", `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(id)}`, done ? { status: "completed" } : { status: "needsAction", completed: null });
    }

    // ------------------------------------------------------------------ Email waiting on Hunter
    const emailOf = (s) => (String(s || "").match(/[\w.+-]+@[\w.-]+\.\w+/) || [""])[0].toLowerCase();
    /** Recent inbox conversations whose newest message is from someone in his contacts (people on jobs first) and not from him. */
    async function emailWaiting() {
      const s = setup() || {};
      const me = (s.me?.email || "").toLowerCase();
      const byEmail = new Map();
      for (const p of s.contacts || []) for (const e of p.emails || []) byEmail.set(e.toLowerCase(), p);
      // Everyone on the job cards too (people added since the phone was connected); the card's word wins. Coworkers aren't customers.
      const office = new Set(["forefrontteam.com", me.split("@")[1] || ""].filter((d) => d && d !== "gmail.com"));
      const onCards = new Map();
      for (const c of (await driveCards(false, 4000).catch(() => null))?.jobs || []) for (const p of c.people || []) {
        const e = emailOf(p.email);
        if (!e || office.has(e.split("@")[1])) continue;
        const had = onCards.get(e) || { name: p.name || e, jobs: [] };
        had.jobs.push({ jobNumber: c.jobNumber, name: c.label || c.name });
        onCards.set(e, had);
      }
      for (const [e, p] of onCards) byEmail.set(e, p);
      const list = (await google("GET", `https://gmail.googleapis.com/gmail/v1/users/me/threads?${new URLSearchParams({ q: "in:inbox newer_than:7d -category:promotions -category:social", maxResults: "20" })}`)).threads || [];
      const out = [];
      let next = 0, missed = null;
      await Promise.all(Array.from({ length: 5 }, async () => {
        while (next < list.length) {
          const t = list[next++];
          const th = await google("GET", `https://gmail.googleapis.com/gmail/v1/users/me/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=To&metadataHeaders=Message-ID&metadataHeaders=References`).catch((e) => { missed = e; return null; });
          const last = th?.messages?.at(-1);
          if (!last) continue;
          const h = (n) => last.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value || "";
          const from = emailOf(h("from"));
          const person = byEmail.get(from);
          if (!from || from === me || !person || !emailOf(h("to")) || !h("to").toLowerCase().includes(me)) continue;
          out.push({ threadId: t.id, at: new Date(Number(last.internalDate) || h("date")).toISOString(), from: person.name, fromEmail: from, messageId: h("message-id"), references: h("references"), subject: h("subject") || "(no subject)", snippet: (last.snippet || "").slice(0, 160), jobNumber: person.jobs?.[0]?.jobNumber || null, jobNumbers: (person.jobs || []).map((x) => x.jobNumber), job: person.jobs?.[0] ? `#${person.jobs[0].jobNumber} ${person.jobs[0].name}` : "" });
        }
      }));
      out.sort((a, b) => b.at.localeCompare(a.at));
      if (missed) out.missed = missed; // (one that couldn't be read may be waiting on him: said, never taken for "clear")
      return out;
    }

    // ------------------------------------------------------------------ Today
    const dayOf = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
    const daysSince = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 864e5)) : null);
    /**
     * What needs Hunter today, built on the phone from Google and Homebase: his calendar, his tasks, email from job
     * people that's waiting on him, and where his own jobs stand (leads without a walk booked, proposals out).
     * Each part that can't be read says why instead of failing the rest. It doesn't know about texts.
     */
    /** The day an event belongs to: today when it started earlier and is still going (an all-day event's end is the day after its last). */
    function eventDay(e, today = dayOf(new Date())) {
      const timed = /T/.test(e.start || "");
      const day = timed ? dayOf(e.start) : String(e.start || "").slice(0, 10);
      if (day >= today) return day;
      const on = timed ? Date.parse(e.end || e.start) > Date.parse(`${today}T00:00:00${offsetOn(today)}`) : String(e.end || "").slice(0, 10) > today;
      return on ? today : day;
    }
    async function today(force) {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      const end = new Date(start.getTime() + 2 * 864e5 - 1);
      const part = async (fn) => { try { const items = await fn(); return { items, ...(items.missed ? { problem: items.missed.message, offline: !!items.missed.offline } : {}) }; } catch (e) { return { items: [], problem: e.message, offline: !!e.offline }; } };
      const [cal, tk, mail, jobs] = await Promise.all([
        // (Each event carries its own day, worked out the same way as "today", so the screen never guesses.)
        part(async () => (await calendarList(start.toISOString(), end.toISOString())).map((e) => ({ ...e, day: eventDay(e) }))),
        // (Tasks overdue 10 days or more have sat too long to be today's work: the laptop offers to tick them off.)
        part(async () => (await tasks()).filter((t) => (!t.due || t.due <= dayOf(end)) && !(t.due && t.due < dayOf(new Date(Date.now() - 10 * 864e5))))),
        part(emailWaiting),
        part(() => myJobs(force)),
      ]);
      // (Homebase out of reach: where the jobs stood when last read, and the problem is still said.)
      if (jobs.problem) jobs.items = savedJobs();
      jobs.items = jobs.items.filter((j) => j.mine);
      const leads = jobs.items.filter((j) => /^(lead|qualify)$/i.test(j.stage)).map((j) => ({ ...j, days: daysSince(j.stageSince), walk: j.nextAppointment }));
      const proposals = jobs.items.filter((j) => /^proposal submitted$/i.test(j.stage)).map((j) => ({ ...j, days: daysSince(j.stageSince) })).sort((a, b) => (b.days ?? 0) - (a.days ?? 0));
      return { at: new Date().toISOString(), today: dayOf(new Date()), calendar: cal, tasks: tk, email: mail, leads: { items: leads, problem: jobs.problem, offline: jobs.offline }, proposals: { items: proposals, problem: jobs.problem } };
    }

    /**
     * The day as one short list, most pressing first: who's waiting on a reply, today's appointments, tasks due,
     * leads with no walk booked, proposals that have sat a few days; then tomorrow and undated tasks. Lines he
     * ticked off today stay off (a task is completed in Google Tasks; the rest are just cleared for the day).
     */
    function doneToday(day) {
      try { const d = JSON.parse(io.get("dayDone") || "null"); return d && d.day === day ? d.ids : []; } catch { return []; }
    }
    function markDone(id, done) {
      const day = dayOf(new Date());
      const ids = doneToday(day).filter((x) => x !== id);
      if (done) ids.push(id);
      io.set("dayDone", JSON.stringify({ day, ids }));
    }
    /**
     * The same clean-up as the laptop's dashboard: a lead already walked or with a walk booked (his calendar, here or
     * in the job card) isn't "book a walk"; "Thanks!", out-of-office and automated mail isn't waiting on him (plain
     * rules, then the laptop's free-AI check from the card); and a line he took off with ✕ stays off until it changes.
     */
    const NO_REPLY_FROM = /(no-?reply|donotreply|do-not-reply|notifications?@|mailer-daemon|calendar-notification|docusign|dropbox|quickbooks|intuit|automated)/i;
    // Plain thanks: the laptop's rule word for word (src/workflows/replyCheck.ts); change both together.
    const OPENER = /^(?:thanks?|thank you|thx|ty|sounds good|perfect|great|awesome|ok(?:ay)?|got it|will do|appreciate (?:it|you|that)|you too|have a (?:great|good|nice)|received|confirmed)\b|^👍/i;
    const ASKS = /\b(please|pls|plz|send|resend|need|call|text|email|but|however|except|missing|revise|sign|move forward|go ahead|proceed|approved?|den(?:y|ied)|declined?|can|could|would|should|will you|let me know|let us know|lets|let's|we'd|i'd|when|what|where|why|how|who|which|change|add|remove|fix|wrong|instead|before|asap|waiting|until|not|don't|doesn't|didn't|isn't|can't|won't|never|still|also|question|schedule|start|ready|cancel(?:l?ed)?|stop|hold|urgent|attached|yes|no)\b/i;
    const NICETIES = /sent from my \w+|get outlook for \w+|have a (?:great|good|nice|wonderful) (?:day|one|night|evening|weekend|week|afternoon)|(?:see|talk to) you (?:then|there|soon|tomorrow|later|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|(?:thank you|thanks?)(?: (?:so|very) much| again| a lot| a bunch)?|sounds good|got it|will do|appreciate (?:it|you|that)|you too|\b(?:thx|ty|ok|okay|great|perfect|awesome|received|confirmed|regards|best|cheers|sincerely|hunter|all|for (?:the|your) (?:update|info|information|help|quick (?:reply|response)))\b/gi;
    function justThanks(text) {
      const s = String(text || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
      if (!s || s.length >= 140 || s.includes("?") || !OPENER.test(s) || ASKS.test(s)) return false;
      const left = s.replace(NICETIES, " ").match(/[\p{L}\p{N}$][\p{L}\p{N}$'.,-]*/gu) || [];
      return left.length <= 3 && left.every((w) => !/^\p{Lu}{3}/u.test(w) && /^\p{Lu}/u.test(w));
    }
    const bareSubject = (s) => String(s || "").replace(/^((re|fwd?|fw)\s*:\s*)+/i, "").trim().toLowerCase();
    function noReply(m, cards) {
      if (/^(automatic reply|auto-?reply|out of office|accepted:|declined:|tentative:|invitation:|updated invitation|cancel+ed event)/i.test(m.subject || "")) return true;
      if (NO_REPLY_FROM.test(m.fromEmail || "")) return true;
      if (justThanks(m.snippet)) return true;
      const c = m.jobNumber ? cards.find((x) => x.jobNumber === Number(m.jobNumber)) : null;
      return !!(c?.replyCheck && c.replyCheck.needsReply === false && (!c.replyCheck.at || !m.at || upTo(m, c.replyCheck.at)) && c.replyCheck.subject && bareSubject(c.replyCheck.subject) === bareSubject(m.subject));
    }
    // House number and street name, however the direction and type are written ("5925 East Evans Avenue" is "5925 E
    // Evans Ave"; "4500 W 38th Ave"; "100 St Paul St"). The same as src/core/street.ts on the laptop.
    const ST_DIR = /^(n|s|e|w|ne|nw|se|sw|north|south|east|west|northeast|northwest|southeast|southwest)$/;
    const ST_TYPE = /^(st|street|ave|av|avenue|ct|court|dr|drive|rd|road|ln|lane|way|blvd|boulevard|cir|circle|pl|place|pkwy|parkway|trl|trail|ter|terrace|hwy|highway)$/;
    const stWords = (s) => String(s || "").toLowerCase().match(/[a-z0-9]+(?:['’-][a-z0-9]+)*|[^\sa-z0-9.]/g) || [];
    function stName(w, i) {
      const word = (k) => (/^[a-z0-9]/.test(w[k] || "") ? w[k] : "");
      const highway = (k) => /^(hwy|highway)$/.test(word(k)) && /^\d+$/.test(word(k + 1));
      const isType = (k) => ST_TYPE.test(word(k)) && !(word(k + 1) && (word(k) === "st" || ST_TYPE.test(word(k + 1)) || ST_TYPE.test(word(k + 2)) || highway(k)));
      while (ST_DIR.test(word(i)) && word(i + 1) && !isType(i + 1)) i++;
      const t = word(i);
      if ((t === "st" || t === "saint") && word(i + 1) && !ST_TYPE.test(word(i + 1))) return `st ${word(i + 1)}`;
      if (highway(i)) return `hwy ${word(i + 1)}`;
      const n = (t.match(/^(\d+)(st|nd|rd|th)$/) || [])[1] || (/^\d+$/.test(t) && ST_TYPE.test(word(i + 1)) ? t : "");
      if (n) return n;
      if (ST_DIR.test(t)) return isType(i + 1) ? t : "";
      return /^[a-z]{2}/.test(t) && !isType(i) ? t : "";
    }
    function streetKey(address) {
      const w = stWords(address), name = /^\d+$/.test(w[0] || "") ? stName(w, 1) : "";
      return name ? { num: w[0], name } : null;
    }
    const onStreet = (text, k) => { const w = stWords(text); return w.some((x, i) => x === k.num && stName(w, i + 1) === k.name); };
    // An email he took off (or marked handled) on the laptop: anything up to that one stays off, a newer one shows.
    const upTo = (m, at) => !!at && Date.parse(m.at) <= Date.parse(at) + 60e3;
    const replyGone = (m, card) => upTo(m, card?.repliesGoneAt);
    function walkKnown(j, card, events) {
      if (card?.calendar?.walkedAt) return true;
      if (card?.calendar?.nextAt && Date.parse(card.calendar.nextAt) > Date.now()) return true;
      const street = streetKey(j.address);
      return (events || []).some((e) => {
        const t = `${e.title} ${e.location || ""}`.toLowerCase();
        return t.includes(`#${j.jobNumber}`) || (street && onStreet(t, street)) || (j.name && j.name.length >= 4 && t.includes(j.name.toLowerCase()));
      });
    }
    // Lines taken off with ✕: kept by what they say, so news (a new email, a new stage) comes back. Let go after 60 days.
    const hideKey = (x) => x.kind === "email" ? `e:${x.threadId}:${x.at || ""}` : `${x.id}|${x.title}|${x.kind === "task" ? "" : x.sub}`.replace(/ · \d+ days?$/, "").replace(/(Proposal out) \d+ days?/, "$1");
    function removed() {
      try { return JSON.parse(io.get("dayRemoved") || "{}") || {}; } catch { return {}; }
    }
    function removeItem(x, undo) {
      const r = removed(), cut = Date.now() - 60 * 864e5;
      if (undo) delete r[hideKey(x)]; else r[hideKey(x)] = new Date().toISOString();
      for (const [k, at] of Object.entries(r)) if (Date.parse(at) < cut) delete r[k];
      io.set("dayRemoved", JSON.stringify(r));
    }
    async function dayList(force) {
      const d = await today(force);
      // The laptop's job cards (in Drive) know what the calendar and the reply check found, and what he took off.
      const cards = (await driveCards(false, 4000).catch(() => null))?.jobs || [];
      const cardOf = (n) => cards.find((c) => c.jobNumber === Number(n)) || null;
      const gone = (n, kind) => !!n && (cardOf(n)?.dismissed || []).includes(kind);
      const time = (iso) => (/T/.test(iso || "") ? new Date(iso).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00", "").replace(" ", "").toLowerCase() : "All day");
      const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
      const now = [], later = [];
      // Someone on several jobs (an adjuster): dealt with only when it's dealt with on each of them.
      const goneEverywhere = (m) => { const on = m.jobNumbers?.length ? m.jobNumbers : [m.jobNumber]; return on.every((n) => replyGone(m, cardOf(n))); };
      for (const m of d.email.items) if (!noReply(m, cards) && !goneEverywhere(m)) now.push({ id: `e:${m.threadId}`, kind: "email", warn: true, title: `Reply to ${m.from}`, sub: `Waiting on you · ${m.subject}`, threadId: m.threadId, at: m.at, from: m.from, fromEmail: m.fromEmail, messageId: m.messageId, references: m.references, jobNumber: m.jobNumber, subject: m.subject, snippet: m.snippet });
      for (const e of d.calendar.items) (e.day === d.today ? now : later).push({ id: `c:${e.start}:${e.title}`, kind: "cal", title: `${e.day === d.today ? "" : "Tomorrow "}${/T/.test(e.start || "") && dayOf(e.start) < d.today ? `Until ${time(e.end)}` : time(e.start)} ${e.title}`, sub: e.location || "", location: e.location || "" });
      for (const t of d.tasks.items) (t.due && t.due <= d.today ? now : later).push({ id: `t:${t.id}`, kind: "task", task: t.id, list: t.list, title: t.title, sub: !t.due ? "Task" : t.due < d.today ? "Task · overdue" : t.due === d.today ? "Task · due today" : "Task · due tomorrow" });
      for (const j of d.leads.items) if (!j.walk && !walkKnown(j, cardOf(j.jobNumber), d.calendar.items) && !gone(j.jobNumber, "walk")) now.push({ id: `l:${j.jobNumber}`, kind: "job", jobNumber: j.jobNumber, title: `Book a walk with ${j.name}`, sub: `${j.stage}${j.days != null ? ` · ${plural(j.days, "day")}` : ""}` });
      for (const j of d.proposals.items) if (!gone(j.jobNumber, "followup")) (j.days != null && j.days >= 3 ? now : later).push({ id: `p:${j.jobNumber}`, kind: "job", jobNumber: j.jobNumber, title: `Follow up with ${j.name}`, sub: `Proposal out${j.days != null ? ` ${plural(j.days, "day")}` : ""}` });
      for (const x of later) x.later = true;
      const ticked = new Set(doneToday(d.today)), hidden = removed();
      const items = [...now, ...later].filter((x) => !ticked.has(x.id) && !hidden[hideKey(x)]);
      const problems = [...new Set([d.email, d.calendar, d.tasks, d.leads].map((x) => x.problem).filter(Boolean))];
      // What couldn't be read, in a few words, so a short list is never taken for a clear day.
      const bad = [["email", d.email], ["calendar", d.calendar], ["tasks", d.tasks], ["jobs", d.leads]].filter(([, x]) => x.problem);
      const names = bad.map(([n]) => n);
      const note = !bad.length ? "" : bad.every(([, x]) => x.offline) ? "No signal" : `Couldn't read your ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}`;
      return { at: d.at, today: d.today, items, waiting: items.filter((x) => x.warn).length, problems, note, unread: names };
    }

    /**
     * The home screen: the next appointment (with its address for a map), the top of the day's list, and the claims
     * waiting on an adjuster (from the job cards in Drive, quietest first). Uses what's already loaded where it can.
     */
    /** The next appointment as of now: the first with a time that isn't over, else an all-day one. */
    function nextUp(events, now = Date.now()) {
      const today = dayOf(new Date(now));
      const left = (events || []).filter((e) => (/T/.test(e.start || "") ? Date.parse(e.end || e.start) > now : String(e.end || e.start).slice(0, 10) > today || String(e.start).slice(0, 10) === today));
      const e = left.find((x) => /T/.test(x.start || "")) || left[0];
      if (!e) return null;
      const timed = /T/.test(e.start || ""), day = eventDay(e, today);
      const when = timed ? new Date(e.start).toLocaleString("en-US", { timeZone: TZ, weekday: dayOf(e.start) === today ? undefined : "short", hour: "numeric", minute: "2-digit" }) : `${day === today ? "" : `${dayName(day).split(",")[0].slice(0, 3)} `}All day`;
      return { title: e.title, start: e.start, end: e.end, location: e.location || "", when, map: e.location ? `https://maps.google.com/?q=${encodeURIComponent(e.location)}` : "" };
    }
    async function homeSummary(day) {
      const now = Date.now();
      let problem = "";
      const upcoming = await calendarList(new Date(now).toISOString(), new Date(now + 36 * 3600e3).toISOString()).catch((e) => { problem = e.message; return []; });
      const cards = (await driveCards(false, 4000).catch(() => null))?.jobs || [];
      const insurance = cards.filter((c) => c.insurance?.waitDays != null).map((c) => ({ jobNumber: c.jobNumber, name: c.label || c.name, days: c.insurance.waitDays, since: c.insurance.waitSince, adjuster: (c.people || []).find((p) => /adjuster/i.test(p.role)) || null })).sort((a, b) => b.days - a.days);
      return { at: new Date(now).toISOString(), upcoming, problem, next: nextUp(upcoming, now), top: (day?.items || []).slice(0, 3), insurance };
    }

    // ------------------------------------------------------------------ The installed app: when it stops opening, and what it still holds
    /** Native.get("expires"): { text, soon } with a warning in `soon` from 2 days before; null when it isn't known. */
    function expiry(iso, now = Date.now()) {
      const at = Date.parse(iso || "");
      if (Number.isNaN(at)) return null;
      const day = dayOf(new Date(at)), today = dayOf(new Date(now));
      const when = day === today ? `today at ${clock(iso)}` : day === addDays(today, 1) ? `tomorrow at ${clock(iso)}` : `${dayName(day).split(",")[0]} at ${clock(iso)}`;
      const soon = at - now > 2 * 864e5 && day > addDays(today, 2) ? "" : at <= now ? "Keystone's 7 days are up. Refresh it in Sideloadly on the PC before you close it." : `Keystone stops opening ${when}. Plug into the PC and refresh it in Sideloadly before then.`;
      return { text: `${dayName(day)} at ${clock(iso)}`, soon };
    }
    /** Native.get("unsent"): [{ kind, job, name, count, title }] of scans and photos still on this phone. */
    function unsent(raw) {
      let list;
      try { list = JSON.parse(raw || "[]"); } catch { return []; }
      return (Array.isArray(list) ? list : []).filter((x) => x && Number(x.count ?? 1) > 0 && /^(scan|photo)$/.test(x.kind)).map((x) => {
        const count = Number(x.count ?? 1);
        return { kind: x.kind, job: Number(x.job) || 0, name: x.name || "", count, title: `${count} ${x.kind}${count === 1 ? "" : "s"}` };
      });
    }
    /** One line of the "waiting to send" list. */
    function waitingLine(x) {
      const d = x.data, job = x.jobNumber ? nameOf(x.jobNumber) : "";
      const what = x.kind === "note" ? "Note" : x.kind === "call" ? `Call ${d.direction === "Inbound" ? "from" : "to"} ${d.who || "someone"}` : "Calendar";
      const text = x.kind === "note" ? d.body : x.kind === "call" ? [d.subject, d.details].filter(Boolean).join(": ") : `${d.title}, ${dayName(d.start.slice(0, 10))} at ${clock(`${d.start}${offsetOn(d.start.slice(0, 10))}`)}`;
      return { id: x.id, title: [what, job].filter(Boolean).join(" · "), text, why: x.stuck ? `Not accepted: ${x.problem}` : x.problem || "Sending…", stuck: !!x.stuck, tried: !!x.tried };
    }

    // ------------------------------------------------------------------ Shop stock (a copy from the laptop)
    function findStock(query) {
      const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
      return (setup()?.stock || []).filter((x) => words.every((w) => `${x.type} ${x.product} ${x.color} ${x.notes} ${x.status}`.toLowerCase().includes(w)));
    }

    // ------------------------------------------------------------------ The tools Gemini can use
    const T = (name, description, properties, required, run) => ({ decl: { name, description, parametersJsonSchema: { type: "object", properties, required: required || [] } }, run });
    const S = { type: "string" }, N = { type: "number" };
    // What a save came to, for the AI: sent, waiting on the phone (which counts as done: it goes by itself), or refused.
    const wrote = (r) => (r.sent ? { done: true } : r.waiting ? { done: true, waiting: true, note: `Not sent yet (${r.problem}). It's saved on this phone and goes by itself. Don't save it again.` } : { done: false, error: r.problem });
    /** What was written, in plain words, for when the AI can't say it itself. */
    const DID = {
      add_note: (a, o) => (o.waiting ? `The note on ${nameOf(a.jobNumber)} is saved on this phone and goes by itself.` : `Saved the note on ${nameOf(a.jobNumber)}.`),
      log_call: (a, o) => (o.waiting ? `The call on ${nameOf(a.jobNumber)} is saved on this phone and goes by itself.` : `Logged the call on ${nameOf(a.jobNumber)}.`),
      set_stage: (a, o) => `Moved ${nameOf(a.jobNumber)} to ${o.to || a.stage}.`,
      calendar_create: (a, o) => (o.waiting ? `"${a.title}" is saved on this phone and goes on your calendar by itself.` : `Added "${a.title}" to your calendar.`),
      gmail_draft: (a) => `Saved the draft to ${(a.to || []).join(", ") || "them"} in Gmail.`,
    };
    const tools = [
      T("find_jobs", "Search Homebase jobs by customer name, address or job number. An empty query lists every open reconstruction job.", { query: S }, [], (a) => findJobs(a.query)),
      T("get_job", "Everything about one job: stage, address, people and their phone numbers and emails, carrier and claim, amounts, the latest team notes.", { jobNumber: N }, ["jobNumber"], (a) => getJob(a.jobNumber)),
      T("find_contact", "Look someone up by name, company, phone or job. Searches Hunter's Keystone contacts and Homebase.", { query: S }, ["query"], (a) => findContact(a.query)),
      T("add_note", "Post a note on a job's Notes tab in Homebase (an update, something learned, a decision). Hunter is asked to confirm first.", { jobNumber: N, body: { type: "string", description: "The note, cleaned up into clear sentences, in Hunter's words. No greeting or signature." } }, ["jobNumber", "body"], async (a) => {
        if (!(await io.confirm(`Add this note to #${a.jobNumber} in Homebase?`, [a.body]))) return { done: false, reason: "Hunter said no." };
        return wrote(await addNote(a.jobNumber, a.body));
      }),
      T("log_call", "Log a phone call on a job in Homebase. Hunter is asked to confirm first.", { jobNumber: N, who: { type: "string", description: "Who the call was with" }, direction: { type: "string", enum: ["Outbound", "Inbound"] }, subject: S, details: S }, ["jobNumber", "who", "subject"], async (a) => {
        if (!(await io.confirm(`Log this call on #${a.jobNumber} in Homebase?`, [`${a.direction === "Inbound" ? "Call from" : "Call to"} ${a.who}`, a.subject, a.details || ""].filter(Boolean)))) return { done: false, reason: "Hunter said no." };
        return wrote(await logCall(a.jobNumber, a));
      }),
      T("set_stage", "Move a job to another stage in Homebase (for example Scope Walk Scheduled, Estimating, Proposal Submitted). Use Homebase's exact stage name; if unsure, call it anyway and the error lists the stages. Hunter is asked to confirm first.", { jobNumber: N, stage: S }, ["jobNumber", "stage"], async (a, o) => {
        const all = await stages();
        const want = all.find((x) => x.toLowerCase() === String(a.stage).trim().toLowerCase());
        if (!want) return { done: false, error: `"${a.stage}" isn't a Homebase stage. The stages are: ${all.join(", ")}.` };
        if (o?.stopped?.()) return { done: false, reason: "Hunter pressed Cancel." };
        if (!(await io.confirm(`Move #${a.jobNumber} to ${want} in Homebase?`, [`New stage: ${want}`]))) return { done: false, reason: "Hunter said no." };
        return { done: true, ...(await setStage(a.jobNumber, want)) };
      }),
      T("my_day", "What needs Hunter today: his calendar for today and tomorrow, his Google Tasks, email from job people waiting on him, his leads that need a scope walk, and his proposals that are out.", {}, [], () => today(false)),
      T("my_jobs", "Hunter's own open jobs (he's the estimator, owner or PM), with stage and days in stage.", {}, [], async () => (await myJobs(false)).filter((j) => j.mine).map((j) => ({ jobNumber: j.jobNumber, name: j.name, stage: j.stage, days: daysSince(j.stageSince), address: j.address }))),
      T("shop_stock", "The shop's overstock (leftover flooring, tile, carpet tile, cove base, grout, waterproofing, adhesive, paint) Hunter wants to use on jobs. Give words to narrow it (\"LVP\", \"tile beige\") or leave query empty for all. A copy from the laptop as of when the phone was last connected.", { query: S }, [], (a) => {
        const s = setup();
        if (!s?.stock?.length) return { problem: "The shop inventory isn't on this phone. Save the inventory sheet in Keystone's inventory folder on the laptop, then run Connect phone again." };
        return { asOf: s.madeAt, items: findStock(a.query).slice(0, 50) };
      }),
      T("calendar_list", "Hunter's calendar between two times (ISO 8601).", { start: S, end: S }, ["start", "end"], (a) => calendarList(a.start, a.end)),
      T("calendar_create", "Put an event on Hunter's calendar and invite people. Times are ISO 8601 local Denver time without an offset (2026-11-12T10:00:00). Hunter is asked to confirm first; invitations go out when he says yes.", { title: S, start: S, end: S, location: S, description: S, attendees: { type: "array", items: S, description: "Email addresses to invite" } }, ["title", "start", "end"], async (a) => {
        const when = `${new Date(a.start).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} to ${new Date(a.end).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
        if (!(await io.confirm("Add this to your calendar?", [a.title, when, a.location || "", a.attendees?.length ? `Invites: ${a.attendees.join(", ")}` : "No invites"].filter(Boolean)))) return { done: false, reason: "Hunter said no." };
        return wrote(await calendarCreate(a));
      }),
      T("gmail_draft", "Save an email as a DRAFT in Hunter's Gmail (never sends). Give jobNumber to copy the job's Homebase address. Plain text; no signature (Gmail adds his).", { to: { type: "array", items: S }, cc: { type: "array", items: S }, subject: S, body: S, jobNumber: N }, ["to", "subject", "body"], async (a) => {
        // A reply started from an email line goes in that conversation (kept until its draft is made, but only for that person).
        const reply = replying && ((a.to || []).some((x) => emailOf(x) === emailOf(replying.to)) || (replying.fresh && !otherPerson(a.to))) ? replying : null;
        if (reply) a = { ...a, reply, to: [reply.to], cc: (a.cc || []).filter((x) => emailOf(x) !== emailOf(reply.to)) };
        if (!(await io.confirm(reply ? "Save this reply as a draft in Gmail?" : "Save this email as a draft in Gmail?", [`To: ${(a.to || []).join(", ")}`, ...(a.cc?.length ? [`Cc: ${a.cc.join(", ")}`] : []), `Subject: ${reply?.subject ? `Re: ${reply.subject.replace(/^((re|fwd?|fw)\s*:\s*)+/i, "")}` : a.subject}`, a.body]))) return { done: false, reason: "Hunter said no." };
        await gmailDraft(a);
        if (reply) replying = null;
        return { done: true, note: "Saved in Gmail Drafts. Hunter sends it himself." };
      }),
    ];

    // ------------------------------------------------------------------ Gemini
    const system = () => {
      const s = setup() || {};
      return `You are Keystone on ${s.me?.name || "Hunter"}'s phone. He is a reconstruction estimator at Forefront Building + Restoration in Colorado and is usually talking to you by voice from a job site or his truck.

Right now it's ${new Date().toLocaleString("en-US", { timeZone: TZ, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })} (Denver time).

How to answer:
- Short and plain: a sentence or two, the facts first. It may be read aloud, so no tables, no markdown headings, no long lists.
- Phone numbers as (303) 555-0100 and emails in full, so he can tap them.
- Use the tools for anything about jobs, people or his calendar. Never make up a job, a number, an amount or a time.
- When he names a job by customer or street, find it with find_jobs first. If more than one could match, ask which.
- An update he dictates ("tell Homebase the homeowner picked the tile") becomes add_note; a call he describes becomes log_call. Clean up dictation, keep his meaning, add nothing he didn't say.
- For a calendar invite, work out the date from what he says ("Thursday at 10"); an hour long unless he says otherwise; use the job's address as the location; invite only people he names, using their email from the job or his contacts. If you don't have an email for someone, say so and ask.
- Email is drafts only. You can't send email and should say so if asked.
- An email draft to insurance (the job's adjuster or the carrier) always copies the homeowner: put the job's primary contact's email in cc. If the job has no email for them, say so.
- The tools that write (notes, calls, calendar, drafts) show him a Yes/No card. If he says no, don't retry; ask what to change.
- To change a job's stage use set_stage. For "what do I have today" use my_day. For his own jobs use my_jobs.
- The shop has overstock he wants used on jobs (shop_stock). When he asks about flooring, tile, cove base, grout, waterproofing, adhesive or paint for a job, check it and say what's on hand and how much.
- You can't see his texts, walk recordings or job folders from the phone; those are on the laptop.`;
    };

    async function gemini(contents, plain) {
      const s = setup();
      if (!s?.gemini?.key) throw new Error("The AI isn't connected on this phone. Connect Gemini in Keystone on the laptop, then connect the phone again.");
      const models = [s.gemini.model, ...(s.gemini.fallbacks || [])].filter((m, i, a) => m && a.indexOf(m) === i);
      let last = null;
      for (const model of models) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await within(json({ method: "POST", url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, headers: { "Content-Type": "application/json", "x-goog-api-key": s.gemini.key }, body: JSON.stringify({ systemInstruction: { parts: [{ text: plain || system() }] }, contents, ...(plain ? {} : { tools: [{ functionDeclarations: tools.map((t) => t.decl) }] }) }) }), 45000, "The AI took too long to answer. Check your signal and try again.");
          if (r.ok) {
            const parts = r.json.candidates?.[0]?.content?.parts || [];
            const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim(), calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
            if (text || calls.length) return { turn: { role: "model", parts }, text, calls, model };
            // An empty answer (a garbled tool call, for one) isn't an answer: once more, then the next model.
            last = new Error("The AI didn't answer. Nothing was saved.");
            continue;
          }
          last = new Error(r.status === 429 ? "The AI is at its free limit for the moment. Try again in a minute." : r.status >= 500 ? "The AI is busy right now. Try again in a minute." : `AI: ${r.json?.error?.message || r.status}`);
          if (r.status < 500) break; // a limit or a bad request: the next model, not the same one again
          await new Promise((res) => setTimeout(res, 1500));
        }
      }
      throw last || new Error("The AI didn't answer. Nothing was saved.");
    }
    /** "Tidy it up" on a dictated note: only when he presses it. */
    const tidy = async (text) => (await gemini([{ role: "user", parts: [{ text }] }], "Clean up this dictated note about a reconstruction job into clear, plain sentences. Keep his words and his meaning, add nothing, leave nothing out. Answer with the note only.")).text;

    /** Keeps the conversation short without cutting a tool call away from its answer. */
    const trim = (c) => {
      if (c.length <= 24) return c;
      let i = c.length - 24;
      while (i < c.length && !(c[i].role === "user" && c[i].parts?.[0]?.text)) i++;
      return c.slice(i);
    };

    /** The conversation with a question the phone answered itself added, so the AI knows what was just said. */
    const remember = (history, q, a) => trim([...(history || []), { role: "user", parts: [{ text: q }] }, { role: "model", parts: [{ text: a }] }]);

    /** Addressed to someone he knows who isn't the one being answered ("...and email Bob too"), not a mistyped address. */
    const otherPerson = (to) => {
      const known = [...(setup()?.contacts || []).flatMap((p) => p.emails || []), ...(savedCards()?.jobs || []).flatMap((c) => (c.people || []).map((p) => p.email))].map(emailOf);
      return (to || []).some((x) => emailOf(x) && (known.includes(emailOf(x)) || /@forefrontteam\.com$/.test(emailOf(x))));
    };
    // The email being answered ("Draft a reply"), until its draft is made.
    let replying = null;
    /**
     * One spoken or typed request, start to finish. `history` is the conversation so far (kept by the caller).
     * `o.reply`: the email this answers. `o.stopped()`: he pressed Cancel; nothing more is done or written.
     */
    async function ask(text, history, onStep, o = {}) {
      const contents = [...(history || []), { role: "user", parts: [{ text }] }];
      replying = o.reply ? { ...o.reply, fresh: true, at: Date.now() } : replying && Date.now() - replying.at < 10 * 60e3 ? { ...replying, fresh: false } : null;
      // What was written so far. If the AI then fails, he's told what was saved, not just the error (or he'd say it again).
      const did = [];
      const finish = (say) => { contents.push({ role: "model", parts: [{ text: say }] }); return { text: say, history: trim(contents) }; };
      const halt = (e) => { if (!did.length) throw e; return finish(`${did.join(" ")} The AI stopped after that, so ask again for anything else you wanted.`); };
      for (let step = 0; step < 8; step++) {
        let r;
        try { r = await gemini(contents); } catch (e) { return halt(e); }
        if (o.stopped?.()) return halt(new Error("Stopped. Nothing was saved."));
        contents.push(r.turn);
        if (!r.calls.length) return { text: r.text, history: trim(contents), model: r.model };
        const answers = [];
        for (const c of r.calls) {
          const t = tools.find((x) => x.decl.name === c.name);
          let out;
          if (o.stopped?.()) out = { done: false, reason: "Hunter pressed Cancel." };
          else {
            onStep?.(c.name, c.args || {});
            try { out = t ? await t.run(c.args || {}, o) : { error: `No tool named ${c.name}` }; } catch (e) { out = { error: e.message }; }
          }
          if (out?.done === true && DID[c.name]) did.push(DID[c.name](c.args || {}, out));
          answers.push({ functionResponse: { name: c.name, ...(c.id ? { id: c.id } : {}), response: { result: out } } });
        }
        contents.push({ role: "user", parts: answers });
        if (o.stopped?.()) return halt(new Error("Stopped. Nothing was saved."));
      }
      return finish([...did, "That took more steps than I could finish. Try asking for one thing at a time."].join(" "));
    }

    return { paired, setup, ask, tidy, remember, quick, savedJob, savedJobs, ageText, outbox, flush, removeWaiting, retryWaiting, waitingLine, parseBooking, booking, bookedText, nextUp, localDate, expiry, unsent, quickContact, driveCards, phoneSave, homeSummary, lookupQuery, parseDay, parseTime, findJobs, getJob, photoTarget, findContact, addNote, logCall, calendarList, calendarCreate, gmailDraft, tools, fmtPhone, telNumber, smsNumber, stages, setStage, myJobs, jobsReadAt, tasks, setTaskDone, emailWaiting, today, dayList, markDone, removeItem, noReply, replyGone, walkKnown, findStock };
  }

  const api = { create, fmtPhone };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.KeystonePhone = api;
})(typeof window !== "undefined" ? window : globalThis);
