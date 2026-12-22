import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { readJson, writeJson } from "../core/jsonFile.js";
import { safeFileName } from "../core/fileName.js";
import path from "node:path";
import { FOLDER, type DriveFile } from "../connectors/drive/index.js";
import { isCustomerDoc } from "../core/estimateNames.js";
import type { Hub } from "../hub.js";
import { askCard } from "./askCard.js";
import { HANDOFF_ACTIONS, HANDOFF_DIR, handoffPackage, handoffPrompt, type HandoffAction } from "./claudeHandoff.js";

/**
 * Writing estimates in a Claude chat that can't see this PC (Claude Code on the web, on Hunter's subscription):
 * Google Drive is the hand-off. Keystone puts a job's package in "Keystone hand-off/<job# name>/for-claude" (the
 * same package as the Claude app hand-off, plus the request), Claude writes the estimate there and saves the PDFs
 * and estimate.json in ".../from-claude", and Keystone brings those into the job's estimate folder (asking first
 * when an estimate is already there; the old one is kept in estimate/revisions).
 *
 * The folder "Keystone hand-off" lives in Hunter's personal Drive (the account his Claude chats use) and is shared
 * with Keystone's Google account, so both sides see the same files.
 */
export const DRIVE_ROOT = "Keystone hand-off";
const FOR = "for-claude", FROM = "from-claude";
const RESULT_RX = /\.(pdf|json|md|txt|png|jpe?g|csv)$/i;
const WATCH_DAYS = 21;
/** The AI saves its files one at a time: the background check waits until nothing has changed for this long. */
export const SETTLE_MS = 5 * 60_000;

interface Tracked { name: string; /** "local": the job folder itself is in Google Drive (synced), nothing is uploaded. */ mode?: "local"; folderId: string; forId: string; fromId: string; sentAt: string; pulled: Record<string, string>; declined?: Record<string, string>; /** Every file the estimate on the job already reflects (path -> fingerprint), so an addition or revision sends only what's new. */ sent?: Record<string, string>; /** The messages and notes it reflects (fingerprints), and when they went. */ seen?: string[]; since?: string; /** Handed over, but no new estimate has come back since: sent again until one does. `base`: the estimate's fingerprint at the time. */ pending?: { files: Record<string, string>; seen: string[]; sentAt: string; base: string } }
interface State { jobs: Record<string, Tracked>; /** When Keystone began looking in every job's from-claude folder (what was there before isn't asked about). */ watchingAll?: string }
const stateFile = (hub: Hub) => path.join(hub.cfg.stateDir, "drive-handoff.json");
const load = (hub: Hub): State => ({ jobs: {}, ...readJson(stateFile(hub), {}) });
const save = (hub: Hub, s: State) => writeJson(stateFile(hub), s, 1);

function drive(hub: Hub) {
  const d = hub.drive;
  if (!d) throw new Error("Google Drive isn't set up in this copy of Keystone.");
  if (!d.connected()) throw new Error("Keystone doesn't have Google Drive permission yet. Double-click Connect Gmail in the Keystone folder, sign in again and allow Google Drive, then restart Keystone.");
  return d;
}

/** Where the hand-off stands (for the page). */
export function driveHandoffStatus(hub: Hub, n: number) {
  const t = load(hub).jobs[n];
  return { connected: !!hub.drive?.connected(), sentAt: t?.sentAt ?? null, pulled: t ? Object.keys(t.pulled).length : 0 };
}

/**
 * True when the job folders already live in Google Drive (Move data to Google Drive): then the hand-off is the job
 * folder itself, kept in sync by Google Drive for desktop, and nothing has to be uploaded or downloaded.
 */
