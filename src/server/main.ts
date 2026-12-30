#!/usr/bin/env node
import { jobLabels } from "../core/jobLabel.js";
import { safeFileName } from "../core/fileName.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../core/config.js";
import { isKeptCopy, onJsonProblem, readJson, writeJson } from "../core/jsonFile.js";
import { refused } from "./guard.js";
import { sendFile } from "./sendFile.js";
import { describe, makeHub, type Hub } from "../hub.js";
import { MockGmail } from "../connectors/gmail/mock.js";
import { intakeAddress } from "../connectors/homebase/types.js";
import { pullJob, saveNotes, savedNotes } from "../workflows/pull.js";
import { noteAuthor, type HbNote } from "../connectors/homebase/types.js";
import { estimateFiles, sendoff } from "../workflows/sendoff.js";
import { sync } from "../workflows/sync.js";
import { asLater } from "../core/approval.js";
import { syncFiles, uploadToHomebase } from "../workflows/files.js";
import { syncAll, type SyncAllResult } from "../workflows/background.js";
import { sittingDays as sittingDaysOf } from "../workflows/taskCheck.js";
import { itemKey, notDismissed } from "../workflows/dismissed.js";
import { editContact, editFields, FIELDS, fieldValues, SECTIONS, setAdjuster } from "../workflows/fields.js";
import { timeline } from "../workflows/timeline.js";
import { briefItems, REMINDER_GROUPS, reminders, waitingOn, waitingWhy } from "../workflows/reminders.js";
import { checkEmailButtons } from "../workflows/briefEmails.js";
import { replyReferences } from "../workflows/conversation.js";
import { huddleAdd, huddleClearDone, huddleList, huddleRemove, huddleUpdate } from "../workflows/huddle.js";
import { STAGES, type Job } from "../core/job.js";
import { TemplateWriter, type Recipient } from "../workflows/writer.js";
import { autoFile, dismissUnfiled, fileMessage, inboxState } from "../workflows/inbox.js";
import { addFile } from "../workflows/uploads.js";
import { freeSlots } from "../connectors/calendar/index.js";
import { CARD_GONE, EventBus, WebApprover } from "./events.js";
import { Studio } from "../agent/studio.js";
import { aiName, aiOffReason, aiProvider, aiReady, claudeOnlyReady } from "../agent/llm.js";
import { allContacts, findContacts, noteAddresses, noteMessages } from "../workflows/contacts.js";
import { BRIEF, briefDue } from "../workflows/brief.js";

/**
 * Keystone's screen: a local web app on 127.0.0.1 (the desktop window will load the same thing). Every action runs the
 * same workflows as the CLI; anything that changes Homebase, sends an email or overwrites an estimate asks first.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
const bus = new EventBus();
const approver = new WebApprover(bus);
const hub: Hub = makeHub(cfg, approver);
const studio = new Studio(hub, (e) => bus.emit({ type: "studio", ...e }));
let currentJob: number | undefined;
hub.say = (text) => {
  console.log(text);
  bus.emit({ type: "log", text, job: currentJob });
};
hub.notice = (text) => bus.emit({ type: "notice", text });
hub.onDraft = (d) => bus.emit({ type: "draft-open", ...d });

// A damaged file is said on the page as well as in the activity log. One found before the page was open waits for it.
const unsaid: string[] = [];
let pageOpened = false;
onJsonProblem((text) => { hub.say(text); if (pageOpened) bus.emit({ type: "notice", text }); else unsaid.push(text); });
hub.jobs.onProblem = (text) => { hub.say(text); bus.emit({ type: "notice", text }); };

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return void res.destroy(); // failed partway through an answer
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Saves an upload straight to a temporary file as it arrives, so a big file (a zip of every photo on a job) never
 * has to fit in memory. Over the limit, the rest is read and thrown away so the page gets a proper answer.
 */
async function saveUpload(req: IncomingMessage, limit = 2 * 1024 ** 3): Promise<{ tmp: string }> {
  const { createWriteStream, mkdtempSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const tmp = path.join(mkdtempSync(path.join(os.tmpdir(), "keystone-up-")), "file");
  const out = createWriteStream(tmp);
  let n = 0, over = false;
  try {
    for await (const c of req) {
      n += c.length;
      if (n > limit) { over = true; continue; }
      if (!out.write(c)) await new Promise((r) => out.once("drain", r));
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  if (over) {
    rmSync(path.dirname(tmp), { recursive: true, force: true });
    throw new Error("That file is over 2 GB, which is more than Keystone can take in one piece.");
  }
  return { tmp };
}

function listTree(dir: string, base = ""): { name: string; size: number; modified: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const full = path.join(dir, f);
    const rel = base ? `${base}/${f}` : f;
    return statSync(full).isDirectory() ? listTree(full, rel) : [{ name: rel, size: statSync(full).size, modified: statSync(full).mtime.toISOString() }];
  });
}

async function body(req: IncomingMessage): Promise<any> {
  req.setEncoding("utf8"); // a long email arrives in pieces, and one can end in the middle of a “ or –
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

/** false (the page keeps what he typed) when he said No or Homebase refused some of it. */
const allSaved = (r: Record<string, { ok: boolean }> | null) => !!r && Object.values(r).every((x) => x.ok);

/** Runs a workflow in the background; progress and approvals stream to the page. */
function task(label: string, job: number | undefined, fn: () => Promise<unknown>, after?: "timeline" | "mail" | "job") {
  const id = crypto.randomUUID();
  bus.emit({ type: "task", id, state: "running", label, job });
  currentJob = job;
  fn()
    .then((r) => {
      // false = he said No on its card: the page keeps what he typed.
      bus.emit({ type: "task", id, state: "done", label, job, ...(r === false ? { declined: true } : {}) });
      if (after) bus.emit({ type: "changed", job, what: after });
    })
    .catch((e) => {
      console.error(e);
      bus.emit({ type: "task", id, state: "error", label, job, error: (e as Error).message });
    })
    .finally(() => {
      currentJob = undefined;
      void hub.homebase.close?.();
    });
  return { taskId: id };
}

function listDir(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => statSync(path.join(dir, f)).isFile() && f !== "index.json" && !isKeptCopy(f))
    .map((f) => ({ name: f, size: statSync(path.join(dir, f)).size, modified: statSync(path.join(dir, f)).mtime.toISOString() }))
    .sort((a, b) => b.modified.localeCompare(a.modified));
}

function inside(file: string, dir: string) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function noteAfter(n: number, kind: "email" | "call" | "send-off", text: string) {
  if (!aiReady(hub)) return;
  const { suggestNote } = await import("../agent/summarize.js");
  await suggestNote(hub, n, { kind, text });
  bus.emit({ type: "changed", job: n, what: "timeline" });
}

// ---------------------------------------------------------------- job page

async function jobView(n: number) {
  if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: true });
  const [hb, raw] = await Promise.all([hub.homebase.getJob(n), hub.homebase.rawJob?.(n).catch(() => null) ?? Promise.resolve(null)]);
  const local = hub.jobs.get(n);
  let hbFiles: { docs: any[]; toUpload: { name: string; kind: string }[] } = { docs: [], toUpload: [] };
  try {
    const r = await syncFiles(hub, n);
    hbFiles = { docs: r.docs, toUpload: r.toUpload.map((f) => ({ name: f.name, kind: f.kind })) };
  } catch (e) {
    console.error(e);
  }
  const primary = (raw?.contacts ?? []).find((c: any) => c.isPrimary) ?? null;
  return {
    homebase: { ...hb, name: local.customer.company ? local.name : hb.name, text: undefined },
    local,
    stock: (await import("../workflows/inventory.js")).stockForJob(hub, n),
    folder: hub.jobs.folder(n),
    projectName: raw?.name ?? "",
    fields: raw ? fieldValues(raw) : {},
    address: raw?.address ?? null,
    customer: primary ? { id: primary.id, name: primary.name, email: primary.email, phone: primary.phone ?? primary.mobile } : null,
    adjusters: [raw?.brief?.adjuster1 ?? null, raw?.brief?.adjuster2 ?? null],
    carrier: raw?.brief?.carrier ? { id: raw.brief.carrier.id, name: raw.brief.carrier.name } : null,
    files: {
      ...Object.fromEntries((["estimate", "sketch", "notes", "files"] as const).map((s) => [s, listDir(hub.jobs.path(n, s))])),
      attachments: listTree(hub.jobs.path(n, "email", "attachments")).sort((a, b) => b.name.localeCompare(a.name)),
      photosAdded: listDir(hub.jobs.path(n, "photos")).filter((f) => /\.(jpe?g|png|heic|webp|gif)$/i.test(f.name)),
    },
    hbFiles,
    hasEstimate: !!estimateFiles(hub, n).estimateJson,
    intake: intakeAddress(n),
  };
}

async function photosView(n: number) {
  const job = hub.jobs.exists(n) ? hub.jobs.get(n) : null;
  if (!job?.companycamProjectId) return { linked: false, photos: [] };
  const [project, photos] = await Promise.all([hub.photos.project?.(job.companycamProjectId).catch(() => null) ?? Promise.resolve(null), hub.photos.listPhotos(job.companycamProjectId)]);
  // Mock photos are local files; serve those through Keystone. Real ones load straight from CompanyCam.
  const src = (u: string) => (/^https?:/.test(u) ? u : `/api/fixture-photo/${encodeURIComponent(path.basename(u))}`);
  return {
    linked: true,
    kind: hub.photos.kind,
    projectId: job.companycamProjectId,
    url: project?.url ?? `https://app.companycam.com/projects/${job.companycamProjectId}`,
    embedUrl: project?.embedUrl ?? null,
    photos: photos.map((p) => ({ id: p.id, at: p.capturedAt, description: p.description, creator: p.creator, thumb: src(p.thumb || p.web), web: src(p.web), original: src(p.original), page: p.url })),
  };
}

// ---------------------------------------------------------------- mail

