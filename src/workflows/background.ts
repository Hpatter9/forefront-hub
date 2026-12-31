import { syncTexts } from "./texts.js";
import type { Hub } from "../hub.js";
import { syncFiles } from "./files.js";
import { pullJob } from "./pull.js";
import { retired } from "../core/job.js";
import { pulse } from "./reminders.js";
import { sync } from "./sync.js";

export interface SyncAllResult {
  at: string;
  jobs: number;
  newFolders: number[];
  newFiles: { jobNumber: number; files: string[] }[];
  readyToLog: number[];
  needsUpload: { jobNumber: number; files: string[] }[];
  errors: { jobNumber: number; error: string }[];
}

const DAY = 864e5;

/**
 * Keeps a folder for each open reconstruction job up to date: Homebase facts into job.json, Homebase files into the
 * folder, and which send-off drafts have gone out. Read-only toward Homebase and Gmail; it never writes to either.
 * CompanyCam / DocuSketch look-ups for a job run at most once a day.
 */
export async function syncAll(hub: Hub, opts: { mine?: boolean; concurrency?: number } = {}): Promise<SyncAllResult> {
  const out: SyncAllResult = { at: new Date().toISOString(), jobs: 0, newFolders: [], newFiles: [], readyToLog: [], needsUpload: [], errors: [] };
  // Hunter is the only estimator, so every open recon job is his (pass mine: true to narrow it).
  const jobs = await hub.homebase.listJobs({ openOnly: true, mine: opts.mine ? hub.cfg.homebase.me : undefined });
  const wanted = new Set(jobs.map((j) => j.jobNumber));
  // Also keep any job you set up by hand, even if it isn't "mine" in Homebase. A local job Homebase no longer lists
  // as open is stamped closed; 30 days after that it's retired: no more syncing, and it leaves the brief and lists.
  const now = new Date().toISOString();
  for (const j of hub.jobs.list()) {
    try {
      if (wanted.has(j.jobNumber)) { if (j.closedSince) hub.jobs.upsert(j.jobNumber, { closedSince: "" }); continue; }
      if (!j.closedSince) hub.jobs.upsert(j.jobNumber, { closedSince: now });
      if (!retired(hub.jobs.get(j.jobNumber))) wanted.add(j.jobNumber);
    } catch (e) {
      out.errors.push({ jobNumber: j.jobNumber, error: (e as Error).message }); // one job's file never stops the sync
    }
  }
  out.jobs = wanted.size;

  const queue = [...wanted];
  const worker = async () => {
    for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
      try {
        const fresh = !hub.jobs.exists(n);
        const prior = fresh ? undefined : hub.jobs.get(n);
        const lookups = fresh || !prior!.lookupsAt || Date.now() - Date.parse(prior!.lookupsAt) > DAY;
        await pullJob(hub, n, { quiet: true, lookups });
        if (fresh) out.newFolders.push(n);
        const f = await syncFiles(hub, n);
        if (f.downloaded.length) out.newFiles.push({ jobNumber: n, files: f.downloaded });
        if (f.toUpload.length) out.needsUpload.push({ jobNumber: n, files: f.toUpload.map((x) => x.name) });
        const s = await sync(hub, n, { checkOnly: true });
        if (s.some((r) => r.note?.startsWith("sent; ready"))) out.readyToLog.push(n);
        const pl = await pulse(hub, hub.jobs.get(n));
        hub.jobs.upsert(n, { syncedAt: new Date().toISOString(), pulse: pl });
        // Homebase didn't name an adjuster but the emails make it clear: keep it in the job folder (not Homebase).
        const jj = hub.jobs.get(n);
        if (pl.adjusterGuess && !jj.adjuster.email) {
          hub.jobs.upsert(n, { adjuster: { name: pl.adjusterGuess.name, email: pl.adjusterGuess.email, phone: jj.adjuster.phone }, insurance: jj.insurance === "unknown" ? "claim" : jj.insurance });
          hub.jobs.log(n, `Adjuster from the job's emails: ${pl.adjusterGuess.name || pl.adjusterGuess.email} <${pl.adjusterGuess.email}> (${pl.adjusterGuess.why})`);
        }
      } catch (e) {
        out.errors.push({ jobNumber: n, error: (e as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
  // The calendar (walks done or booked) and whether each waiting email really needs an answer.
  try { await (await import("./calendarJobs.js")).readCalendar(hub); } catch (e) { out.errors.push({ jobNumber: 0, error: `Calendar: ${(e as Error).message}` }); }
  try {
    const gone = await (await import("./generated.js")).clearOldDrafts(hub);
    if (gone.length) hub.say(`Removed ${gone.length} draft${gone.length === 1 ? "" : "s"} Keystone wrote that sat unsent 10+ days: ${gone.map((g) => g.subject).slice(0, 5).join("; ")}${gone.length > 5 ? "…" : ""}`);
  } catch (e) { out.errors.push({ jobNumber: 0, error: `Old drafts: ${(e as Error).message}` }); }
  // Every recon job: Hunter as Estimator, Shannon as PM (one card in To review for the ones that differ; not awaited).
  void import("./teamFix.js").then((m) => m.fixTeams(hub)).catch(() => {});
  // Homebase's proposal amount kept to the newest estimate on Homebase or sent (cards wait in To review; not awaited).
  void import("./proposalRefresh.js").then((m) => m.refreshProposals(hub)).catch(() => {});
  // Photos from the iPhone (the room scanner's and "Add photos") sent on to the job's CompanyCam project (not awaited).
  void import("./companycamUpload.js").then((m) => m.sendFieldPhotos(hub)).catch(() => {});
  // Prices: a new Xactimate rate sheet in Downloads is offered (To review); the price history is rebuilt monthly.
  try {
    const up = await import("./priceUpkeep.js");
    void up.offerRateSheets(hub).catch(() => {});
    const r = await up.refreshPriceHistory(hub);
    if (r) hub.say(r.split("\n").slice(-2).join(" "));
    void up.correctFromNewerEstimates(hub).then((x) => { if (x) hub.say(x.split("\n").slice(-1)[0]); }).catch(() => {});
  } catch (e) { out.errors.push({ jobNumber: 0, error: `Prices: ${(e as Error).message}` }); }
  try { await (await import("./replyCheck.js")).checkReplies(hub); } catch (e) { out.errors.push({ jobNumber: 0, error: `Reply check: ${(e as Error).message}` }); }
  // Job cards for the phone and Claude (Drive is the shared place), and anything the phone saved into the folders.
  try {
    const { readPhoneInbox, writeJobCards } = await import("./jobCards.js");
    readPhoneInbox(hub);
    writeJobCards(hub);
  } catch (e) {
    out.errors.push({ jobNumber: 0, error: `Job cards: ${(e as Error).message}` });
  }
  // Texts from the iPhone backup, when that's turned on: filed to their jobs after the jobs are fresh.
  if (hub.texts.kind !== "off") await syncTexts(hub).catch((e) => out.errors.push({ jobNumber: 0, error: `Texts: ${(e as Error).message}` }));
  // Door and lockbox codes in new texts, offered for Homebase on one card (waits in To review; not awaited).
  if (hub.texts.kind !== "off") void import("./textCodes.js").then((m) => m.offerTextCodes(hub)).catch((e) => hub.say(`Codes in texts: ${(e as Error).message}`));
  return out;
}