export const jobsInDrive = (hub: Hub) => /[\\/](My Drive|Shared drives)([\\/]|$)/i.test(hub.cfg.jobsRoot) || /^(on|1|yes|true)$/i.test(process.env.JOBS_IN_DRIVE ?? "");
/** "Keystone/Jobs/3212 Gorrell", as Drive shows it (after "My Drive"). */
export function driveLabel(file: string): string {
  const m = file.split(/[\\/]/);
  const i = m.findIndex((x) => /^(My Drive|Shared drives)$/i.test(x));
  return (i >= 0 ? m.slice(i + 1) : m.slice(-3)).join("/");
}
const requestText = (hub: Hub, n: number, action: HandoffAction, note: string, where: string, alreadySent: string[], packed: string[]) => {
  const job = hub.jobs.get(n);
  const { prompt } = handoffPrompt(hub, n, action, note, packed);
  return [`# Request for job #${n} ${job.name}`, "", `Sent from Keystone ${new Date().toLocaleString("en-US", { timeZone: "America/Denver" })} (Denver time).`, "", `**What Hunter wants:** ${HANDOFF_ACTIONS[action]?.label ?? action}${note.trim() ? `\n\n**His note:** ${note.trim()}` : ""}`, "", `When you're done, put the PDFs and ${action === "supplement" ? "supplement.json" : "estimate.json"} in ${where} (with the Google Drive connector). Keystone brings them into the job.`, "", "Everything for this job lives in Google Drive. Don't commit or push anything to a GitHub repository (no estimates, PDFs, estimate.json, photos or notes), even if you're working in a session with a repository attached: a scratch folder is fine while you work, then the results go to Drive.", "", ...(alreadySent.length ? ["## Sent before, not repeated", "", "These went in an earlier hand-off and haven't changed, so they aren't in this folder. The current estimate already reflects them. They're in the job's folder if you need to look one up:", "", ...alreadySent.map((f) => `- ${f}`), ""] : []), "## The request as Keystone words it", "", prompt].join("\n");
};

/** The estimate on the job, as a fingerprint ("" when there isn't one). */
const estimatePrint = (hub: Hub, n: number) => { try { return createHash("sha1").update(readFileSync(hub.jobs.path(n, "estimate", "estimate.json"))).digest("hex").slice(0, 16); } catch { return ""; } };

/**
 * What was handed over counts as "in the estimate" only once the estimate has changed since (brought in from Drive,
 * dropped in by hand or saved through the Claude app). Records from before `pending` was kept are judged by the
 * estimate file's date.
 */
function settled(hub: Hub, n: number, t: Tracked | undefined): Tracked | undefined {
  if (!t) return t;
  const now = estimatePrint(hub, n);
  if (t.pending) {
    if (!now || now === t.pending.base) return t;
    const { pending, ...rest } = t;
    return { ...rest, sent: { ...(t.sent ?? {}), ...pending.files }, seen: [...new Set([...(t.seen ?? []), ...pending.seen])], since: pending.sentAt };
  }
  if (t.sent && !t.since) {
    const back = !!now && statSync(hub.jobs.path(n, "estimate", "estimate.json")).mtimeMs >= Date.parse(t.sentAt);
    return back ? { ...t, since: t.sentAt } : { ...t, sent: undefined };
  }
  return t;
}

/** An addition or a revision of an estimate that's already there sends only what the estimate doesn't have yet. */
function onlyNew(hub: Hub, n: number, action: HandoffAction): { sent?: Record<string, string>; since?: string; seen?: string[] } {
  const t = settled(hub, n, load(hub).jobs[n]);
  if ((action !== "add" && action !== "revise") || !t?.sent || !existsSync(hub.jobs.path(n, "estimate", "estimate.json"))) return {};
  return { sent: t.sent, since: t.since, seen: t.seen };
}