/** Which jobs a thread is about, remembered per thread (Homebase's lookup is a network trip). */
const threadJobs = new Map<string, { at: number; jobs: { jobNumber: number; name: string; address: string; stage: string }[] }>();
async function mailThread(id: string) {
  const t = await hub.gmail.getThread(id);
  // Contacts are saved after the email is on screen, not before (the data folder can be a slow Drive folder).
  setImmediate(() => { try { noteMessages(hub, t.messages); } catch { /* next time */ } });
  // Which job is this about? Homebase's suggest door, from the addresses, job numbers and streets in it.
  const addresses = [...new Set(t.messages.flatMap((m) => [m.from, ...m.to, ...m.cc]).map((a) => a.match(/[\w.+-]+@[\w.-]+/)?.[0]?.toLowerCase()).filter((a): a is string => !!a && !a.endsWith("@forefrontteam.com")))];
  const text = t.messages.map((m) => `${m.subject} ${m.body}`).join(" ");
  const numbers = [...new Set([...text.matchAll(/(?:#|job\s*)(\d{4})\b/gi)].map((x) => x[1]))];
  const streets = [...new Set([...text.matchAll(/\b\d{2,6}\s+(?:[NSEW]\.?\s+)?[A-Z][a-z]+(?:\s[A-Z][a-z]+)?\s(?:St|Street|Ave|Avenue|Ct|Court|Dr|Drive|Rd|Road|Ln|Lane|Way|Blvd|Cir|Circle|Pl|Place|Pkwy|Trl|Ter)\b/g)].map((x) => x[0]))].slice(0, 10);
  // Homebase is asked once per thread (remembered 10 minutes) and never holds the email up more than 2.5 seconds.
  const known = threadJobs.get(id);
  let jobs = known && Date.now() - known.at < 10 * 60_000 ? known.jobs : null;
  if (!jobs) {
    const ask = (hub.homebase.suggestJobs?.({ addresses: addresses.slice(0, 50), numbers, streets }).catch(() => []) ?? Promise.resolve([])).then((r) => {
      const list = (r ?? []).slice(0, 3).map((j) => ({ jobNumber: j.jobNumber, name: j.name, address: j.address, stage: j.stage }));
      threadJobs.set(id, { at: Date.now(), jobs: list });
      return list;
    });
    jobs = await Promise.race([ask, new Promise<null>((r) => setTimeout(() => r(null), 2500))]) ?? [];
  }
  // Drafts in the thread are marked (and Claude's say what made them), so they can't be mistaken for sent mail.
  const { generatedDrafts } = await import("../workflows/generated.js");
  const gen = generatedDrafts(hub);
  // Copies forwarded to office+<job#> for Homebase's log aren't shown in the conversation (unless that's all it is).
  const { isLogCopy } = await import("../workflows/inbox.js");
  const real = t.messages.filter((m) => m.labelIds?.includes("DRAFT") || !isLogCopy({ to: m.to.join(", "), cc: m.cc.join(", ") }));
  const messages = (real.length ? real : t.messages).map((m) => {
    if (!m.labelIds?.includes("DRAFT")) return m;
    const g = gen.find((x) => (m.messageIdHeader && x.messageId === m.messageIdHeader) || x.draftId === m.id);
    return { ...m, draft: { generated: !!g, source: g?.source, jobNumber: g?.jobNumber } };
  });
  return { ...t, messages, jobs };
}

function resolveAttachments(list: { job: number; path: string }[] = []) {
  return list.map((a) => {
    const file = path.join(hub.jobs.folder(a.job), a.path);
    if (!inside(file, hub.jobs.folder(a.job)) || !existsSync(file)) throw new Error(`Attachment not found: ${a.path}`);
    return file;
  });
}

// ---------------------------------------------------------------- routes

const port = Number(process.env.HUB_PORT || 4317);
const host = process.env.HUB_HOST || "127.0.0.1";
const server = http.createServer(async (req, res) => {
  try {
    const no = refused(req, { host, port: (server.address() as { port: number } | null)?.port ?? port });
    if (no) return send(res, 403, { error: no });
    const url = new URL(`http://localhost${req.url ?? "/"}`);
    const p = url.pathname;
    const q = (k: string) => url.searchParams.get(k) ?? "";
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "SAMEORIGIN" });
      return res.end(readFileSync(path.join(HERE, "ui.html")));
    }
    if (p === "/game.js") {
      // Game mode: the pixel art, sounds, HUD and Quest Board (only loaded into the page; nothing on the server).
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(readFileSync(path.join(HERE, "game.js")));
    }
    if (p.startsWith("/game-art/")) {
      // Game mode's art and music (from Hunter's Little Town game; see game-art/CREDITS.md). Plain file names only.
      const f = p.slice("/game-art/".length);
      if (!/^[a-z0-9_]+\.(png|ogg|json)$/.test(f) || !existsSync(path.join(HERE, "game-art", f))) return send(res, 404, { error: "Not found" });
      return await sendFile(res, path.join(HERE, "game-art", f), f, { headers: { "Cache-Control": "max-age=86400" } });
    }
    if (p === "/api/game") {
      const { gameState } = await import("../workflows/game.js");
      const plan = readPlan();
      return send(res, 200, gameState(hub, reminders(hub, { needsUpload: new Set((lastSync?.needsUpload ?? []).map((x) => x.jobNumber)) }), "startedAt" in plan ? plan : null, q("seen")));
    }
    if (p === "/api/events") {
      bus.attach(res);
      pageOpened = true;
      for (const text of [...unsaid.splice(0), ...hub.jobs.problems()]) res.write(`data: ${JSON.stringify({ type: "notice", text })}\n\n`);
      return;
    }
    if (p === "/api/update" && req.method === "POST") {
      // Restart into the newer version: the start file sees exit code 75, updates and starts Keystone again.
      // (The update is applied here too, so it lands even if Keystone was started some other way than the start file.)
      send(res, 200, { ok: true });
      setTimeout(async () => {
        const { spawnSync } = await import("node:child_process");
        try { spawnSync(process.execPath, [path.join(cfg.hubRoot, "scripts", "update.mjs")], { cwd: cfg.hubRoot, stdio: "inherit", timeout: 900_000 }); } catch { /* the start file tries again */ }
        hub.jobs.flushCopies();
        process.exit(75);
      }, 400);
      return;
    }
    if (p === "/api/texts/backup" && req.method === "POST") {
      // "Back up my phone now" (the Texts chip): same as the automatic one, without waiting for it to be old.
      if (!hub.phoneBackup) return send(res, 400, { error: "iPhone auto-backup is off on this machine." });
      void checkPhoneBackup(true).then((r) => { if (r === "no-phone") hub.say("No iPhone is plugged into this PC. Plug it in with its cable and try again."); });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/status-updates" && req.method === "POST") {
      const b = await body(req);
      runStatusUpdates(b.force !== false, true);
      return send(res, 200, { ok: true });
    }
    if (p === "/api/budget" && req.method === "GET") {
      const { budgetReport } = await import("../workflows/spend.js");
      return send(res, 200, { ...(await budgetReport(cfg.stateDir, hub.claudeCost)), adminKey: !!hub.claudeCost });
    }
    if (p === "/api/budget" && req.method === "POST") {
      // Hunter's own numbers: a monthly budget per provider, or the rate for a Gemini model.
      const spend = await import("../workflows/spend.js");
      const b = await body(req);
      if (b.provider === "claude" || b.provider === "google") spend.setBudget(cfg.stateDir, b.provider, b.budget == null || b.budget === "" ? null : Number(b.budget));
      if (typeof b.model === "string" && b.model) spend.setGeminiRate(cfg.stateDir, b.model, b.rate && Number.isFinite(Number(b.rate.in)) && Number.isFinite(Number(b.rate.out)) ? { in: Number(b.rate.in), out: Number(b.rate.out) } : null);
      return send(res, 200, { ...(await spend.budgetReport(cfg.stateDir, hub.claudeCost)), adminKey: !!hub.claudeCost });
    }
    if (p === "/api/status") {
      const ver = await import("./version.js");
      return send(res, 200, {
        version: await ver.runningVersion(cfg.hubRoot),
        updatesWaiting: await ver.updatesWaiting(cfg.hubRoot).catch(() => 0),
        lastUpdate: ver.lastUpdate(cfg.hubRoot),
        lines: describe(hub),
        homebase: hub.homebase.kind,
        gmail: hub.gmail.kind,
        gmailFull: hub.gmail.fullAccess?.() ?? false,
        companycam: hub.photos.kind,
        texts: hub.texts.kind === "iphone-backup" ? hub.texts.status() : null,
        walks: cfg.walks.dir ? (await import("../workflows/walks.js")).walksStatus(hub) : null,
        calendar: hub.calendar.kind,
        calendarConnected: hub.calendar.connected(),
        tasksConnected: hub.tasks.connected(),
        emailTasks: (await import("../agent/emailTasks.js")).enabled(hub),
        agent: aiReady(hub),
        ai: { provider: aiProvider(hub), name: aiName(hub), model: aiProvider(hub) === "gemini" ? cfg.ai.geminiModel : cfg.model, offReason: aiReady(hub) ? "" : aiOffReason(hub) },
        estimator: claudeOnlyReady(hub),
        me: cfg.homebase.me,
        jobsRoot: cfg.jobsRoot,
      });
    }
    // ---- Spotify: only the app's client ID lives on Keystone (in .env); sign-in tokens stay in the browser.
    if (p === "/api/settings/spotify" && req.method === "GET") return send(res, 200, { clientId: cfg.spotify.clientId });
    if (p === "/api/settings/spotify" && req.method === "POST") {
      const b = await body(req);
      const id = String(b.clientId ?? "").trim();
      if (!/^[0-9a-f]{32}$/i.test(id)) return send(res, 400, { error: "That doesn't look like a Spotify Client ID (32 letters and numbers, from your app's Settings)." });
      const { setEnv } = await import("../cli/connect.js");
      setEnv({ SPOTIFY_CLIENT_ID: id });
      cfg.spotify.clientId = id;
      return send(res, 200, { ok: true });
    }
    if (p === "/api/notes/recent") return send(res, 200, { me: cfg.homebase.me, notes: recentNotes(Number(q("days") || 14)), people: teamPeople() });
    if (p === "/api/meta") {
      return send(res, 200, { fields: FIELDS, sections: SECTIONS, vocab: (await hub.homebase.vocabulary?.().catch(() => ({}))) ?? {}, reminderGroups: REMINDER_GROUPS, stages: STAGES });
    }
    if (p.startsWith("/api/fixture-photo/")) {
      const f = path.join(cfg.hubRoot, "fixtures", "photos", path.basename(decodeURIComponent(p.slice(19))));
      return await sendFile(res, f, path.basename(f));
    }

    // ---- Today
    if (p === "/api/today") {
      const upload = new Set((lastSync?.needsUpload ?? []).map((x) => x.jobNumber));
      return send(res, 200, { reminders: reminders(hub, { needsUpload: upload }), groups: REMINDER_GROUPS, lastSync: lastSync?.at ?? null, folders: hub.jobs.list().length, unfiled: inboxState(hub).unfiled, autoFiling: hub.gmail.kind === "google" && (hub.gmail.fullAccess?.() ?? false), teamChanges: (await import("../workflows/teamFix.js")).teamChanges(hub).length });
    }
    // ---- the dashboard: everything on one page, from the job folders the sync keeps fresh (no extra Homebase calls)
    if (p === "/api/team/fix" && req.method === "POST") {
      const { fixTeams, teamChanges } = await import("../workflows/teamFix.js");
      const n = teamChanges(hub).length;
      if (!n) return send(res, 200, { ok: true, changes: 0 });
      task(`Set the team on ${n} job${n === 1 ? "" : "s"}`, undefined, async () => { await fixTeams(hub, { now: true }); bus.emit({ type: "changed", what: "job" }); }, "job");
      return send(res, 202, { ok: true, changes: n });
    }
    if (p === "/api/dismiss" && req.method === "POST") {
      const b = await body(req);
      const { dismiss } = await import("../workflows/dismissed.js");
      if (!b.key) return send(res, 400, { error: "Nothing to remove." });
      dismiss(hub, String(b.key), !!b.undo);
      // The job cards in Drive carry what was taken off, so the phone's My day hides it too.
      try { (await import("../workflows/jobCards.js")).writeJobCards(hub); } catch { /* next sync writes them */ }
      return send(res, 200, { ok: true });
    }
    if (p === "/api/handoffs/check" && req.method === "POST") {
      const { checkContractsSigned, handoffReview } = await import("../workflows/contractSigned.js");
      const b = await body(req);
      const made = await checkContractsSigned(hub, { draftFor: Number(b.job) || undefined });
      if (made.length) { hub.say(`Drafted ${made.length} hand-off email${made.length === 1 ? "" : "s"} (signed and deposit paid): they're in AI drafts.`); bus.emit({ type: "changed", what: "mail" }); }
      bus.emit({ type: "changed", what: "job" });
      return send(res, 200, { drafted: made, review: handoffReview(hub) });
    }
    if (p === "/api/covering") {
      const cv = await import("../workflows/covering.js");
      if (req.method === "POST") {
        const b = await body(req);
        const c = cv.setCovering(hub, !!b.on);
        hub.say(c.on ? `Covering for ${c.pm}: her jobs are on the dashboard, and her production work counts as yours in tasks and the brief.` : `Stopped covering for ${c.pm}.`);
        bus.emit({ type: "changed", what: "job" });
        return send(res, 200, c);
      }
      return send(res, 200, { ...cv.covering(hub), jobs: cv.covering(hub).on ? cv.coveringJobs(hub) : [] });
    }
    if (p === "/api/dashboard") {
      const upload = new Set((lastSync?.needsUpload ?? []).map((x) => x.jobNumber));
      const all = hub.jobs.active();
      const open = all.filter((j) => !["Payment Received", "Closed Lost"].includes(j.stage));
      // Only what Hunter acts on: the brief's filter, nothing he took off with ✕, no "not touched" or Homebase-card items.
      const { dashboardItems } = await import("../workflows/reminders.js");
      const rem = notDismissed(hub, dashboardItems(reminders(hub, { needsUpload: upload }), { coveringPm: coveringNow().on })).map((r) => ({ ...r, key: itemKey(r) }));
      const byStage = STAGES.map((s) => {
        const js = open.filter((j) => j.stage === s);
        return { stage: s, count: js.length, amount: js.reduce((t, j) => t + (j.pulse.proposalAmount ?? 0), 0) };
      }).filter((x) => x.count);
      const proposals = open
        .filter((j) => j.stage === "Proposal Submitted")
        .map((j) => ({ jobNumber: j.jobNumber, name: j.name, amount: j.pulse.proposalAmount, lastTouchAt: j.pulse.lastTouchAt || j.stageSince, lastTouch: j.pulse.lastTouch, waiting: !!(waitingOn(j).email || waitingOn(j).text) }))
        .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));
      const activity = all
        .flatMap((j) => j.log.filter((l) => !/^(Pulled from Homebase|From Homebase:)/.test(l.what)).map((l) => ({ ...l, jobNumber: j.jobNumber, name: j.name })))
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 15);
      const count = (k: string) => rem.filter((r) => r.kind === k).length;
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart.getTime() + 864e5);
      const schedule = hub.calendar.connected() ? await (await import("../workflows/myEvents.js")).myEvents(hub, { start: dayStart.toISOString(), end: dayEnd.toISOString() }).catch(() => []) : [];
      const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
      const tasksDue = hub.tasks.connected() ? (await hub.tasks.tasks().catch(() => [])).filter((t) => !t.completed && t.due && t.due <= todayStr && sittingDaysOf(t) === null).sort((a, b) => (a.due ?? "").localeCompare(b.due ?? "")) : [];
      return send(res, 200, {
        totals: {
          open: open.length,
          waiting: count("reply"),
          estimate: count("estimate"),
          followup: count("followup"),
          adjuster: count("adjuster"),
          proposalsOut: proposals.length,
          proposalsAmount: proposals.reduce((t, x) => t + (x.amount ?? 0), 0),
          stale: count("stale"),
        },
        byStage,
        proposals: proposals.slice(0, 12),
        insurance: (await import("../workflows/reminders.js")).waitingOnInsurance(hub),
        // The brief's own rule: with a fresh draft made, the job is under "Drafts waiting to send" instead.
        finishedNotSent: await import("../workflows/reminders.js").then((r) => {
          const toSend = new Set(r.reminders(hub).filter((x) => x.kind === "send").map((x) => x.jobNumber));
          return r.finishedNotSent(hub.jobs).filter((x) => toSend.has(x.jobNumber));
        }),
        handoffs: (await import("../workflows/contractSigned.js")).handoffReview(hub),
        covering: await import("../workflows/covering.js").then((cv) => ({ ...cv.covering(hub), jobs: cv.covering(hub).on ? cv.coveringJobs(hub) : [] })),
        schedule,
        travel: await import("../workflows/travel.js").then(async (t) => t.travelFor(hub, schedule, { calendars: await myCalendars() })).catch(() => ({})),
        tasksDue,
        huddle: huddleList(hub),
        walks: (await import("../workflows/walks.js")).walks(hub).filter((w) => w.status !== "filed").slice(-10),
        // Tasks: open ones the task check hasn't flagged as done or not his; the page shows overdue, today and the
        // next week, and folds the rest away.
        tasksOpen: hub.tasks.connected() ? await (async () => { const { flaggedTasks, sittingDays } = await import("../workflows/taskCheck.js"); return (await hub.tasks.tasks().catch(() => [])).filter((t) => !t.completed && !flaggedTasks.has(t.id) && sittingDays(t) === null).sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.title.localeCompare(b.title)).slice(0, 60); })() : [],
        tasksConnected: hub.tasks.connected(),
        calendarConnected: hub.calendar.connected(),
        activity,
        reminders: rem,
        groups: REMINDER_GROUPS,
        unfiled: inboxState(hub).unfiled,
        teamChanges: (await import("../workflows/teamFix.js")).teamChanges(hub).length,
        autoFiling: hub.gmail.kind === "google" && (hub.gmail.fullAccess?.() ?? false),
        lastSync: lastSync?.at ?? null,
        folders: all.length,
      });
    }
    if (p === "/api/plan" && req.method === "GET") {
      // A brief line that is a Google Task shows ticked when the task is done anywhere (brief, dashboard, phone,
      // Google itself): its state is read from Google every time, not just from the brief's own ticks.
      const cur = readPlan();
      let taskState: Record<string, boolean> = {};
      const tags = "tasks" in cur && cur.tasks ? Object.entries(cur.tasks) : [];
      if (tags.length && hub.tasks.connected()) {
        const all = await hub.tasks.tasks({ showCompleted: true }).catch(() => null);
        if (all) {
          const byId = new Map(all.map((t) => [t.id, t.completed]));
          taskState = Object.fromEntries(tags.map(([tag, t]) => [tag, byId.has(t.id) ? !!byId.get(t.id) : true])); // a task that's gone counts as done
        }
      }
      return send(res, 200, { ...cur, schedule: BRIEF, taskState });
    }
    if (p === "/api/plan/check" && req.method === "POST") {
      // Tick an item of the brief off (or back on). Kept with the brief, so a new brief starts with none ticked.
      const b = await body(req);
      const cur = readPlan();
      if (!("startedAt" in cur) || cur.state === "running") return send(res, 409, { error: "There's no finished brief to tick off." });
      const done = { ...(cur.done ?? {}) };
      if (b.done) done[String(b.key)] = true;
      else delete done[String(b.key)];
      // Ticking off a line about a job counts as contact with them (a call or text Keystone can't see), so its
      // follow-up waits; unticking puts back what was there.
      const ticks = { ...(cur.ticks ?? {}) };
      const n = Number(b.job);
      if (n && hub.jobs.exists(n)) {
        const f = hub.jobs.get(n).followups;
        if (b.done) { ticks[String(b.key)] = { job: n, prev: f.doneAt }; hub.jobs.upsert(n, { followups: { ...f, doneAt: new Date().toISOString() } }); }
        else if (ticks[String(b.key)]) { hub.jobs.upsert(n, { followups: { ...f, doneAt: ticks[String(b.key)].prev } }); delete ticks[String(b.key)]; }
      }
      // A line that is a Google Task: ticking it checks the task off in Google Tasks (and unticking reopens it).
      const gt = typeof b.task === "string" ? cur.tasks?.[b.task] : undefined;
      let taskNote = "";
      if (gt) {
        try {
          await hub.tasks.update(gt.listId, gt.id, { completed: !!b.done });
          taskNote = b.done ? `Checked off in Google Tasks: ${gt.title}` : `Reopened in Google Tasks: ${gt.title}`;
          hub.say(taskNote);
        } catch (e) {
          return send(res, 502, { error: `Couldn't update Google Tasks: ${(e as Error).message}` });
        }
      }
      savePlan({ ...cur, done, ticks });
      bus.emit({ type: "changed", what: "plan" });
      if (gt) bus.emit({ type: "changed", what: "tasks" }); // the dashboard's task card and anything else listing it
      return send(res, 200, { done });
    }
    if (p === "/api/plan" && req.method === "POST") {
      const r = startPlan("button");
      return "error" in r ? send(res, r.code, { error: r.error }) : send(res, 202, r);
    }

    // ---- job list
    if (p === "/api/jobs" && req.method === "GET") {
      const jobs = await hub.homebase.listJobs({ openOnly: q("all") !== "1", details: true });
      const local = new Map(hub.jobs.list().map((j) => [j.jobNumber, j]));
      const rem = reminders(hub);
      // Property-management jobs go by the management company (job.json), not Homebase's owner name.
      const named = jobs.map((j) => ({ ...j, name: local.get(j.jobNumber)?.customer.company ? local.get(j.jobNumber)!.name : j.name, company: local.get(j.jobNumber)?.customer.company || "" }));
      // "LCP Development: 5925 E Evans", "McCandless: 19 Foxtail": PM jobs and repeat customers told apart by street.
      const labels = jobLabels(named);
      // Who's on each job (names, emails, phones), so the page's search finds a job by its people.
      const people = (j?: Job) => (j ? [j.customer, j.adjuster, j.occupant].flatMap((p) => [p?.name, p?.attention, p?.company, p?.email, p?.phone]).filter((x): x is string => !!x) : []);
      return send(res, 200, named.map((j) => ({ ...j, label: labels.get(j.jobNumber) ?? j.name, flags: [...new Set(rem.filter((r) => r.jobNumber === j.jobNumber).map((r) => r.kind))], lastTouchAt: local.get(j.jobNumber)?.pulse.lastTouchAt || null, find: people(local.get(j.jobNumber)) })));
    }
    if (p === "/api/accounts") return send(res, 200, (await hub.homebase.searchAccounts?.(q("q"), q("kind") || undefined)) ?? []);

    const m = p.match(/^\/api\/jobs\/(\d+)(?:\/(.+))?$/);
    if (m) {
      const n = Number(m[1]);
      const action = m[2] ?? "";
      // "Handled" or "Not for me" on something that says it's waiting on Hunter (undo puts it back).
      if (action === "waiting" && req.method === "POST") {
        const b = await body(req);
        const j = hub.jobs.get(n);
        const prev = j.waitingCleared;
        if (b.undo) hub.jobs.upsert(n, { waitingCleared: { at: String(b.prevAt ?? ""), why: String(b.prevWhy ?? "") }, ...(b.prevDoneAt !== undefined ? { followups: { ...j.followups, doneAt: String(b.prevDoneAt) } } : {}) });
        else {
          const now = new Date().toISOString(), handled = b.why !== "notmine";
          // Handled counts as being in touch (so no follow-up nag right after); "not for me" doesn't.
          hub.jobs.upsert(n, { waitingCleared: { at: now, why: handled ? "handled" : "notmine" }, ...(handled ? { followups: { ...j.followups, doneAt: now } } : {}) });
          hub.jobs.log(n, handled ? "Marked handled: what was waiting on you" : "Marked not for you: what was waiting on you");
        }
        bus.emit({ type: "changed", what: "job" });
        return send(res, 200, { ok: true, prevAt: prev.at, prevWhy: prev.why, prevDoneAt: j.followups.doneAt });
      }
      if (req.method === "GET") {
        if (action === "") return send(res, 200, { ...(await jobView(n)), waitingWhy: hub.jobs.exists(n) ? { ...waitingOn(hub.jobs.get(n)), why: waitingWhy(hub.jobs.get(n)) } : null });
        if (action === "timeline") return send(res, 200, await timeline(hub, n));
        if (action === "templates" || action.startsWith("template/")) {
          if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false });
          const t = await import("../workflows/emailTemplates.js");
          if (action === "templates") return send(res, 200, t.templateMenu(hub.jobs.get(n)));
          return send(res, 200, t.templateDraft(hub, n, decodeURIComponent(action.slice("template/".length))));
        }
        if (action === "conversation") {
          if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false });
          const { jobConversation } = await import("../workflows/conversation.js");
          const j = hub.jobs.get(n);
          return send(res, 200, { ...(await jobConversation(hub, n)), job: { jobNumber: n, name: j.name, stage: j.stage, address: j.address, customer: j.customer, adjuster: j.adjuster, occupant: j.occupant, claimNumber: j.claimNumber, carrier: j.carrier, step: (await import("../workflows/reminders.js")).stepFor(j.stage), intake: `office+${n}@forefrontteam.com`, carrierRule: (await import("../workflows/carriers.js")).ruleForJob(hub, j) }, me: cfg.gmail.address });
        }
        if (action === "claude-prompt") {
          const { handoffPrompt, HANDOFF_ACTIONS } = await import("../workflows/claudeHandoff.js");
          const act = (q("action") in HANDOFF_ACTIONS ? q("action") : "estimate") as keyof typeof HANDOFF_ACTIONS;
          if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false }).catch(() => {});
          return send(res, 200, handoffPrompt(hub, n, act, q("note")));
        }
        if (action === "selections") {
          const sl = await import("../workflows/selections.js");
          const s = hub.jobs.exists(n) ? sl.loadSelections(hub, n) : { updatedAt: "", categories: [] };
          const hasEstimate = hub.jobs.exists(n) && (hub.jobs.files(n, "estimate", /\.(json|pdf)$/i).length > 0 || hub.jobs.files(n, "files", /\.pdf$/i).length > 0);
          return send(res, 200, { ...s, categories: s.categories.map((c) => ({ ...c, picks: c.picks.map((p) => ({ ...p, cmp: sl.compare(c, p) })) })), summary: sl.summary(s), hasEstimate, claude: aiProvider(hub) === "gemini" || claudeOnlyReady(hub) });
        }
        if (action === "notes") {
          let notes: HbNote[] = [], live = false;
          try {
            notes = (await hub.homebase.noteFeed?.(n)) ?? [];
            live = !!hub.homebase.noteFeed;
            if (live && hub.jobs.exists(n)) saveNotes(hub, n, notes);
          } catch {
            notes = hub.jobs.exists(n) ? savedNotes(hub, n) : [];
          }
          return send(res, 200, { notes, live, canReply: !!hub.homebase.replyNote, me: cfg.homebase.me, people: teamPeople() });
        }
        if (action === "photos") return send(res, 200, await photosView(n));
        if (action.startsWith("file/")) {
          const file = path.join(hub.jobs.folder(n), decodeURIComponent(action.slice(5)));
          if (!inside(file, hub.jobs.folder(n)) || !existsSync(file)) return send(res, 404, { error: "not found" });
          return await sendFile(res, file, path.basename(file));
        }
        const doc = action.match(/^hbdoc\/([\w-]+)$/);
        if (doc) {
          const docs = (await hub.homebase.documents?.(n)) ?? [];
          const d = docs.find((x) => x.id === doc[1]);
          if (!d || !hub.homebase.downloadDocument) return send(res, 404, { error: "not found" });
          const tmp = path.join(cfg.stateDir, "hbdocs", d.id);
          if (!existsSync(tmp)) await hub.homebase.downloadDocument(d, tmp);
          return await sendFile(res, tmp, d.fileName || d.title || "document", { mimeType: d.mimeType });
        }
        return send(res, 404, { error: "not found" });
      }
      if (req.method !== "POST") return send(res, 405, { error: "method" });
      if (action === "upload") {
        const name = decodeURIComponent(String(req.headers["x-filename"] ?? "file"));
        const saved = await saveUpload(req);
        return send(res, 202, task(`Add ${name} to #${n}`, n, () => addFile(hub, n, name, saved, { toHomebase: q("homebase") !== "0" }), "job"));
      }
      const b = await body(req);
      if (action === "open-folder") {
        // Opens the job's folder on this PC (to drag its files into Claude). Only runs on the PC Keystone runs on.
        if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false }).catch(() => {});
        // (sub: "for-claude" opens the folder Keystone filled for the Claude app.)
        const sub = b.sub === "for-claude" && existsSync(path.join(hub.jobs.folder(n), "for-claude")) ? "for-claude" : "";
        const dir = sub ? path.join(hub.jobs.folder(n), sub) : hub.jobs.folder(n);
        const { spawn } = await import("node:child_process");
        const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [dir]] : process.platform === "darwin" ? ["open", [dir]] : ["xdg-open", [dir]];
        try {
          spawn(cmd, args as string[], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
        } catch {
          // no file manager here
        }
        return send(res, 200, { folder: dir });
      }
      if (action === "stage") {
        // Move the job to another Homebase stage, after an OK. Homebase refuses it if the stage moved meanwhile.
        const stage = String(b.stage ?? "");
        if (!(STAGES as readonly string[]).includes(stage)) return send(res, 400, { error: `"${stage}" isn't a Homebase stage.` });
        if (stage === "Closed Lost" && !b.lossReason) return send(res, 400, { error: "Closed Lost needs a loss reason." });
        return send(res, 202, task(`Move #${n} to ${stage}`, n, async () => {
          const cur = (await hub.homebase.getJob(n)).stage;
          if (cur === stage) return hub.say(`#${n} is already in ${stage}.`);
          const details = [`From: ${cur || "?"}`, `To: ${stage}`];
          if (stage === "Closed Lost") details.push(`Loss reason: ${b.lossReason === "Other" ? b.lossReasonOther || "Other" : b.lossReason}`);
          if (stage === "Proposal Submitted") details.push("The proposal amount and date are set separately, from the send-off (Check sent & log).");
          if (!(await approver.confirm(`Change the stage of Homebase #${n}?`, details))) return hub.say("Stage not changed.");
          await hub.homebase.setStage(n, stage, cur, { lossReason: b.lossReason ? String(b.lossReason) : undefined, lossReasonOther: b.lossReasonOther ? String(b.lossReasonOther) : undefined });
          if (hub.jobs.exists(n)) {
            hub.jobs.log(n, `Homebase: stage ${cur} -> ${stage}`);
            await pullJob(hub, n, { quiet: true, lookups: false }).catch(() => {});
          }
          hub.say(`#${n} moved to ${stage} in Homebase.`);
        }, "job"));
      }
      if (action === "selections/build") {
        return send(res, 202, task(`Set up selections for #${n}`, n, async () => {
          const { buildSelections } = await import("../agent/selections.js");
          const k = await buildSelections(hub, n);
          hub.say(`#${n}: ${k} selection categories set up from the estimate.`);
        }, "job"));
      }
      if (action === "selections/pick") {
        // Added by hand: a link (its page gives the photo and price) and/or a product name and price.
        const sl = await import("../workflows/selections.js");
        const url = String(b.url ?? "").trim() || undefined;
        const page = url ? await sl.productFromUrl(url) : {};
        const per = b.pricePerUnit !== undefined && b.pricePerUnit !== "" ? Number(b.pricePerUnit) : undefined;
        const pick = sl.addPick(hub, n, String(b.categoryId), { product: String(b.product || page.title || url || "Product"), brand: page.brand, sku: page.sku, url, image: page.image, pricePerUnit: Number.isFinite(per) ? per : undefined, priceText: page.priceText, note: b.note ? String(b.note) : undefined, source: "manual" });
        hub.jobs.log(n, `Selection added: ${pick.product}`);
        bus.emit({ type: "changed", job: n, what: "job" });
        return send(res, 200, { pick, page });
      }
      if (action === "selections/update") {
        const sl = await import("../workflows/selections.js");
        sl.updateSelection(hub, n, b);
        return send(res, 200, { ok: true });
      }
      if (action === "selections/category") {
        const sl = await import("../workflows/selections.js");
        const c = sl.addCategory(hub, n, { name: String(b.name || "Selection"), room: b.room || undefined, quantity: Number(b.quantity) || 0, unit: String(b.unit || "EA"), budgetPerUnit: Number(b.budgetPerUnit) || 0, budgetTotal: 0, basis: "Added by hand" });
        return send(res, 200, c);
      }
      const rn = action.match(/^notes\/([\w-]+)\/reply$/);
      if (rn) {
        const text = String(b.body ?? "").trim();
        if (!text) return send(res, 400, { error: "Write the reply first." });
        if (!hub.homebase.replyNote) return send(res, 400, { error: "This Homebase connection can't reply to notes." });
        return send(res, 202, task(`Reply to a note on #${n}`, n, async () => {
          if (!(await approver.confirm(`Post this reply on the Notes tab of Homebase #${n}?`, [text]))) { hub.say("Not posted."); return false; }
          await hub.homebase.replyNote!(n, rn[1], text);
          hub.jobs.log(n, `Homebase note reply: ${text.slice(0, 80)}`);
          hub.say(`Replied on Homebase #${n}.`);
        }, "timeline"));
      }
      switch (action) {
        case "pull":
          return send(res, 202, task(`Refresh #${n} from Homebase`, n, () => pullJob(hub, n), "job"));
        case "fields":
          return send(res, 202, task(`Save fields on #${n}`, n, () => editFields(hub, n, b.changes ?? {}, b.labels ?? {}).then(allSaved), "job"));
        case "adjuster":
          return send(res, 202, task(`Set adjuster on #${n}`, n, () => setAdjuster(hub, n, b.slot === 2 ? 2 : 1, { first: b.first ?? "", last: b.last ?? "", email: b.email || undefined, phone: b.phone || undefined }), "job"));
        case "companycam": {
          // Set the job's CompanyCam project by hand (a link or the number from it): pinned, never changed by Keystone.
          const id = String(b.project ?? "").match(/(\d{5,})/)?.[1];
          if (!id) return send(res, 400, { error: "Paste the CompanyCam project's link or its number." });
          const proj = hub.photos.project ? await hub.photos.project(id).catch(() => null) : null;
          if (hub.photos.project && !proj) return send(res, 400, { error: `CompanyCam has no project ${id} (or it can't be read).` });
          hub.jobs.upsert(n, { companycamProjectId: id, companycamPinned: true });
          hub.jobs.log(n, `CompanyCam set by hand: ${proj?.name ?? id}`);
          bus.emit({ type: "changed", what: "job", job: n });
          return send(res, 200, { ok: true, name: proj?.name ?? id });
        }
        case "fix-adjuster":
          return send(res, 202, task(`Find the adjuster for #${n}`, n, async () => {
            const r = await (await import("../workflows/adjusterFix.js")).fixAdjuster(hub, n);
            bus.emit({ type: "changed", what: "job" }); // the dashboard redraws without the fixed item
            return r;
          }, "job"));
        case "contact":
          return send(res, 202, task(`Update ${b.name ?? "contact"}`, n, () => editContact(hub, n, b.contactId, b.name ?? "contact", { first: b.first || undefined, last: b.last || undefined, email: b.email || undefined, phone: b.phone || undefined }).then(allSaved), "job"));
        case "note":
          return send(res, 202, task(`Add a note to #${n}`, n, async () => {
            const text = await approver.confirmText(`Add this note to Homebase #${n}?`, [], String(b.body ?? "")); // he can fix a typo on the card
            if (!text) { hub.say("Not added."); return false; }
            await hub.homebase.addNote(n, { kind: "note", body: text });
            hub.jobs.log(n, `Homebase note: ${text.slice(0, 80)}`);
            hub.say(`Added the note to Homebase #${n}.`);
          }, "timeline"));
        case "log":
          return send(res, 202, task(`Log a ${b.kind} on #${n}`, n, async () => {
            if (!(await approver.confirm(`Add this ${b.kind} to Homebase #${n}?`, [b.body, b.who ? `with ${b.who}` : ""].filter(Boolean)))) { hub.say("Not logged."); return false; }
            await hub.homebase.addNote(n, { kind: b.kind, body: b.body, who: b.who || undefined, direction: b.direction });
            hub.jobs.log(n, `Homebase ${b.kind}: ${String(b.body).slice(0, 80)}`);
            hub.say(`Logged the ${b.kind} on Homebase #${n}.`);
            bus.emit({ type: "changed", job: n, what: "timeline" });
            if (b.kind === "call") await noteAfter(n, "call", `${b.direction ?? "Outbound"} call${b.who ? ` with ${b.who}` : ""}: ${b.body}`);
          }, "timeline"));
        case "sendoff": {
          const to: Recipient[] = b.to?.length ? b.to : ["homeowner"];
          return send(res, 202, task(`Draft send-off for #${n} (${to.join(" + ")})`, n, async () => {
            // Email wording on Gemini (free); only the report photo picks use Claude and the estimating skill.
            const useTemplate = b.template || cfg.mode === "mock";
            const writer = useTemplate ? new TemplateWriter() : new (await import("../agent/emailWriter.js")).SendoffWriter(hub);
            await sendoff(hub, n, { to, writer, cc: b.cc ? String(b.cc).split(",").map((s: string) => s.trim()) : undefined });
          }, "timeline"));
        }
        case "sync":
          return send(res, 202, task(`Check sent emails for #${n}`, n, async () => {
            const before = hub.jobs.get(n).sendoff.homebaseLoggedAt;
            const r = await sync(hub, n);
            await runProposalCheck(n); // and any estimate sent another way (Gmail, the compose box, an AI draft)
            hub.say(r.length ? r.map((x) => `#${x.jobNumber}: ${x.sent.length ? `sent ${x.sent.join(", ")}; ` : ""}${x.logged ? "logged in Homebase" : "not logged yet"}${x.note ? ` (${x.note})` : ""}`).join("\n") : "No send-off drafts on this job yet.");
            const after = hub.jobs.get(n);
            if (!before && after.sendoff.homebaseLoggedAt) {
              await noteAfter(n, "send-off", after.sendoff.drafts.filter((d) => d.sentAt).map((d) => `Sent the ${d.kind} "${d.subject}" to ${d.to.join(", ")} with ${d.attachments.join(", ")}`).join("\n") + (after.sendoff.proposalAmount ? `\nProposal amount $${after.sendoff.proposalAmount}` : ""));
            }
          }, "timeline"));
        case "files-sync":
          return send(res, 202, task(`Sync files with Homebase #${n}`, n, async () => {
            const r = await syncFiles(hub, n);
            hub.say(`#${n}: ${r.docs.length} file${r.docs.length === 1 ? "" : "s"} in Homebase${r.downloaded.length ? `, downloaded ${r.downloaded.join(", ")}` : ", all already in the folder"}${r.toUpload.length ? `; not in Homebase yet: ${r.toUpload.map((f) => f.name).join(", ")}` : ""}.`);
          }, "job"));
        case "sub-report": {
          // The work order for subs: written by the everyday AI (Gemini), never the paid estimator.
          if (!aiReady(hub)) return send(res, 400, { error: aiOffReason(hub) });
          const trade = String(b.trade ?? "").trim().slice(0, 40);
          return send(res, 202, task(`Sub work order for #${n}${trade ? ` (${trade})` : ""}`, n, async () => {
            const { makeSubReport } = await import("../workflows/subReport.js");
            const r = await makeSubReport(hub, n, { trade });
            if (r.questions.length) hub.say(`Before you hand it out, settle these (they're printed on the sheet as not settled):\n${r.questions.map((q) => `  - ${q}`).join("\n")}`);
            bus.emit({ type: "subreport", job: n, file: path.relative(hub.jobs.folder(n), r.file).split(path.sep).join("/"), questions: r.questions, rooms: r.rooms, photos: r.photos, ai: r.model ?? "" } as never);
          }, "job"));
        }
        case "drive-send": {
          // The job's package to Google Drive, for a Claude chat that can't see this PC (workflows/driveHandoff.ts).
          if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false }).catch(() => {});
          return send(res, 202, task(`Send #${n} to the AI (Google Drive)`, n, async () => {
            try { const r = await (await import("../workflows/driveHandoff.js")).sendToDrive(hub, n, b.action, b.note ?? ""); bus.emit({ type: "notice", text: `#${n} is in Google Drive for the AI. In your AI chat (Claude, ChatGPT or Antigravity), say what you want done on job ${n}.${r.warning ? ` ${r.warning}` : ""}` }); }
            catch (e) { bus.emit({ type: "notice", text: `Couldn't send #${n} to Drive: ${(e as Error).message}` }); throw e; }
          }, "job"));
        }
        case "drive-pull":
          return send(res, 202, task(`Get what the AI made for #${n}`, n, async () => {
            try {
              const got = await checkDriveResults(n);
              if (!got) bus.emit({ type: "notice", text: (await import("../workflows/driveHandoff.js")).driveCardOpen(hub, n) ? `The AI's files for #${n} are waiting for your answer: press "To review".` : `Nothing new from the AI for #${n} in Google Drive yet.` });
            } catch (e) { bus.emit({ type: "notice", text: `Couldn't check Drive for #${n}: ${(e as Error).message}` }); throw e; }
          }, "job"));
        case "claude-package": {
          // Everything for the Claude app (your subscription) in one folder. Free: Gemini does the reading.
          if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true, lookups: false }).catch(() => {});
          const { handoffPackage } = await import("../workflows/claudeHandoff.js");
          const r = await handoffPackage(hub, n);
          return send(res, 200, { folder: r.folder, files: r.files, skipped: r.skipped });
        }
        case "files-upload":
          return send(res, 202, task(`Upload files to Homebase #${n}`, n, () => uploadToHomebase(hub, n, b.names), "job"));
        case "mock-send": {
          if (!(hub.gmail instanceof MockGmail)) return send(res, 400, { error: "Only with the mock Gmail" });
          for (const d of hub.jobs.get(n).sendoff.drafts) if (!d.sentAt) hub.gmail.markSent(d.id);
          return send(res, 200, { ok: true });
        }
        default:
          return send(res, 404, { error: `unknown action ${action}` });
      }
    }

    // ---- mail
    if (p === "/api/mail/jobs") return send(res, 200, (await import("../workflows/conversation.js")).mailJobs(hub));
    if (p === "/api/mail/labels") return send(res, 200, (await hub.gmail.labels?.()) ?? []);
    // ---- contacts: everyone from email and Homebase, filled out as more turns up
    // ---- unknown numbers: people texting about work who aren't named anywhere yet
    if (p === "/api/contacts/unknown" && req.method === "GET") return send(res, 200, await (await import("../workflows/unknownNumbers.js")).unknownNumbers(hub));
    if (p === "/api/contacts/unknown/skip" && req.method === "POST") {
      const b = await body(req);
      (await import("../workflows/unknownNumbers.js")).skipNumber(hub, String(b.key), !!b.undo);
      return send(res, 200, { ok: true });
    }
    if (p === "/api/contacts/unknown/name" && req.method === "POST") {
      const b = await body(req);
      const jobNumber = b.job ? Number(String(b.job).match(/\d{4}/)?.[0]) || undefined : undefined;
      const r = await (await import("../workflows/unknownNumbers.js")).nameNumber(hub, { key: String(b.key), name: String(b.name ?? ""), jobNumber, role: b.role ? String(b.role) : undefined });
      bus.emit({ type: "changed", what: "job" });
      // Homebase too, if asked: it asks first, like every Homebase change.
      if (b.homebase && jobNumber && hub.homebase.createContact) {
        const { fmtPhone } = await import("../workflows/contacts.js");
        task(`Add ${r.name} to Homebase #${jobNumber}`, jobNumber, async () => {
          if (!(await approver.confirm(`Add ${r.name} to Homebase job #${jobNumber} as a contact?`, [`${r.name} · ${fmtPhone(String(b.key))}`, b.role ? `Role: ${b.role}` : ""].filter(Boolean)))) return hub.say("Not added to Homebase. They're still in Keystone's contacts.");
          const [first, ...rest] = r.name.split(/\s+/);
          await hub.homebase.createContact!(jobNumber, { first, last: rest.join(" ") || "(unknown)", phone: fmtPhone(String(b.key)), title: b.role ? String(b.role) : undefined });
          hub.say(`Added ${r.name} to Homebase #${jobNumber}.`);
        }, "job");
      }
      return send(res, 200, r);
    }
    if (p === "/api/contacts") {
      const query = q("q").trim();
      const list = query ? await findContacts(hub, query, { homebase: q("homebase") !== "0" }) : allContacts(hub).slice(0, 500);
      return send(res, 200, { total: allContacts(hub).length, contacts: list });
    }
    const ct = p.match(/^\/api\/contacts\/(.+)$/);
    if (ct && req.method === "GET") {
      const id = decodeURIComponent(ct[1]);
      let person = allContacts(hub).find((x) => x.id === id);
      if (person && q("refresh") === "1") {
        // Look the person up in Homebase by email, then by name, and fold in what it has.
        for (const term of [person.emails[0], person.name].filter((x): x is string => !!x && x.length >= 3)) {
          await findContacts(hub, term, { homebase: true, limit: 1 });
          person = allContacts(hub).find((x) => x.id === id) ?? person;
          if (person.homebaseId) break;
        }
      }
      return person ? send(res, 200, person) : send(res, 404, { error: "No such contact." });
    }
    if (p === "/api/mail/summaries" && req.method === "POST") {
      // One-line summaries for the rows on screen: the ones already written now, the rest as they're ready.
      const b = await body(req);
      const ms = await import("../agent/mailSummary.js");
      const threads = (Array.isArray(b.threads) ? b.threads : []).slice(0, 60).map((t: any) => ({ id: String(t.id), historyId: t.historyId ? String(t.historyId) : undefined }));
      ms.requestSummaries(hub, threads, () => bus.emit({ type: "changed", what: "summaries" }));
      return send(res, 200, { on: ms.enabled(hub), summaries: ms.summariesFor(hub, threads) });
    }
    if (p === "/api/mail/threads" && req.method === "GET") {
      if (!hub.gmail.listThreads) return send(res, 400, { error: "This Gmail connection can't list mail." });
      const { isHomebaseLog } = await import("../workflows/inbox.js");
      // Copies forwarded to office+<job#> just so Homebase logs them are left out of every list (Sent, All mail,
      // labels, searches). A search that names the office address still finds them. A page that lost most of its
      // threads to them is topped up from the next one, so the list doesn't come back nearly empty.
      const wantLogs = /office/i.test(q("q"));
      const list = await hub.gmail.listThreads({ label: q("label") || undefined, q: q("q") || undefined, pageToken: q("page") || undefined });
      if (!wantLogs) {
        // In Sent, a conversation that's only there because of the copy (nothing else in it was sent by Hunter) goes too.
        // An unsent draft to the office address isn't a copy of anything yet: Drafts shows them all.
        const keep = (x: (typeof list.threads)[number]) => (q("label") === "DRAFT" || !isHomebaseLog(x)) && !(q("label") === "SENT" && x.labelIds && !x.labelIds.includes("SENT"));
        list.threads = list.threads.filter(keep);
        for (let more = 0; more < 3 && list.nextPageToken && list.threads.length < 20; more++) {
          const next = await hub.gmail.listThreads({ label: q("label") || undefined, q: q("q") || undefined, pageToken: list.nextPageToken });
          list.threads.push(...next.threads.filter(keep));
          list.nextPageToken = next.nextPageToken;
        }
      }
      const { generatedDrafts } = await import("../workflows/generated.js");
      noteAddresses(hub, list.threads.map((x) => ({ from: x.from, at: x.date })));
      const claude = new Set(generatedDrafts(hub).filter((g) => g.state === "draft" && g.threadId).map((g) => g.threadId!));
      return send(res, 200, { ...list, threads: list.threads.map((t) => ({ ...t, hasDraft: !!t.labelIds?.includes("DRAFT"), claudeDraft: claude.has(t.id) })) });
    }
    const t = p.match(/^\/api\/mail\/threads\/([\w-]+)(?:\/(modify))?$/);
    if (t && req.method === "GET") return send(res, 200, await mailThread(t[1]));
    if (t && t[2] === "modify" && req.method === "POST") {
      const b = await body(req);
      if (b.trash) {
        const { deleteThread } = await import("../workflows/generated.js");
        return send(res, 200, { ok: true, ...(await deleteThread(hub, t[1])) });
      }
      await hub.gmail.modifyThread?.(t[1], b);
      return send(res, 200, { ok: true });
    }
    // A draft in a thread: Send (only after Hunter confirms, with the recipients in front of him) or Delete.
    const dr = p.match(/^\/api\/mail\/drafts\/([\w-]+)\/(send|delete|save)$/);
    if (dr && req.method === "POST") {
      const msgId = dr[1];
      if (!hub.gmail.draftIdFor || !hub.gmail.sendDraft || !hub.gmail.deleteDraft) return send(res, 400, { error: "This Gmail connection can't do that." });
      const draftId = await hub.gmail.draftIdFor(msgId);
      if (!draftId) return send(res, 404, { error: "That draft isn't in Gmail any more (sent or deleted?)." });
      const th = q("thread") ? await hub.gmail.getThread(q("thread")).catch(() => null) : null;
      const m = th?.messages.find((x) => x.id === msgId);
      if (dr[2] === "save") {
        // Edited right in the conversation: same draft, same thread, attachments and Bcc kept.
        if (!hub.gmail.updateDraft) return send(res, 400, { error: "This Gmail connection can't edit drafts." });
        const b = await body(req);
        const split = (v: unknown) => String(v ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
        const files: string[] = [];
        for (const a of m?.attachments ?? []) {
          const f = path.join(cfg.stateDir, "draft-attachments", draftId, safeFileName(a.filename));
          if (hub.gmail.attachment) { // fetched fresh: a copy from an earlier save could be a replaced file
            mkdirSync(path.dirname(f), { recursive: true });
            writeFileSync(f, await hub.gmail.attachment(m!.id, a.id));
          }
          if (existsSync(f)) files.push(f);
        }
        const prev = th?.messages.filter((x) => !x.labelIds?.includes("DRAFT")).at(-1);
        const { generatedDrafts, GENERATED_LABEL } = await import("../workflows/generated.js");
        const gen = generatedDrafts(hub).some((g) => g.draftId === draftId || (m?.messageIdHeader && g.messageId === m.messageIdHeader));
        const to = split(b.to);
        if (!to.length) return send(res, 400, { error: "Add at least one recipient." });
        const r = await hub.gmail.updateDraft(draftId, { to, cc: split(b.cc), bcc: b.bcc !== undefined ? split(b.bcc) : m?.bcc ?? [], subject: String(b.subject ?? m?.subject ?? ""), body: String(b.body ?? ""), attachments: files, threadId: prev ? q("thread") || undefined : undefined, inReplyTo: prev?.messageIdHeader, references: prev ? replyReferences(prev) : undefined, labels: gen ? [GENERATED_LABEL] : undefined }, m?.messageIdHeader);
        bus.emit({ type: "changed", what: "mail" });
        return send(res, 200, { ok: true, messageId: r.messageId });
      }
      if (dr[2] === "delete") {
        await hub.gmail.deleteDraft(draftId);
        (await import("../workflows/compose.js")).forgetDraftFiles(hub, draftId);
        bus.emit({ type: "changed", what: "mail" });
        return send(res, 200, { ok: true });
      }
      if (hub.gmail.fullAccess && !hub.gmail.fullAccess()) return send(res, 400, { error: "Gmail needs to be reconnected once to send from Keystone: double-click Connect Gmail." });
      return send(res, 202, task(`Send draft "${m?.subject ?? ""}"`, undefined, async () => {
        const lines = m ? [`To: ${m.to.join(", ")}`, m.cc.length ? `Cc: ${m.cc.join(", ")}` : "", `Subject: ${m.subject}`, m.attachments.length ? `Attached: ${m.attachments.map((a) => a.filename).join(", ")}` : ""].filter(Boolean) : [];
        if (!(await approver.confirm("Send this draft now?", lines))) return hub.say("Not sent. It's still a draft.");
        await hub.gmail.sendDraft!(draftId);
        (await import("../workflows/compose.js")).forgetDraftFiles(hub, draftId);
        proposalCheckSoon();
        hub.say(`Sent "${m?.subject ?? "the draft"}"${m ? ` to ${m.to.join(", ")}` : ""}.`);
        bus.emit({ type: "changed", what: "mail" });
      }, "mail"));
    }
    const att = p.match(/^\/api\/mail\/attachment\/([\w-]+)\/([\w-]+)$/);
    if (att) {
      if (!hub.gmail.attachment) return send(res, 404, { error: "not found" });
      const buf = (await import("../workflows/compose.js")).fetchedAttachment(hub, att[1], att[2]) ?? (await hub.gmail.attachment(att[1], att[2]));
      const name = q("name") || "attachment";
      return await sendFile(res, buf, name);
    }
    // ---- the compose box: its draft lives in Gmail (saved as you type), files from the PC, the signature it shows
    if (p === "/api/mail/signature") return send(res, 200, { html: (await hub.gmail.signatureHtml?.().catch(() => "")) ?? "" });
    if (p === "/api/mail/upload" && req.method === "POST") {
      const { keepUpload } = await import("../workflows/compose.js");
      const { tmp } = await saveUpload(req, 25 * 1024 ** 2).catch(() => { throw new Error("That file is over 25 MB, which is more than Gmail takes as an attachment."); });
      return send(res, 200, keepUpload(hub, tmp, q("name") || "file"));
    }
    if (p === "/api/mail/compose/save" && req.method === "POST") {
      const { saveCompose } = await import("../workflows/compose.js");
      const b = await body(req);
      // No "mail changed" signal here: the page saves as you type, and a redraw would pull the box out from under you.
      return send(res, 200, { ok: true, ...(await saveCompose(hub, b)) });
    }
    if (p === "/api/mail/compose/discard" && req.method === "POST") {
      const { discardCompose } = await import("../workflows/compose.js");
      await discardCompose(hub, await body(req));
      bus.emit({ type: "changed", what: "mail" });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/mail/compose/send" && req.method === "POST") {
      const { forgetDraftFiles, saveCompose } = await import("../workflows/compose.js");
      const b = await body(req);
      if (!hub.gmail.sendDraft) return send(res, 400, { error: "This Gmail connection can't send." });
      if (hub.gmail.fullAccess && !hub.gmail.fullAccess()) return send(res, 400, { error: "Gmail needs to be reconnected once to send from Keystone: double-click Connect Gmail." });
      const list = (v: unknown) => String(v ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      const to = list(b.to), cc = list(b.cc), bcc = list(b.bcc);
      if (!to.length && !cc.length && !bcc.length) return send(res, 400, { error: "Please specify at least one recipient." });
      // What goes out is exactly what's in the box, saved as the Gmail draft (if you say no it's still there as a draft).
      // An email already saved and unchanged since isn't uploaded again; otherwise the save runs WHILE the card is up,
      // so the card shows at once and sending doesn't wait for attachments to upload twice.
      const job = b.jobNumber ? Number(b.jobNumber) : undefined;
      const saving = b.unchanged && b.draftId ? Promise.resolve({ draftId: String(b.draftId) }) : saveCompose(hub, b);
      saving.catch(() => {}); // a failed save is reported below, after the card
      const names = [...(b.keep ?? []), ...(b.attachments ?? []).map((a: { path?: string; upload?: string; name?: string }) => path.basename(String(a.name ?? a.path ?? a.upload ?? "")))];
      const sending = task(`Send "${b.subject ?? ""}"`, job, async () => {
        const lines = [to.length ? `To: ${to.join(", ")}` : "", cc.length ? `Cc: ${cc.join(", ")}` : "", bcc.length ? `Bcc: ${bcc.join(", ")}` : "", `Subject: ${b.subject ?? ""}`, names.length ? `Attached: ${names.join(", ")}` : ""].filter(Boolean);
        const yes = await approver.confirm("Send this email now?", lines);
        const saved = await saving.catch((e: Error) => { throw new Error(`The email couldn't be saved to Gmail, so it wasn't sent: ${e.message}`); });
        if (!yes) { bus.emit({ type: "changed", what: "mail" }); return hub.say("Not sent. It's saved in Drafts."); }
        bus.emit({ type: "notice", text: "Sending…" });
        await hub.gmail.sendDraft!(saved.draftId);
        forgetDraftFiles(hub, saved.draftId);
        proposalCheckSoon();
        bus.emit({ type: "notice", text: "Message sent." });
        hub.say(`Sent "${b.subject ?? ""}" to ${[...to, ...cc].join(", ")}.`);
        bus.emit({ type: "changed", what: "mail" });
        if (job) {
          hub.jobs.log(job, `Emailed ${to.join(", ")}: ${b.subject ?? ""}`);
          await noteAfter(job, "email", `To ${to.join(", ")}${cc.length ? `, cc ${cc.join(", ")}` : ""}\nSubject: ${b.subject ?? ""}\n\n${b.body ?? ""}`);
        }
      }, "mail");
      return send(res, 202, { ok: true, ...sending }); // the page keeps the text until this task is over
    }
    if (p === "/api/mail/send" && req.method === "POST") {
      const b = await body(req);
      if (!hub.gmail.send) return send(res, 400, { error: "This Gmail connection can't send." });
      if (hub.gmail.fullAccess && !hub.gmail.fullAccess()) return send(res, 400, { error: "Gmail needs to be reconnected once to send from Keystone: double-click Connect Gmail." });
      const split = (s: unknown) => String(s ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      const d = { to: split(b.to), cc: split(b.cc), bcc: split(b.bcc), subject: String(b.subject ?? ""), body: String(b.body ?? ""), attachments: resolveAttachments(b.attachments), threadId: b.threadId || undefined, inReplyTo: b.inReplyTo || undefined, references: b.references || undefined };
      if (!d.to.length) return send(res, 400, { error: "Add at least one recipient." });
      const job = b.jobNumber ? Number(b.jobNumber) : undefined;
      return send(res, 202, task(`Send "${d.subject}"`, job, async () => {
        const lines = [`To: ${d.to.join(", ")}`, d.cc.length ? `Cc: ${d.cc.join(", ")}` : "", d.bcc.length ? `Bcc: ${d.bcc.join(", ")}` : "", `Subject: ${d.subject}`, d.attachments.length ? `Attached: ${d.attachments.map((f) => path.basename(f)).join(", ")}` : ""].filter(Boolean);
        if (!(await approver.confirm("Send this email now?", lines))) return hub.say("Not sent. It's still in the compose box.");
        await hub.gmail.send!(d);
        proposalCheckSoon();
        if (b.replaceDraft) await replaceDraft(String(b.replaceDraft));
        hub.say(`Sent "${d.subject}" to ${d.to.join(", ")}.`);
        bus.emit({ type: "changed", what: "mail" });
        if (job) {
          hub.jobs.log(job, `Emailed ${d.to.join(", ")}: ${d.subject}`);
          await noteAfter(job, "email", `To ${d.to.join(", ")}${d.cc.length ? `, cc ${d.cc.join(", ")}` : ""}\nSubject: ${d.subject}\n\n${d.body}`);
        }
      }, "mail"));
    }
    // ---- calendar
    if (p === "/api/cal/calendars") return send(res, 200, await hub.calendar.calendars());
    if (p === "/api/mail/generated") {
      // The Gmail tab's "Claude drafts" folder: drafts Keystone made, shaped like the thread list.
      const { openGeneratedDrafts } = await import("../workflows/generated.js");
      const list = await openGeneratedDrafts(hub);
      const qq = q("q").toLowerCase();
      const rows = list.filter((g) => !qq || `${g.subject} ${g.to.join(" ")} ${g.snippet} ${g.jobNumber ?? ""}`.toLowerCase().includes(qq));
      return send(res, 200, { threads: rows.map((g) => ({ id: g.threadId ?? g.draftId, draftId: g.draftId, from: `To: ${g.to.join(", ")}`, to: g.to, subject: g.subject, snippet: g.snippet, date: g.createdAt, unread: false, starred: false, messageCount: 1, labelIds: ["DRAFT"], hasAttachments: g.attachments > 0, generated: { source: g.source, jobNumber: g.jobNumber } })), count: list.length });
    }
    if (p === "/api/places") return send(res, 200, { places: await (await import("../workflows/places.js")).suggestPlaces(hub, q("q")) });
    if (p === "/api/travel/drive") {
      // A drive time on request, for any address: from the office unless another start is given.
      const to = q("to"), from = q("from") || cfg.travel.start;
      if (!to) return send(res, 400, { error: "No address to drive to." });
      const d = await hub.travel.drive(from, to, q("at") ? new Date(q("at")) : undefined).catch((e: Error) => ({ error: /fetch failed|ENOTFOUND|ECONN/i.test(e.message) ? "The map service didn't answer (no internet?)." : e.message }));
      if (!d) return send(res, 404, { error: `The map couldn't find "${to}". Check the address.` });
      if ("error" in d) return send(res, 502, d);
      return send(res, 200, { ...d, from, to, mapsUrl: `https://www.google.com/maps/dir/?${new URLSearchParams({ api: "1", origin: from, destination: to, travelmode: "driving" })}` });
    }
    if (p === "/api/cal/travel") {
      const { travelFor } = await import("../workflows/travel.js");
      const ev = await hub.calendar.events({ start: q("start"), end: q("end") });
      const why: Record<string, string> = {};
      const legs = await travelFor(hub, ev, { calendars: await myCalendars(), why });
      return send(res, 200, { kind: hub.travel.kind, start: cfg.travel.start, legs, why });
    }
    if (p === "/api/cal/events" && req.method === "GET") {
      const ids = q("cals") ? q("cals").split(",") : undefined;
      return send(res, 200, await hub.calendar.events({ start: q("start"), end: q("end"), calendarIds: ids, q: q("q") || undefined }));
    }
    if (p === "/api/cal/free") {
      const days = Number(q("days") || 5), minutes = Number(q("minutes") || 60);
      const from = new Date();
      const to = new Date(from.getTime() + (days + 2) * 864e5);
      const busy = await hub.calendar.busy({ start: from.toISOString(), end: to.toISOString() });
      return send(res, 200, freeSlots(busy, { from, days, minutes }));
    }
    if (p === "/api/cal/events" && req.method === "POST") {
      const b = await body(req);
      const ev = await hub.calendar.create(b);
      if (b.jobNumber && hub.jobs.exists(Number(b.jobNumber))) hub.jobs.log(Number(b.jobNumber), `Calendar: ${b.title} on ${new Date(b.start).toLocaleString("en-US", { timeZone: "America/Denver" })}`);
      bus.emit({ type: "changed", what: "calendar" });
      return send(res, 200, ev);
    }
    const ce = p.match(/^\/api\/cal\/events\/([^/]+)\/([^/]+)$/);
    if (ce && req.method === "PATCH") {
      const b = await body(req);
      return send(res, 200, await hub.calendar.update(decodeURIComponent(ce[1]), decodeURIComponent(ce[2]), b));
    }
    if (ce && req.method === "DELETE") {
      await hub.calendar.remove(decodeURIComponent(ce[1]), decodeURIComponent(ce[2]));
      return send(res, 200, { ok: true });
    }

    // ---- Google Tasks (the real lists: what's made here shows on the phone, and the other way round)
    // ---- walk recordings
    if (p === "/api/tasks/check" && req.method === "POST") {
      // "Check my tasks": the card pops up (Hunter pressed it).
      return send(res, 202, task("Checking your tasks", undefined, async () => {
        const r = await (await import("../workflows/taskCheck.js")).reviewTasks(hub, { asked: true });
        bus.emit({ type: "notice", text: !r.checked ? "No open tasks to check." : r.changes.length ? (r.changed ? `Cleaned up ${r.changed} of ${r.checked} tasks.` : "No tasks changed.") : `All ${r.checked} open tasks look right and yours.` });
        bus.emit({ type: "changed", what: "tasks" });
      }));
    }
    if (p === "/api/walks" && req.method === "GET") {
      const w = await import("../workflows/walks.js");
      return send(res, 200, { status: w.walksStatus(hub), running: walksRunning, items: w.walkFolder(hub) });
    }
    if (p === "/api/walks/notes" && req.method === "GET") return send(res, 200, { text: (await import("../workflows/walks.js")).walkNotesText(hub, q("id")) });
    if (p === "/api/walks/scan" && req.method === "POST") { scanAndOfferWalks(); return send(res, 202, { ok: true }); }
    if (p === "/api/walks/transcribe" && req.method === "POST") {
      if (walksRunning) return send(res, 409, { error: "Keystone is already working on a recording. Try again in a minute." });
      const wb = await body(req);
      scanAndOfferWalks(String(wb.name ?? ""), !!wb.redo);
      return send(res, 202, { ok: true });
    }
    if (p === "/api/walks/file" && req.method === "POST") {
      const b = await body(req);
      const w = await import("../workflows/walks.js");
      const filed = w.refileWalk(hub, String(b.id), Number(b.job));
      // (Trimming an hour of audio takes a minute: it goes on behind the page.)
      w.trimWalkAudio(hub, filed.id).then((trimmed) => { if (trimmed) { hub.say(`${filed.name}: ${trimmed}`); bus.emit({ type: "changed", what: "job" }); } }).catch((e) => hub.say(`${filed.name}: the audio copy couldn't be trimmed (${(e as Error).message})`));
      bus.emit({ type: "changed", what: "job" });
      w.offerWalkFollowups(hub, filed).catch((e) => hub.say(`Walk follow-ups: ${(e as Error).message}`));
      return send(res, 200, filed);
    }
    if (p === "/api/walks/remove" && req.method === "POST") {
      // A recording that came through but isn't a walk (or shouldn't be on the job): out of the job and off the list.
      const b = await body(req);
      (await import("../workflows/walks.js")).removeWalk(hub, String(b.id ?? b.name ?? ""));
      bus.emit({ type: "changed", what: "job" });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/walks/trim" && req.method === "POST") {
      const b = await body(req);
      const said = await (await import("../workflows/walks.js")).trimWalkAudio(hub, String(b.id ?? ""));
      return send(res, 200, { said: said || "Nothing to trim." });
    }
    if (p === "/api/walks/dismiss" && req.method === "POST") {
      const b = await body(req);
      (await import("../workflows/walks.js")).retryWalk(hub, String(b.id), !b.retry);
      if (b.retry) scanAndOfferWalks();
      return send(res, 200, { ok: true });
    }
    // ---- huddle list: things to bring up at the team huddle
    if (p === "/api/huddle" && req.method === "GET") return send(res, 200, huddleList(hub));
    if (p === "/api/huddle" && req.method === "POST") return send(res, 200, huddleAdd(hub, String((await body(req)).text ?? "")));
    if (p === "/api/huddle/clear-done" && req.method === "POST") return send(res, 200, { removed: huddleClearDone(hub) });
    const hm = p.match(/^\/api\/huddle\/([\w-]+)$/);
    if (hm && req.method === "PATCH") return send(res, 200, huddleUpdate(hub, hm[1], await body(req)));
    if (hm && req.method === "DELETE") { huddleRemove(hub, hm[1]); return send(res, 200, { ok: true }); }
    if (p === "/api/tasks/lists") return send(res, 200, await hub.tasks.lists());
    if (p === "/api/tasks" && req.method === "GET") {
      return send(res, 200, await hub.tasks.tasks({ showCompleted: q("completed") === "1", dueMin: q("start") || undefined, dueMax: q("end") || undefined }));
    }
    if (p === "/api/tasks" && req.method === "POST") {
      const b = await body(req);
      const t = await hub.tasks.create({ listId: b.listId || undefined, title: String(b.title ?? "").trim() || "(no title)", notes: b.notes || undefined, due: b.due || undefined });
      if (b.jobNumber && hub.jobs.exists(Number(b.jobNumber))) hub.jobs.log(Number(b.jobNumber), `Task: ${t.title}${t.due ? ` (due ${t.due})` : ""}`);
      return send(res, 200, t);
    }
    const tk = p.match(/^\/api\/tasks\/([^/]+)\/([^/]+)$/);
    if (tk && req.method === "PATCH") {
      const out = await hub.tasks.update(decodeURIComponent(tk[1]), decodeURIComponent(tk[2]), await body(req));
      // Ticked on the dashboard (or anywhere else): the brief shows it too.
      bus.emit({ type: "changed", what: "plan" });
      bus.emit({ type: "changed", what: "tasks" });
      return send(res, 200, out);
    }
    if (tk && req.method === "DELETE") {
      await hub.tasks.remove(decodeURIComponent(tk[1]), decodeURIComponent(tk[2]));
      return send(res, 200, { ok: true });
    }

    // ---- filing emails to jobs (automatic in the background; these are the by-hand doors)
    if (p === "/api/inbox/file" && req.method === "POST") {
      const b = await body(req);
      const n = Number(b.jobNumber);
      return send(res, 202, task(`File email to #${n}`, n, async () => {
        const t = await hub.gmail.getThread(b.threadId);
        const me = cfg.gmail.address.toLowerCase();
        const ids: string[] = b.messageId ? [b.messageId] : t.messages.filter((m) => !m.from.toLowerCase().includes(me)).map((m) => m.id);
        const done = inboxState(hub).filed;
        let k = 0;
        for (const id of ids) if (!done[id] || done[id].jobNumber === 0) { await fileMessage(hub, b.threadId, id, n); k++; }
        hub.say(k ? `Filed ${k} email${k === 1 ? "" : "s"} to Homebase #${n}. Homebase picks it up in about 5 minutes.` : `Already filed to Homebase.`);
      }, "timeline"));
    }
    if (p === "/api/inbox/dismiss" && req.method === "POST") {
      const b = await body(req);
      dismissUnfiled(hub, b.messageId);
      return send(res, 200, { ok: true });
    }
    if (p === "/api/mail/draft" && req.method === "POST") {
      const b = await body(req);
      const split = (s: unknown) => String(s ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      const ref = await hub.gmail.createDraft({ to: split(b.to), cc: split(b.cc), bcc: split(b.bcc), subject: String(b.subject ?? ""), body: String(b.body ?? ""), attachments: resolveAttachments(b.attachments), threadId: b.threadId || undefined, inReplyTo: b.inReplyTo || undefined, references: b.references || undefined });
      if (b.replaceDraft) await replaceDraft(String(b.replaceDraft));
      bus.emit({ type: "changed", what: "mail" });
      return send(res, 200, { ok: true, id: ref.id });
    }

    // ---- sync, ask, approvals
    if (p === "/api/sync-all" && req.method === "POST") return send(res, 202, runSyncAll());
    if (p === "/api/sync-all" && req.method === "GET") return send(res, 200, { running: syncRunning, last: lastSync });
    // ---- Estimator tab: a chat with Claude per job, using the forefront-estimate skill
    const st = p.match(/^\/api\/studio\/(\d+)(?:\/(send|stop|reset|upload|check))?$/);
    if (st) {
      const n = Number(st[1]);
      if (!hub.jobs.exists(n)) await pullJob(hub, n, { quiet: true });
      const j = hub.jobs.get(n);
      const job = { jobNumber: n, name: j.name, address: j.address, stage: j.stage, insurance: j.insurance, customer: j.customer.name, carrier: j.carrier, claimNumber: j.claimNumber, estimate: j.estimate };
      if (!st[2] && req.method === "GET") return send(res, 200, { job, claudeApp: (await claudeAppConnected()) || !!claudeAppSeenAt, claudeAppSeenAt, claude: claudeOnlyReady(hub), gemini: !!(hub.gemini && cfg.ai.geminiKey), geminiModel: cfg.ai.geminiModel, ...studio.view(n) });
      if (req.method !== "POST") return send(res, 405, { error: "method" });
      if (st[2] === "upload") {
        const name = decodeURIComponent(String(req.headers["x-filename"] ?? "file"));
        const r = await addFile(hub, n, name, await saveUpload(req), { toHomebase: false, docusketch: req.headers["x-place"] === "sketch" });
        // An estimate brought back from the Claude app gets Keystone's free check too.
        if (path.basename(r.file).toLowerCase() === "estimate.json") studio.check(n).then(() => bus.emit({ type: "changed", job: n, what: "job" })).catch(() => {});
        return send(res, 200, { path: path.relative(hub.jobs.folder(n), r.file).split(path.sep).join("/"), sub: r.sub });
      }
      if (st[2] === "check") {
        // Keystone's free check of the estimate, on request.
        const text = await studio.check(n);
        return text ? send(res, 200, { ok: true }) : send(res, 400, { error: "There's no estimate on this job to check yet." });
      }
      if (st[2] === "stop") return send(res, 200, (await studio.stop(n), { ok: true }));
      if (st[2] === "reset") return send(res, 200, (studio.reset(n), { ok: true }));
      const b = await body(req);
      const text = String(b.text ?? "").trim();
      if (!text) return send(res, 400, { error: "Say what you want Claude to do." });
      // Claude (paid, the proven one) or Gemini (free, a trial): Hunter picks in the Estimator tab.
      if (b.ai === "app") return send(res, 400, { error: "Written by is set to the Claude app (your subscription), so nothing is sent from here. Use Get the files ready and Copy & open Claude." });
      const ai = String(b.ai ?? "").startsWith("gemini") ? "gemini" : b.ai === "claude-lite" ? "claude-lite" : "claude"; // Gemini: the free key's best model (the old named picks map here)
      if (ai.startsWith("gemini") && !(hub.gemini && cfg.ai.geminiKey)) return send(res, 400, { error: "Gemini isn't connected. Double-click Connect Gemini in the Keystone folder." });
      if (!ai.startsWith("gemini") && !claudeOnlyReady(hub)) return send(res, 400, { error: "Writing with Claude needs a Claude API key: ANTHROPIC_API_KEY=sk-ant-... in Keystone's .env, then restart. Or switch the Estimator to Gemini (free)." });
      if (studio.running(n)) return send(res, 409, { error: "The estimator is still working on this job." });
      studio.send(n, text, ai).then(() => bus.emit({ type: "changed", job: n, what: "job" })).catch((e) => console.error(e));
      return send(res, 202, { ok: true });
    }
    // ---- the Claude desktop app's way in (mcpb/server/index.cjs passes its tool calls here): estimates on the subscription
    if (p === "/api/claude-bridge/tools") {
      claudeAppSeenAt = new Date().toISOString();
      const { bridge } = await import("./claudeBridge.js");
      const br = bridge(hub);
      return send(res, 200, { instructions: br.instructions, tools: br.list() });
    }
    if (p === "/api/claude-bridge/call" && req.method === "POST") {
      claudeAppSeenAt = new Date().toISOString();
      const b = await body(req);
      const { bridge } = await import("./claudeBridge.js");
      const out = await bridge(hub).call(String(b.name ?? ""), b.arguments ?? {});
      if (/write_file|run_script/.test(String(b.name))) bus.emit({ type: "changed", job: Number(b.arguments?.jobNumber) || undefined, what: "job" });
      return send(res, 200, out);
    }
    if (p === "/api/ask" && req.method === "POST") {
      const b = await body(req);
      if (!aiReady(hub)) return send(res, 400, { error: aiOffReason(hub) });
      const job = b.job ? Number(b.job) : undefined;
      // The answer comes back as an "answer" event with what Keystone should show: the drafts made (to open in Gmail),
      // the jobs and contacts Claude looked at (for buttons on the popup), and Claude's reply.
      const id = crypto.randomUUID();
      const prompt = String(b.prompt);
      // A reply in the popup continues the same conversation (when Claude asked a question back).
      const convId = typeof b.conv === "string" && askConvs.has(b.conv) ? b.conv : crypto.randomUUID();
      const conv = askConvs.get(convId) ?? { turns: [], job, at: Date.now() };
      askConvs.set(convId, conv);
      for (const [k, c] of askConvs) if (Date.now() - c.at > 6 * 3600_000) askConvs.delete(k);
      const jobForAsk = job ?? conv.job;
      const made: import("../workflows/generated.js").GeneratedDraft[] = [];
      const jobsSeen = new Set<number>(), contacts = new Set<string>(), used = new Set<string>();
      task(`Ask: ${prompt.slice(0, 60)}`, job, async () => {
        const { withDraftSource } = await import("../workflows/generated.js");
        let text = "", error: string | undefined;
        try {
          text = await withDraftSource("Claude", async () => (await import("../agent/llm.js")).agentAsk(hub, prompt, {
            jobNumber: jobForAsk,
            history: conv.turns.slice(-12),
            used,
            onMessage: (m) => {
              if (m.type !== "assistant") return;
              for (const c of m.message.content) {
                if (c.type !== "tool_use") continue;
                const inp = c.input as Record<string, unknown>;
                if (typeof inp.jobNumber === "number") jobsSeen.add(inp.jobNumber);
                if (c.name.endsWith("contacts_find") && typeof inp.query === "string") contacts.add(inp.query);
              }
            },
          }), made);
        } catch (e) {
          error = (e as Error).message;
        }
        for (const x of text.matchAll(/#(\d{4})\b/g)) jobsSeen.add(Number(x[1]));
        if (!error) {
          conv.turns.push({ role: "user", text: prompt }, { role: "assistant", text });
          conv.at = Date.now();
          conv.job = jobForAsk;
        }
        if (used.size) hub.say(`Answered by ${[...used].join(", ")}`);
        bus.emit({ type: "answer", id, conv: convId, turns: conv.turns.length / 2, ai: [...used].join(", "), prompt, text, error, drafts: made.map((d) => ({ threadId: d.threadId || (hub.gmail.kind === "mock" ? d.draftId : undefined), subject: d.subject, to: d.to })), jobs: [...jobsSeen].slice(0, 4), contacts: [...contacts].slice(0, 3) });
        if (error) throw new Error(error);
      }, "timeline");
      return send(res, 202, { id, conv: convId });
    }
    const a = p.match(/^\/api\/approvals\/([\w-]+)$/);
    if (a && req.method === "POST") {
      const b = await body(req);
      if (!approver.answer(a[1], !!b.yes, typeof b.text === "string" ? b.text : undefined, typeof b.reply === "string" ? b.reply : undefined)) return send(res, 410, { error: CARD_GONE });
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: (e as Error).message });
  }
});

/** For timers: a failure is logged and the next run still happens (an error in a bare timer would close Keystone). */
const safely = (what: string, fn: () => unknown) => () => {
  const oops = (e: unknown) => console.error(`${what}:`, e);
  try { void Promise.resolve(fn()).catch(oops); } catch (e) { oops(e); }
};

// ---- background sync: every 15 minutes while Keystone is open (read-only toward Homebase and Gmail)
let lastSync: SyncAllResult | null = null;
let syncRunning = false;
let walksRunning = false;
function scanAndOfferWalks(only?: string, redo = false) {
  if (walksRunning || !hub.cfg.walks.dir) return;
  walksRunning = true;
  (async () => {
    const w = await import("../workflows/walks.js");
    let fresh: Awaited<ReturnType<typeof w.scanWalks>> = [];
    try {
      fresh = await w.scanWalks(hub, only ? { only, redo } : {});
    } finally {
      // The approval cards below wait for you; later recordings shouldn't wait with them.
      walksRunning = false;
      bus.emit({ type: "changed", what: "job" });
    }
    // (A recording done over doesn't offer its follow-ups a second time.)
    if (!redo) for (const x of fresh) await w.offerWalkFollowups(hub, x).catch((e) => hub.say(`Walk follow-ups: ${(e as Error).message}`));
  })().catch((e) => {
    walksRunning = false;
    hub.say(`Walk recordings: ${(e as Error).message}`);
  });
}

/** When the Claude app's helper last asked Keystone for anything (null until it has, since Keystone started). */
let claudeAppSeenAt: string | null = null;

/** Whether the Claude desktop app on this computer has been pointed at Keystone (Connect Claude app). */
async function claudeAppConnected(): Promise<boolean> {
  const { claudeAppConfigFiles } = await import("../cli/connect.js");
  return claudeAppConfigFiles().some((f) => { try { return !!JSON.parse(readFileSync(f, "utf8")).mcpServers?.keystone; } catch { return false; } });
}

function runSyncAll() {
  if (syncRunning) return { running: true };
  syncRunning = true;
  return task("Sync jobs with Homebase", undefined, async () => {
    try {
      lastSync = await syncAll(hub);
      const s = lastSync;
      hub.say(
        `Synced ${s.jobs} jobs` +
          (s.newFolders.length ? `; new folders: ${s.newFolders.map((n) => `#${n}`).join(", ")}` : "") +
          (s.newFiles.length ? `; new files on ${s.newFiles.map((f) => `#${f.jobNumber} (${f.files.length})`).join(", ")}` : "") +
          (s.errors.length ? `; ${s.errors.length} job(s) had errors: ${s.errors.map((e) => `#${e.jobNumber} ${e.error}`).join("; ")}` : "") +
          ".",
      );
      bus.emit({ type: "changed", what: "job" });
      // New walk recordings: transcribe, file to the job, then offer the Homebase note and tasks.
      scanAndOfferWalks();
      // Texting days that are over: one summary each for Homebase, asked on one card.
      if (hub.texts.kind !== "off") {
        const { logTextDays } = await import("../workflows/texts.js");
        const { draftTextSummary } = await import("../agent/summarize.js");
        logTextDays(hub, (p) => draftTextSummary(hub, p)).then((n) => n && bus.emit({ type: "changed", what: "timeline" })).catch((e) => hub.say(`Text summaries: ${(e as Error).message}`));
      }
    } finally {
      syncRunning = false;
    }
  });
}
const SYNC_MINUTES = Number(process.env.HUB_SYNC_MINUTES || 15);
if (SYNC_MINUTES > 0 && hub.homebase.kind !== "mock") {
  setTimeout(safely("sync", runSyncAll), 15_000);
  setInterval(safely("sync", runSyncAll), SYNC_MINUTES * 60_000);
}

// ---- filing incoming job emails: every 5 minutes (needs Gmail connected with the Mail tab's access)
let filing = false;
async function runInbox() {
  if (filing) return;
  filing = true;
  try {
    const r = await autoFile(hub);
    for (const f of r.filed) {
      hub.say(`Filed "${f.subject}" to Homebase #${f.jobNumber}.`);
      bus.emit({ type: "changed", job: f.jobNumber, what: "timeline" });
    }
    // (Said once: the email then waits under "Emails to file" with the reason.)
    for (const x of r.stuck) bus.emit({ type: "notice", text: `Couldn't file "${x.subject}" to Homebase. It's under Emails to file on the dashboard.` });
    if (r.stuck.length) bus.emit({ type: "changed", what: "mail" });
  } catch (e) {
    console.error("auto-file:", e);
  }
  try {
    // Claude adds Google Tasks for what new emails ask of you.
    const { tasksFromInbox } = await import("../agent/emailTasks.js");
    const added = await tasksFromInbox(hub).catch((e) => (console.error("email tasks:", e), []));
    // Customers emailing their selections: filed on the job with the link, a photo and the budget check.
    const { selectionsFromInbox } = await import("../agent/selections.js");
    for (const x of await selectionsFromInbox(hub).catch((e) => (console.error("selections:", e), []))) {
      hub.say(`#${x.jobNumber}: ${x.added} selection${x.added === 1 ? "" : "s"} from "${x.subject}" added to the Selections tab.`);
      bus.emit({ type: "changed", job: x.jobNumber, what: "job" });
    }
    for (const t of added) hub.say(`New task from email: ${t.title}`);
    if (added.length) bus.emit({ type: "changed", what: "calendar" });
  } catch (e) {
    console.error("inbox:", e);
  } finally {
    filing = false;
  }
  void runProposalCheck();
  // Signed and deposit paid: the hand-off email introducing the project manager is drafted for Hunter.
  try {
    const { checkContractsSigned } = await import("../workflows/contractSigned.js");
    const made = await checkContractsSigned(hub);
    for (const r of made) bus.emit({ type: "notice", text: `#${r.jobNumber} is signed and the deposit is paid. The hand-off email is in AI drafts for you to send.` });
    if (made.length) bus.emit({ type: "changed", what: "mail" });
  } catch (e) {
    console.error("contract signed:", e);
  }
}
const INBOX_MINUTES = Number(process.env.HUB_INBOX_MINUTES || 5);
if (INBOX_MINUTES > 0 && hub.gmail.kind === "google") {
  setTimeout(safely("inbox", runInbox), 30_000);
  setInterval(safely("inbox", runInbox), INBOX_MINUTES * 60_000);
}

// Data in Google Drive: say so if another PC is running Keystone on it right now, and keep this PC's stamp fresh.
if (path.resolve(cfg.stateDir) !== path.resolve(cfg.localDir)) {
  const { otherPcUsing, stampInUse } = await import("../workflows/inUse.js");
  const other = otherPcUsing(cfg.stateDir);
  if (other) setTimeout(() => bus.emit({ type: "notice", text: `Keystone looks open on another PC too (${other.host}, ${new Date(other.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}). Both use the same Google Drive files: close it there.` }), 8000);
  stampInUse(cfg.stateDir);
  setInterval(safely("in use", () => stampInUse(cfg.stateDir)), 5 * 60_000);
}
const cantStart = (e: NodeJS.ErrnoException) => {
  console.error(e.code === "EADDRINUSE" ? `Keystone is already open on this computer (port ${port} is in use).` : e);
  process.exit(1);
};
server.once("error", cantStart);
server.listen(port, host, () => {
  // Once it's up, one failed request or background step never closes Keystone and the cards waiting in it.
  server.off("error", cantStart).on("error", (e) => console.error("server:", e));
  process.on("uncaughtException", (e) => console.error("Something failed in the background; Keystone keeps running:", e));
  process.on("unhandledRejection", (e) => console.error("Something failed in the background; Keystone keeps running:", e));
  console.log(`Forefront hub running at http://${host === "0.0.0.0" ? "localhost" : host}:${(server.address() as { port: number }).port}`);
  for (const l of describe(hub)) console.log(`  ${l}`);
});

// ---- Homebase Notes across every job folder (saved by the background sync), for the dashboard
function recentNotes(days: number) {
  const since = Date.now() - days * 86400_000;
  const me = cfg.homebase.me.toLowerCase();
  const first = me.split(" ")[0];
  const out: { jobNumber: number; name: string; noteId: string; replyTo?: string; author: string; via: string; body: string; at: string; mine: boolean; mentionsMe: boolean; thread?: string }[] = [];
  for (const j of hub.jobs.active()) {
    for (const n of savedNotes(hub, j.jobNumber)) {
      for (const x of [n, ...n.replies]) {
        const t = Date.parse(x.postedAt);
        if (!(t > since)) continue;
        const a = noteAuthor(x.author);
        const body = x.body.toLowerCase();
        out.push({ jobNumber: j.jobNumber, name: j.name, noteId: n.id, replyTo: x === n ? undefined : n.id, author: a.person, via: a.via, body: x.body, at: x.postedAt, mine: a.person.toLowerCase() === me, mentionsMe: body.includes(`@${me}`) || new RegExp(`@${first}\\b`).test(body), thread: x === n ? undefined : n.body.slice(0, 120) });
      }
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60);
}

/** Everyone who has written on a job's Notes tab: the names @mentions can use. */
function teamPeople() {
  const seen = new Map<string, number>();
  for (const j of hub.jobs.list()) for (const n of savedNotes(hub, j.jobNumber)) for (const x of [n, ...n.replies]) {
    const who = noteAuthor(x.author).person;
    if (who && /\s/.test(who)) seen.set(who, (seen.get(who) ?? 0) + 1);
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name).filter((x) => x.toLowerCase() !== cfg.homebase.me.toLowerCase());
}

// ---- Ask conversations: kept for a few hours so a reply in the popup continues where it left off
const askConvs = new Map<string, { turns: import("../agent/llm.js").ChatTurn[]; job?: number; at: number }>();

// ---- Plan my day: the last brief Claude wrote, shown on the dashboard
interface Plan { state: "running" | "done" | "error"; /** Which AI and model wrote it. */ ai?: string; startedAt: string; finishedAt?: string; text: string; steps: string[]; error?: string; trigger?: "button" | "morning"; /** Items ticked off on the Brief tab, by item key. */ done?: Record<string, boolean>; /** What Keystone handled itself before writing the brief. */ handled?: string[]; /** Which job each tick was about, and its follow-up time before. */ ticks?: Record<string, { job: number; prev: string }>; /** The Google Tasks in this brief, by tag ({task:T1}). */ tasks?: Record<string, { listId: string; id: string; title: string }> }

/** Whether Hunter is covering for the PM right now, and the line the brief gets about it. */
function coveringNow(): { on: boolean; note: string } {
  const c = readJson<{ on?: boolean; pm?: string }>(path.join(cfg.stateDir, "covering.json"), {});
  if (!c.on) return { on: false, note: "" };
  const first = String(c.pm || cfg.handoff.pmName).split(" ")[0];
  return { on: true, note: `I'm covering for ${first} (the PM) while she's out: her jobs' production work and customer questions are mine for now, so include them.` };
}

function startPlan(trigger: "button" | "morning"): { taskId: string } | { error: string; code: number } {
  if (!aiReady(hub)) return { error: aiOffReason(hub), code: 400 };
  if (readPlan().state === "running") return { error: "Claude is already planning your day.", code: 409 };
  // Only my own, recent action items go in (older or other people's ones stay on the dashboard).
  const cover = coveringNow();
  const { items: briefList, left } = briefItems(reminders(hub, { needsUpload: new Set((lastSync?.needsUpload ?? []).map((x) => x.jobNumber)) }), { coveringPm: cover.on });
  const list = notDismissed(hub, briefList);
  const buildPrompt = (myDayNote: string, items: typeof list, autoNote: string) => `Plan my day. Here is everything Keystone thinks still needs me, as JSON (kind, job, title, detail, days waiting, threadId):\n${JSON.stringify(items.slice(0, 60))}\n\n${autoNote}\n${left.length ? `(${left.length} older items, or ones in other people's stages, are left out on purpose; don't go looking for them.)\n` : ""}\n${myDayNote}\n\nThis brief is only for me and my time. Rules:\n- Only use the items above. Don't search for other work to add, and don't add anything older than what's listed.\n- Each item's "step" is where that job is. Suggest only that step, never a later one: a Lead needs its scope walk set up (not an estimate); the estimate comes after the walk. If a job's walk is already on my calendar above, say when it is instead of asking me to book it.\n- Customer follow-ups are about twice a week, not daily: only the follow-ups listed above are due today.\n- Before you put an email on my list, check it's really waiting on me: the newest message is to me (not just cc'd), it's from a person (not an automated notice), and nothing from me came after it. If I already answered, leave it out.\n- Use ONLY the calendar events and tasks listed above. They are mine: my own calendar plus events I'm invited to on other people's calendars, and my own Google Tasks. Don't look up other calendars or tasks with Keystone's tools, and leave out other people's meetings and to-dos.\n- Every line in the brief is something I do. If something waits on someone else, either write it as my action (\"Ask Shannon whether the selections went out\") or leave it out.\n- Keystone has already done what it could before this brief (listed above). Don't list those one by one and don't draft them again; they go in one "Handled by Keystone" line. Don't draft any emails yourself: anything that needs an email is a line for me.\n- Keep the brief short: when several items are the same kind of thing (estimates to write, jobs not touched this week, walks to book), put them on one line with the jobs named.\n- My tasks are written "Job name - what to do". Keep each task's wording exactly as it is and list a job's tasks next to each other.\n\nEmail buttons: whenever a line is about a specific email conversation, end that line with {email:THREAD_ID}. For a job's reply, use that job's threadId from the JSON above; otherwise only a thread you read for that same job, or the threadId a draft you made for it returned. Keystone checks each button against the job and removes any that don't match, e.g. \"1. #3184 Wegener: reply to Andrew about the revised scope {email:18c2f0a9b7e1d234}\". Keystone turns it into a View email button. Never invent an id; leave it off when you don't have one.\n\nGo buttons: end every line that's about a job with {go:JOB#:PLACE}, where PLACE is where I'd start the work: estimator (writing, pricing or revising an estimate, agreement, photo report), selections (the owner's finish picks and budgets), notes (team notes), photos, files (documents), or job (anything else). E.g. \"2. #3226 Augustine: start the estimate from the ESX {go:3226:estimator}\". Keystone turns it into a button that takes me there.\n\nTasks: every one of my Google Tasks listed above goes in the brief, each on its own line ending with its tag as {task:T#} (e.g. "Order tile samples {task:T2}"). Put a task under "Do in this order" when it fits there; put the rest under **My tasks**. Never list a task twice, and never invent a tag.\n\nYour final reply is my brief for the day, shown at the top of my dashboard. Write it in this shape, in markdown, and nothing else:\n**Today at a glance:** one or two sentences (what's booked, how many things are waiting, the one thing that matters most).\n\n**Do in this order**\n1. #<job> <Name>: what to do (one line each, most urgent first: an adjuster or homeowner waiting on me beats a stale job; money-heavy proposals before small ones).\n\n**My tasks**\n- <task> {task:T#} (my Google Tasks that aren't already in the list above; skip if none).\n\n**On the calendar:** the day's appointments, one line each (skip if none). These are for information only: never put a calendar event under "Do in this order" or "My tasks" as something to check off.\n\n**Handled by Keystone:** one line: what Keystone already did (e.g. "Drafted 4 replies and 2 follow-ups; closed 3 tasks you'd already done") and how many drafts are waiting in Gmail for me to review and send (skip if nothing).`;
  const plan: Plan = { state: "running", startedAt: new Date().toISOString(), text: "", steps: [], trigger };
  savePlan(plan);

  bus.emit({ type: "changed", what: "plan" });
  return task(trigger === "morning" ? "Morning brief" : "Plan my day", undefined, async () => {
    const { describeTool } = await import("../agent/studio.js");
    try {
      const { withDraftSource } = await import("../workflows/generated.js");
      const note = await travelNote();
      // Keystone does what it can first (free AI, drafts only), so the brief is only what needs me.
      const { autopilot, autopilotNote } = await import("../workflows/autopilot.js");
      const renamed = await (await import("../workflows/taskTitle.js")).reformatOpenTasks(hub).catch(() => 0);
      if (renamed) hub.say(`Renamed ${renamed} task${renamed === 1 ? "" : "s"} to "Job name - what to do".`);
      // Every open task checked against its job: ones that are done, not mine or outdated wait in To review, and the
      // brief leaves them out meanwhile.
      const tc = await import("../workflows/taskCheck.js");
      const checkedTasks = await tc.checkTasks(hub).catch((e) => (hub.say(`Task check: ${(e as Error).message}`), null));
      if (checkedTasks?.changes.length) {
        hub.say(`${checkedTasks.changes.length} of your tasks look done, not yours or wrong: they're in To review.`);
        void tc.askAndApply(hub, checkedTasks.changes).then(() => bus.emit({ type: "changed", what: "tasks" })).catch(() => {});
      }
      plan.steps.push("Keystone is handling what it can first: closing tasks that are done");
      savePlan(plan); bus.emit({ type: "changed", what: "plan" });
      const auto = await autopilot(hub, list).catch((e) => ({ ran: false, note: (e as Error).message, handled: [], leftForHunter: [], draftsWaiting: 0 }));
      if (auto.handled.length) hub.say(`Before the brief, Keystone handled ${auto.handled.length} item${auto.handled.length === 1 ? "" : "s"} itself.`);
      plan.handled = auto.handled.map((h) => h.what);
      // Homebase steps don't become brief lines: they're put on the usual Yes/No cards.
      const chores = list.filter((r) => r.kind === "log" || r.kind === "upload");
      const done = new Set(auto.handled.map((h) => `${h.ref.kind}:${h.ref.jobNumber}`));
      const left2 = list.filter((r) => !done.has(`${r.kind}:${r.jobNumber}`) && !chores.includes(r));
      const choreNote = chores.length ? `\nHomebase steps Keystone has put on Yes/No cards for me (don't list them): ${chores.map((r) => `${r.kind === "log" ? "log the send-off for" : "upload the estimate files for"} #${r.jobNumber} ${r.name}`).join("; ")}.` : "";
      const day = await myDay();
      plan.tasks = day.tasks;
      const prompt = buildPrompt(day.text, left2, autopilotNote(auto) + choreNote + (cover.note ? `\n${cover.note}` : ""));
      const used = new Set<string>();
      plan.text = await withDraftSource(trigger === "morning" ? "Morning brief" : "Plan my day", async () => (await import("../agent/llm.js")).agentAsk(hub, prompt + note, {
        used,
        onMessage: (m) => {
          if (m.type !== "assistant") return;
          for (const b of m.message.content) if (b.type === "tool_use") { plan.steps.push(describeTool(b.name, b.input as Record<string, unknown>)); savePlan(plan); bus.emit({ type: "changed", what: "plan" }); }
        },
      }));
      // Every due Google Task is in the brief, tagged so ticking it checks it off in Google Tasks.
      plan.text = (await import("../workflows/briefTasks.js")).ensureTaskLines(plan.text, day.tasks);
      // Follow-ups the brief asked for wait a few days before they come up again (about twice a week).
      const now = new Date().toISOString();
      for (const r of list) if ((r.kind === "followup" || r.kind === "stale") && new RegExp(`#${r.jobNumber}\\b`).test(plan.text) && hub.jobs.exists(r.jobNumber)) hub.jobs.upsert(r.jobNumber, { followups: { ...hub.jobs.get(r.jobNumber).followups, nudgedAt: now } });
      // Every View email button has to open an email about that line's job.
      const checked = await checkEmailButtons(hub, plan.text, list.map((r) => ({ threadId: r.threadId, jobNumber: r.jobNumber })));
      plan.text = checked.text;
      if (checked.fixed || checked.dropped) hub.say(`Brief: ${checked.fixed ? `fixed ${checked.fixed} email button${checked.fixed === 1 ? "" : "s"} that pointed to the wrong email` : ""}${checked.fixed && checked.dropped ? "; " : ""}${checked.dropped ? `removed ${checked.dropped} that didn't match the job` : ""}.`);
      plan.ai = [...used].join(", ");
      if (plan.ai) hub.say(`Brief written by ${plan.ai}`);
      plan.state = "done";
      if (chores.length) setTimeout(() => void runHomebaseChores(chores.map((r) => ({ kind: r.kind, jobNumber: r.jobNumber }))), 2000);
      // Coworkers see where each Proposal Submitted job stands (only jobs with something new since the last line).
      if (hub.homebase.kind !== "mock") setTimeout(() => runStatusUpdates(), chores.length ? 60_000 : 5_000);
    } catch (e) {
      plan.state = "error";
      plan.error = (e as Error).message;
      throw e;
    } finally {
      plan.finishedAt = new Date().toISOString();
      savePlan(plan);
      bus.emit({ type: "changed", what: "plan" });
    }
  });
}

/**
 * The short "where we are" line on each Proposal Submitted job in Homebase, for coworkers (statusUpdates.ts). Once a
 * day: the first time Keystone runs that day (a little after it opens), then again after the morning brief only if
 * something new came in. One Yes/No card covers every job.
 */
let statusRunning = false;
function runStatusUpdates(force = false, asked = false) {
  if (statusRunning) { if (asked) bus.emit({ type: "notice", text: "Already working on the Proposal Submitted Notes; the card will pop up when they're ready." }); return; }
  statusRunning = true;
  // What happened is shown on screen (not only in the activity log): always when Hunter asked, and for problems.
  const tell = (text: string, problem = false) => { hub.say(text); if (asked || problem) bus.emit({ type: "notice", text }); };
  task("Proposal Submitted Notes for Homebase", undefined, async () => {
    try {
      const { updateProposalJobs } = await import("../workflows/statusUpdates.js");
      // Started on its own: the card waits in To review. From the button: it pops up.
      const r = await (asked ? updateProposalJobs(hub, { force }) : asLater(() => updateProposalJobs(hub, { force })));
      if (r.problem) tell(`Proposal Submitted Notes: ${r.problem}`, true);
      else if (!r.written && !r.skipped) tell(`Proposal Submitted Notes: Homebase shows no Proposal Submitted jobs with ${cfg.homebase.me} on them.`);
      else if (!r.written) tell(`Proposal Submitted Notes: nothing written (${r.skipped} job${r.skipped === 1 ? "" : "s"} had nothing new, couldn't be read, or you said no). The activity log has the details.`);
      // The day counts as done once the run finished (a missing field won't fix itself in half an hour); a run that
      // broke off (offline, Homebase down) is tried again on the next check.
      { try { mkdirSync(cfg.stateDir, { recursive: true }); writeFileSync(statusDayFile, new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" })); } catch { /* fine */ } }
    } catch (e) {
      tell(`Proposal Submitted Notes couldn't run: ${(e as Error).message}`, true);
    } finally {
      statusRunning = false;
    }
  }, "job");
}
const statusDayFile = path.join(cfg.stateDir, "status-updates-day.txt");
function statusUpdatesDaily() {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
  let last = "";
  try { last = readFileSync(statusDayFile, "utf8").trim(); } catch { /* first time */ }
  if (last === today || hub.homebase.kind === "mock" || !aiReady(hub)) return;
  runStatusUpdates();
}
setTimeout(safely("Proposal Submitted Notes", statusUpdatesDaily), 3 * 60_000);
setInterval(safely("Proposal Submitted Notes", statusUpdatesDaily), 30 * 60_000);

// ---- Claude hand-off through Google Drive: bring in what Claude made, then run the free check on it.
async function checkDriveResults(n?: number): Promise<number> {
  const { pullFromDrive } = await import("../workflows/driveHandoff.js");
  // (Each job as soon as it's in: another job's card can wait for days.)
  const onIn = async (g: { jobNumber: number; files: string[] }) => {
    bus.emit({ type: "notice", text: `Claude's work on #${g.jobNumber} is in the job: ${g.files.join(", ")}` });
    bus.emit({ type: "changed", job: g.jobNumber, what: "job" });
    if (g.files.some((f) => f.toLowerCase() === "estimate.json")) { await studio.check(g.jobNumber).catch(() => {}); bus.emit({ type: "changed", job: g.jobNumber, what: "job" }); }
  };
  return (await pullFromDrive(hub, n, { onIn })).length;
}
setInterval(async () => {
  // Job folders in Google Drive need no Drive permission: Claude's results arrive in the synced folder.
  const local = hub.cfg.mode === "live" && (await import("../workflows/driveHandoff.js")).jobsInDrive(hub);
  if (!local && (!hub.drive?.connected() || hub.drive.kind === "mock")) return;
  // (pullFromDrive itself never works on one job twice at a time, so an open card holds up only its own job.)
  asLater(() => checkDriveResults()).catch(() => {});
}, 2 * 60_000);

// ---- iPhone texts: when the phone is plugged in and its backup is old, back it up (workflows/autoBackup.ts).
async function checkPhoneBackup(force = false) {
  try {
    const r = await (await import("../workflows/autoBackup.js")).autoBackup(hub, { force });
    if (r === "done") bus.emit({ type: "changed", what: "timeline" });
    return r;
  } catch (e) {
    console.error(e);
    return "failed" as const;
  }
}
if (hub.phoneBackup) {
  setTimeout(() => void checkPhoneBackup(), 90_000);
  setInterval(() => void checkPhoneBackup(), 5 * 60_000);
}

/** The brief's Homebase steps, each on its own Yes/No card (sync and upload ask before they write). */
function runHomebaseChores(list: { kind: string; jobNumber: number }[]) {
  return task("Homebase steps from the brief", undefined, () => asLater(async () => {
    const { uploadToHomebase } = await import("../workflows/files.js");
    // Side by side: each may wait on its own card for days, and that mustn't hold up the other jobs.
    await Promise.all(list.map(async (c) => {
      try {
        if (c.kind === "log") await sync(hub, c.jobNumber, { auto: true });
        else await uploadToHomebase(hub, c.jobNumber);
      } catch (e) {
        hub.say(`#${c.jobNumber}: ${(e as Error).message}`);
      }
    }));
  }), "job");
}

// ---- the morning brief: on its own at 7:00 AM Denver time on weekdays (HUB_BRIEF_TIME=off stops it,
// HUB_BRIEF_DAYS=0-6 for every day). If Keystone wasn't open at 7, it runs as soon as it opens, until 5 PM.
function checkBrief() {
  const last = readPlan();
  if (!aiReady(hub) || last.state === "running" || !briefDue(new Date(), "startedAt" in last ? last : null)) return;
  const r = startPlan("morning");
  if (!("error" in r)) hub.say("Making this morning's brief…");
}
if (BRIEF.at !== "off") {
  setTimeout(safely("morning brief", checkBrief), 60_000);
  setInterval(safely("morning brief", checkBrief), 60_000);
}
const planFile = () => path.join(cfg.stateDir, "plan.json");
function readPlan(): Plan | { state: "none" } {
  const p = readJson<Plan | { state: "none" }>(planFile(), { state: "none" });
  // A run that was going when Keystone closed never finished.
  if (p.state === "running" && Date.now() - Date.parse(p.startedAt) > 20 * 60_000) return { ...p, state: "error", error: "That plan didn't finish. Try again." };
  return p;
}
function savePlan(p: Plan) {
  writeJson(planFile(), p, 2);
}

/** Today's drive times, for Plan my day: when to leave for each appointment with an address. */
async function travelNote(): Promise<string> {
  if (!hub.calendar.connected()) return "";
  try {
    const d0 = new Date(), d1 = new Date();
    d0.setHours(0, 0, 0, 0);
    d1.setHours(24, 0, 0, 0);
    const ev = await hub.calendar.events({ start: d0.toISOString(), end: d1.toISOString() });
    const legs = await (await import("../workflows/travel.js")).travelFor(hub, ev, { calendars: await myCalendars() });
    const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Denver" });
    const lines = ev.filter((e) => legs[e.id]).map((e) => { const g = legs[e.id]; return `- ${hm(e.start)} ${e.title} at ${g.to}: ${g.minutes} min drive from ${g.fromLabel}${g.rush ? " (rush hour)" : ""}, leave by ${hm(g.leaveBy)}${g.late ? `; ${g.late} min short coming straight from ${g.fromLabel}` : ""}`; });
    return lines.length ? `\n\nDrive times for today's appointments (already worked out; use them, and put the leave-by time on each calendar line of the brief; call out any that are short):\n${lines.join("\n")}` : "";
  } catch {
    return "";
  }
}

/** Your own calendar (not shared team calendars): the one drive times are worked out for. */
async function myCalendars(): Promise<Set<string>> {
  const cals = await hub.calendar.calendars().catch(() => []);
  return new Set(["primary", ...cals.filter((c) => c.primary).map((c) => c.id)]);
}

/**
 * An estimate went out (from here, from Gmail, from the phone): ask to put the proposal amount and date in Homebase
 * and move the job to Proposal Submitted. Runs after every send from Keystone and with each inbox check.
 */
async function runProposalCheck(only?: number) {
  try {
    const { checkProposalsSent } = await import("../workflows/proposalSent.js");
    for (const r of await asLater(() => checkProposalsSent(hub, only))) if (r.result === "updated") bus.emit({ type: "changed", job: r.jobNumber, what: "job" });
  } catch (e) {
    console.error("proposal check:", e);
  }
}
/** Gmail takes a few seconds to list a just-sent email under Sent. */
const proposalCheckSoon = () => void setTimeout(() => void runProposalCheck(), hub.gmail.kind === "google" ? 20_000 : 500);

/** After an edited draft is sent or saved again, the old version is removed so it isn't left behind. */
async function replaceDraft(messageId: string) {
  const id = await hub.gmail.draftIdFor?.(messageId).catch(() => null);
  if (id) await hub.gmail.deleteDraft?.(id).catch(() => {});
}

/** My calendar and my tasks for the brief: my own calendar only (no shared team calendars, nothing I declined) and
 *  my own Google Tasks, today through the next three days. */
async function myDay(): Promise<{ text: string; tasks: Record<string, import("../workflows/briefTasks.js").BriefTask> }> {
  const lines: string[] = [];
  let taskMap: Record<string, import("../workflows/briefTasks.js").BriefTask> = {};
  const d0 = new Date(), d1 = new Date();
  d0.setHours(0, 0, 0, 0);
  d1.setDate(d1.getDate() + 3);
  d1.setHours(24, 0, 0, 0);
  const day = (iso: string) => new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/Denver" });
  const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Denver" });
  if (hub.calendar.connected()) {
    const ev = (await (await import("../workflows/myEvents.js")).myEvents(hub, { start: d0.toISOString(), end: d1.toISOString() }).catch(() => [])).sort((a, b) => a.start.localeCompare(b.start));
    lines.push("My schedule (my own calendar only), today and the next 3 days:", ...(ev.length ? ev.map((e) => `- ${day(e.start)} ${e.allDay ? "all day" : `${hm(e.start)}-${hm(e.end)}`}: ${e.title}${e.location ? ` @ ${e.location}` : ""}${e.myResponse === "tentative" ? " (maybe)" : ""}`) : ["- nothing booked"]));
  } else lines.push("My calendar: not connected.");
  if (hub.tasks.connected()) {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
    const soon = new Date(Date.now() + 86400_000).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
    const { flaggedTasks, sittingDays } = await import("../workflows/taskCheck.js");
    const ts = (await hub.tasks.tasks().catch(() => [])).filter((t) => !t.completed && !flaggedTasks.has(t.id) && sittingDays(t) === null && t.due && t.due <= soon).sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
    const lab = (await import("../workflows/briefTasks.js")).labelTasks(ts);
    taskMap = lab.map;
    lines.push("", "My Google Tasks due by tomorrow (and overdue), each with its tag:", ...(ts.length ? ts.map((t) => `- [${lab.tagOf(t)}] ${t.title}${t.due! < today ? ` (overdue since ${day(t.due!)})` : t.due === today ? " (due today)" : " (due tomorrow)"}`) : ["- none"]));
  } else lines.push("", "My Google Tasks: not connected.");
  return { text: lines.join("\n"), tasks: taskMap };
}