/** Records a hand-off: its files and messages wait as pending until an estimate comes back. */
function recordSend(hub: Hub, n: number, action: HandoffAction, where: Pick<Tracked, "name" | "mode" | "folderId" | "forId" | "fromId">, pkg: { sources: Record<string, string>; seen: string[] }) {
  const s = load(hub);
  const old = settled(hub, n, s.jobs[n]);
  const sentAt = new Date().toISOString();
  const same = old && (old.mode === where.mode);
  // (A photo report, a selections sheet or a supplement doesn't bring back a new estimate, so it settles nothing.)
  const estimating = action !== "photos" && action !== "selections" && action !== "supplement";
  const pending = estimating
    ? { files: { ...(old?.pending?.files ?? {}), ...pkg.sources }, seen: [...new Set([...(old?.pending?.seen ?? []), ...pkg.seen])], sentAt, base: estimatePrint(hub, n) }
    : old?.pending;
  s.jobs[n] = { ...where, sentAt, pulled: same ? old.pulled : {}, declined: same ? old.declined ?? {} : {}, sent: old?.sent, seen: old?.seen, since: old?.since, pending };
  save(hub, s);
}

/** What the page tells Hunter about a hand-off that's missing something. */
const sendWarning = (pkg: { skipped: string[]; missing: string[] }) => [...pkg.missing, pkg.skipped.length ? `Not sent: ${pkg.skipped.slice(0, 4).join("; ")}${pkg.skipped.length > 4 ? `; and ${pkg.skipped.length - 4} more (all listed in Job brief.md)` : ""}.` : ""].filter(Boolean).join(" ");

/** Puts the job's package and the request in Drive for Claude. */
export async function sendToDrive(hub: Hub, n: number, action: HandoffAction = "estimate", note = ""): Promise<{ folder: string; files: string[]; skipped: string[]; /** Something he asked for isn't on the job, or files were left out. */ warning: string }> {
  if (jobsInDrive(hub)) {
    // The job folder is already in Drive: the package goes in its for-claude folder and Claude answers in from-claude.
    const pkg = await handoffPackage(hub, n, { ...onlyNew(hub, n, action), action });
    const job = hub.jobs.get(n);
    const from = hub.jobs.path(n, FROM);
    mkdirSync(from, { recursive: true });
    writeFileSync(path.join(pkg.folder, "Request.md"), requestText(hub, n, action, note, `"${driveLabel(from)}" (the "${FROM}" folder next to this one)`, pkg.alreadySent, pkg.files));
    recordSend(hub, n, action, { name: job.name, mode: "local", folderId: "", forId: "", fromId: "" }, pkg);
    const local = readdirSync(pkg.folder).sort();
    hub.jobs.log(n, `Ready for the AI in Google Drive (${local.length} files in ${HANDOFF_DIR})`);
    hub.say(`#${n} ${job.name} is ready for the AI in Google Drive: "${driveLabel(pkg.folder)}" (${local.length} files; Google Drive uploads them in a minute or two). In your AI chat (Claude, ChatGPT or Antigravity), say what you want done on job ${n}.${sendWarning(pkg) ? ` ${sendWarning(pkg)}` : ""}`);
    return { folder: driveLabel(pkg.folder), files: local, skipped: pkg.skipped, warning: sendWarning(pkg) };
  }
  const d = drive(hub);
  const root = await d.findFolder(DRIVE_ROOT);
  if (!root) throw new Error(`Keystone can't see the "${DRIVE_ROOT}" folder in Google Drive. It has to be shared with ${hub.cfg.gmail.address} (Claude sets this up from the chat; ask it to share the folder again).`);
  const pkg = await handoffPackage(hub, n, { ...onlyNew(hub, n, action), action });
  const job = hub.jobs.get(n);
  writeFileSync(path.join(pkg.folder, "Request.md"), requestText(hub, n, action, note, `this job's "${FROM}" folder in Drive`, pkg.alreadySent, pkg.files));
  const name = `${n} ${job.name}`.replace(/[\\/:*?"<>|]/g, " ").trim();
  const folder = await d.ensureFolder(name, root.id);
  const forF = await d.ensureFolder(FOR, folder.id), fromF = await d.ensureFolder(FROM, folder.id);
  const local = readdirSync(pkg.folder).sort();
  // The Drive folder mirrors the package: old files that aren't in it any more are removed (where Keystone may).
  // (An addition or revision keeps last time's files there: the request points at them instead of sending them again.)
  if (!pkg.alreadySent.length) for (const f of await d.list(forF.id)) if (f.mimeType !== FOLDER && !local.includes(f.name)) await d.remove(f.id).catch(() => {});
  for (const f of local) await d.upload(forF.id, path.join(pkg.folder, f));
  recordSend(hub, n, action, { name: job.name, folderId: folder.id, forId: forF.id, fromId: fromF.id }, pkg);
  hub.jobs.log(n, `Sent to the AI through Google Drive (${local.length} files)`);
  hub.say(`#${n} ${job.name} is in Google Drive for the AI: "${DRIVE_ROOT} / ${name}" (${local.length} files). In your AI chat (Claude, ChatGPT or Antigravity), say what you want done on job ${n}.${sendWarning(pkg) ? ` ${sendWarning(pkg)}` : ""}`);
  return { folder: `${DRIVE_ROOT}/${name}`, files: local, skipped: pkg.skipped, warning: sendWarning(pkg) };
}

const safe = (name: string) => safeFileName(path.basename(name));
/** What replaces the estimate on the job. The carrier's copy, a supplement and the production hand-off sit beside it. */
const isEstimateDoc = (name: string) => /^estimate\.json$/i.test(name) || isCustomerDoc(name);

type Found = DriveFile & { local?: boolean };
/** Jobs being looked at, or with a "Claude finished" card open: never two at once for the same job. */
const busy = new Map<string, "looking" | "asking">();
const busyKey = (hub: Hub, n: number) => `${hub.cfg.stateDir}|${n}`;
/** True while this job's "Claude finished" card is waiting for an answer. */
export const driveCardOpen = (hub: Hub, n: number) => busy.get(busyKey(hub, n)) === "asking";

/** Reads the hand-off records again and changes just this job's (others may have been sent while a card waited). */
function updateJob(hub: Hub, n: number, fn: (t: Tracked) => void) {
  const s = load(hub);
  const t = (s.jobs[n] ??= { name: hub.jobs.get(n).name, mode: "local", folderId: "", forId: "", fromId: "", sentAt: "", pulled: {} });
  fn(t);
  save(hub, s);
}

/** The files in a job's own from-claude folder, by when they changed. */
function localResults(hub: Hub, n: number): Found[] {
  const dir = hub.jobs.path(n, FROM);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => RESULT_RX.test(f) && !f.startsWith(".")).map((f) => ({ id: f, name: f, mimeType: "", modifiedTime: statSync(path.join(dir, f)).mtime.toISOString(), local: true }));
}

/** Everything the AI has left for a job: in the job's own folder (synced) and, for one sent that way, in the hand-off folder. */
async function results(hub: Hub, n: number, t: Tracked | undefined): Promise<Found[]> {
  const local = t?.mode === "local" || jobsInDrive(hub) ? localResults(hub, n) : [];
  if (!t || t.mode === "local" || (jobsInDrive(hub) && !hub.drive?.connected())) return local;
  return [...local, ...(await drive(hub).list(t.fromId)).filter((f) => f.mimeType !== FOLDER && RESULT_RX.test(f.name))];
}

/** The first time every job's from-claude folder is watched: what's already sitting there isn't asked about (the button still brings it in). */
function startWatchingAll(hub: Hub, cutoff: number) {
  const s = load(hub);
  if (s.watchingAll) return;
  const old: string[] = [];
  for (const j of hub.jobs.active()) {
    const t = s.jobs[j.jobNumber];
    if (t && Date.parse(t.sentAt) >= cutoff) continue;
    const left = localResults(hub, j.jobNumber).filter((f) => t?.pulled[f.id] !== f.modifiedTime);
    if (!left.length) continue;
    const rec = (s.jobs[j.jobNumber] ??= { name: j.name, mode: "local", folderId: "", forId: "", fromId: "", sentAt: "", pulled: {} });
    rec.declined = { ...(rec.declined ?? {}), ...Object.fromEntries(left.map((f) => [f.id, f.modifiedTime])) };
    old.push(`#${j.jobNumber}`);
  }
  s.watchingAll = new Date().toISOString();
  save(hub, s);
  if (old.length) hub.say(`Files from the AI are already sitting in ${old.join(", ")}. Press "Get what the AI made" on the job if you want them.`);
}

/**
 * Brings what Claude left in Drive into the job's estimate folder. `n`: just that job, right away (and ask again
 * about files Hunter said no to before); otherwise every job sent in the last few weeks and, when the job folders
 * are in Drive, every open job (the AI may have been started without Keystone), once its files have stopped
 * changing. A job whose card is waiting holds up no other job: `onIn` is told about each job as soon as it's in.
 * Returns what came in.
 */
export async function pullFromDrive(hub: Hub, n?: number, o: { now?: number; onIn?: (r: { jobNumber: number; files: string[] }) => Promise<void> | void } = {}): Promise<{ jobNumber: number; files: string[] }[]> {
  const now = o.now ?? Date.now();
  const cutoff = now - WATCH_DAYS * 864e5;
  const everywhere = jobsInDrive(hub);
  if (n === undefined && everywhere) startWatchingAll(hub, cutoff);
  const recent = Object.entries(load(hub).jobs).filter(([, t]) => Date.parse(t.sentAt) >= cutoff).map(([k]) => Number(k));
  const jobs = n !== undefined ? [n] : [...new Set([...recent, ...(everywhere ? hub.jobs.active().map((j) => j.jobNumber) : [])])];
  const out: { jobNumber: number; files: string[] }[] = [];
  const waiting: Promise<void>[] = [];
  let failed: unknown;
  for (const job of jobs) {
    const key = busyKey(hub, job);
    // The button waits out a background look at the same job; a card that's already open isn't asked twice.
    while (n !== undefined && busy.get(key) === "looking") await new Promise((res) => setTimeout(res, 200));
    if (busy.has(key) || !hub.jobs.exists(job)) continue;
    busy.set(key, "looking");
    let card = false;
    try {
      const t = load(hub).jobs[job];
      if (!t && !everywhere) continue;
      const files = await results(hub, job, t);
      const fresh = files.filter((f) => t?.pulled[f.id] !== f.modifiedTime && (n !== undefined || t?.declined?.[f.id] !== f.modifiedTime));
      if (!fresh.length) continue;
      if (n === undefined && now - Math.max(...fresh.map((f) => Date.parse(f.modifiedTime) || 0)) < SETTLE_MS) continue; // still being saved
      const done = async (r: { jobNumber: number; files: string[] }) => { out.push(r); await o.onIn?.(r); };
      const dir = hub.jobs.path(job, "estimate");
      const replacing = existsSync(dir) && readdirSync(dir).some(isEstimateDoc) && fresh.some((f) => isEstimateDoc(f.name));
      // A supplement, the carrier's copy or a photo report saved over the one on the job: the old one is kept first.
      if (!replacing && fresh.some((f) => existsSync(path.join(dir, safe(f.name))))) {
        const snap = hub.jobs.snapshotEstimate(job);
        if (snap) hub.say(`Kept the earlier files for #${job} in ${snap}`);
      }
      if (!replacing) { await done(await bringIn(hub, job, fresh)); continue; }
      card = true;
      busy.set(key, "asking");
      // Not waited for here, so the other jobs are looked at meanwhile.
      waiting.push(askAndBringIn(hub, job, fresh).then((r) => (r ? done(r) : undefined)).catch((e) => { failed ??= e; if (n === undefined) hub.say(`Couldn't bring in Claude's files for #${job}: ${(e as Error).message}`); }).finally(() => { busy.delete(key); }));
    } catch (e) {
      if (n !== undefined) throw e;
    } finally {
      if (!card) busy.delete(key);
    }
  }
  await Promise.all(waiting);
  if (n !== undefined && failed) throw failed;
  return out;
}

/** What the skill finds WRONG in an estimate.json that's waiting to come in, before Hunter says yes to it. */
async function wrongWith(hub: Hub, job: number, fresh: Found[]): Promise<string[]> {
  const f = fresh.find((x) => /^estimate\.json$/i.test(x.name));
  if (!f) return [];
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hub-incoming-"));
  try {
    const file = path.join(tmp, "estimate.json");
    if (f.local) copyFileSync(path.join(hub.jobs.path(job, FROM), f.name), file);
    else await drive(hub).download(f.id, file);
    return (await hub.skill.checkEstimate(file))?.wrong ?? [];
  } catch { return []; } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function askAndBringIn(hub: Hub, job: number, fresh: Found[]): Promise<{ jobNumber: number; files: string[] } | null> {
  const dir = hub.jobs.path(job, "estimate");
  const isPdf = (f: string) => /\.pdf$/i.test(f) && isEstimateDoc(f);
  const half = fresh.some((f) => /^estimate\.json$/i.test(f.name)) && !fresh.some((f) => isPdf(f.name)) && readdirSync(dir).some(isPdf);
  const wrong = await wrongWith(hub, job, fresh);
  const { answer, typed } = await askCard(hub, `Claude finished #${job} ${hub.jobs.get(job).name}. Bring it into the job?`, [...fresh.map((f) => f.name), "", ...(half ? ["The new estimate.json came without its PDFs: the PDFs on the job would still show the old numbers.", ""] : []), ...(wrong.length ? ["Careful: this estimate has errors, so its documents can't be made from it until they're fixed:", ...wrong.slice(0, 5).map((w) => `- ${w}`), ...(wrong.length > 5 ? [`- and ${wrong.length - 5} more`] : []), "Choose No and tell your AI chat to fix them, or Yes to bring it in anyway.", ""] : []), "The estimate that's there now is kept in estimate/revisions."]);
  if (answer === "expired") return null; // nobody answered: it's asked again later
  if (answer === "no") {
    updateJob(hub, job, (t) => { t.declined = { ...(t.declined ?? {}), ...Object.fromEntries(fresh.map((f) => [f.id, f.modifiedTime])) }; });
    const said = `Left Claude's files for #${job} in Google Drive${typed ? ` (your typed answer, "${typed.slice(0, 80)}", wasn't a yes; tell your AI chat what to change)` : ""}. Press "Get what the AI made" on the job when you want them.`;
    hub.say(said);
    if (typed) hub.notice?.(said);
    return null;
  }
  // The folder as it is now: files the AI saved (or saved over) while the card waited come in with this yes.
  const t = load(hub).jobs[job];
  const shown = new Set(fresh.map((f) => f.id));
  const nowThere = (await results(hub, job, t)).filter((f) => t?.pulled[f.id] !== f.modifiedTime && (shown.has(f.id) || t?.declined?.[f.id] !== f.modifiedTime));
  if (!nowThere.length) return null;
  const snap = hub.jobs.snapshotEstimate(job);
  if (snap) hub.say(`Saved the previous estimate to ${snap}`);
  return bringIn(hub, job, nowThere);
}

async function bringIn(hub: Hub, job: number, fresh: Found[]): Promise<{ jobNumber: number; files: string[] }> {
  const dir = hub.jobs.path(job, "estimate");
  mkdirSync(dir, { recursive: true });
  const got: string[] = [];
  for (const f of fresh) {
    if (f.local) copyFileSync(path.join(hub.jobs.path(job, FROM), f.name), path.join(dir, safe(f.name)));
    else await drive(hub).download(f.id, path.join(dir, safe(f.name)));
    got.push(safe(f.name));
  }
  updateJob(hub, job, (t) => { for (const f of fresh) t.pulled[f.id] = f.modifiedTime; });
  hub.jobs.log(job, `From Claude (Google Drive): ${got.join(", ")}`);
  hub.say(`#${job} ${hub.jobs.get(job).name}: brought in from Claude: ${got.join(", ")}.`);
  return { jobNumber: job, files: got };
}

export { HANDOFF_DIR };
