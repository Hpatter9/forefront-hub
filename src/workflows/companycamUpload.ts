import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readJson, writeJson } from "../core/jsonFile.js";
import path from "node:path";
import type { Hub } from "../hub.js";

/**
 * Photos from the iPhone (taken by the room scanner as Hunter walks, or with "Add photos") reach the job folder as
 * photos/field/field-photo-*.jpg (Homebase Documents -> file sync). This sends each new one on to the job's
 * CompanyCam project, so nobody walks the house again with CompanyCam (Hunter asked for it to be automatic).
 *
 * CompanyCam's API takes no file, only a web address it fetches the photo from. So each photo is copied into a
 * "Keystone CompanyCam relay" folder in Keystone's Google Drive, given an anyone-with-the-link address, handed to
 * CompanyCam, and the copy is deleted once CompanyCam has processed it (checked on the next run; a day at most).
 * The copy is noted the moment it's uploaded, and deleted at once when CompanyCam doesn't take the photo. Only a photo
 * CompanyCam itself refuses is given up on (after 3 tries); an outage just waits for the next run.
 *
 * The same photo can turn up twice: Drive's "name (1).jpg" when the phone and the PC both put it there, or the phone
 * sending it again under a new room name. Each photo is known by the id in its name ("-id1a2b3c4d"), or without one
 * by its name less the " (1)" and by its content, and goes once per job.
 *
 * Only photos that arrive after this first ran are sent (older field photos stay as they are). COMPANYCAM_UPLOAD=off
 * turns it off.
 */
export const RELAY_FOLDER = "Keystone CompanyCam relay";
const MAX_PER_RUN = 60;
const MAX_TRIES = 3;
const DAY = 864e5;

interface State {
  since?: string;
  sent: Record<string, { photoId: string; at: string; /** What's in the photo (sha1), to know it again. */ sha?: string }>;
  /** `photoId` "" until CompanyCam has taken the photo. */
  relay: { fileId: string; photoId: string; at: string }[];
  /** How often CompanyCam refused a photo. (Files from before 2026-12-21 have `tries`, which counted outages too: let go.) */
  refused: Record<string, number>;
  /** Photos that didn't go last time without being refused: tried after the others, so they can't hold those up. */
  stuck: Record<string, string>;
  /** The day an outage was last mentioned. */
  troubleDay?: string;
  /** The day the relay folder was last checked for copies left behind. */
  sweptDay?: string;
  noProject: Record<string, string>;
}

const file = (hub: Hub) => path.join(hub.cfg.stateDir, "companycam-uploads.json");
function load(hub: Hub): State {
  const none: State = { sent: {}, relay: [], refused: {}, stuck: {}, noProject: {} };
  const { tries: _old, ...s } = readJson<Partial<State> & { tries?: unknown }>(file(hub), {});
  return { ...none, ...s };
}
function save(hub: Hub, s: State) {
  writeJson(file(hub), s, 2);
}

/** This job's field photos already in CompanyCam: file name -> CompanyCam photo id (so nothing shows the same picture twice). */
export function fieldPhotoIds(hub: Hub, n: number): Map<string, string> {
  return new Map(Object.entries(load(hub).sent).filter(([k]) => k.startsWith(`${n}/`)).map(([k, v]) => [k.slice(`${n}/`.length), v.photoId]));
}

/** A photo's name without Drive's " (1)" and without the phone's id for it. */
const bareName = (name: string) => name.replace(/( \(\d+\))+(?=\.jpe?g$)/i, "").replace(/-id[0-9a-f]{8}(?=\.jpe?g$)/i, "");
const photoId = (name: string) => name.replace(/( \(\d+\))+(?=\.jpe?g$)/i, "").match(/-id([0-9a-f]{8})\.jpe?g$/i)?.[1]?.toLowerCase() ?? "";
interface Known { id: string; name: string; sha: string }
/** The same photo: the same id; or, unless both have one, the same content or the same scan name (it has the second it
 *  was taken, the room and its number). */
function samePhoto(a: Known, b: Known): boolean {
  if (a.id && b.id) return a.id === b.id;
  return (!!a.sha && a.sha === b.sha) || (a.name === b.name && a.name.startsWith("field-photo-scan-"));
}
const shaOf = (p: string) => { try { return createHash("sha1").update(readFileSync(p)).digest("hex"); } catch { return ""; } };
/** CompanyCam looked at the photo and said no (not an outage, a sign-in problem or too many requests). */
const refusal = (message: string) => { const n = Number(message.match(/^CompanyCam add photo: (\d{3})\b/)?.[1]); return n >= 400 && n < 500 && ![401, 403, 408, 429].includes(n); };

/** "field-photo-scan-3249-1765862400-Main-Bedroom-3.jpg" -> the time it was taken and "Main Bedroom". */
export function scanPhotoInfo(name: string): { capturedAt?: number; room?: string; scan: boolean; important?: boolean } {
  const m = bareName(name).match(/^field-photo-scan-\d+-(\d{9,11})-(.*?)(?:-\d+)?\.jpe?g$/i);
  if (!m) return { scan: false };
  // "-IMPORTANT" after the room: he tapped the screen on something that matters (the photo has a red ring on it).
  const important = /-IMPORTANT$/.test(m[2]);
  const room = m[2].replace(/-IMPORTANT$/, "").replace(/-+/g, " ").trim();
  return { scan: true, capturedAt: Number(m[1]), room: room || undefined, ...(important ? { important } : {}) };
}

export interface CompanyCamUploadResult { sent: number; jobs: string[]; failed: string[]; waiting: string[]; cleaned: number }

let running = false;
export async function sendFieldPhotos(hub: Hub, o: { now?: number } = {}): Promise<CompanyCamUploadResult> {
  const out: CompanyCamUploadResult = { sent: 0, jobs: [], failed: [], waiting: [], cleaned: 0 };
  if (running || /^(off|no|false|0)$/i.test(process.env.COMPANYCAM_UPLOAD ?? "")) return out;
  const cc = hub.photos, drive = hub.drive;
  if (!cc.addPhoto || !drive?.publicLink || !drive.connected()) return out;
  running = true;
  const removeCopy = async (id: string) => {
    try { await drive.remove(id); return true; } catch (e) { return /not ?found|\b404\b/i.test((e as Error).message); }
  };
  /** Copies older runs left in the relay folder without noting them: anything there over a day old that isn't in use. */
  const removeStrays = async (s: State, now: number) => {
    const day = new Date(now).toISOString().slice(0, 10);
    if (s.sweptDay === day) return;
    try {
      const folder = (await drive.findFolder(RELAY_FOLDER)) ?? (await drive.findFolder(RELAY_FOLDER, "root"));
      if (folder) for (const f of await drive.list(folder.id)) {
        if (/^\d+-field-photo-/.test(f.name) && !s.relay.some((r) => r.fileId === f.id) && now - Date.parse(f.modifiedTime) > DAY) await removeCopy(f.id);
      }
      s.sweptDay = day;
    } catch { /* tomorrow */ }
  };
  try {
    const now = o.now ?? Date.now();
    const s = load(hub);
    if (!s.since) { s.since = new Date(now).toISOString(); save(hub, s); return out; }
    const since = Date.parse(s.since);

    // Relay copies CompanyCam has finished with (or a day old) are deleted.
    const keep: State["relay"] = [];
    for (const r of s.relay) {
      let done = now - Date.parse(r.at) > DAY;
      if (!done && now - Date.parse(r.at) > 5 * 60e3) done = !r.photoId || ((await cc.photoReady?.(r.photoId).catch(() => false)) ?? true);
      if (done && (await removeCopy(r.fileId))) out.cleaned++; else keep.push(r); // not deleted: tried again next time
    }
    s.relay = keep;
    await removeStrays(s, now);

    let relayId: string | undefined;
    let trouble = "";
    let budget = MAX_PER_RUN;
    for (const j of hub.jobs.active()) {
      const dir = hub.jobs.path(j.jobNumber, "photos", "field");
      if (!existsSync(dir)) continue;
      const fresh = readdirSync(dir)
        .filter((n) => /^field-photo-.*\.jpe?g$/i.test(n))
        .map((n) => ({ n, key: `${j.jobNumber}/${n}`, p: path.join(dir, n), mtime: statSync(path.join(dir, n)).mtimeMs }))
        .filter((f) => !s.sent[f.key] && (s.refused[f.key] ?? 0) < MAX_TRIES && f.mtime >= since)
        .sort((a, b) => (s.stuck[a.key] ?? "").localeCompare(s.stuck[b.key] ?? "") || a.n.localeCompare(b.n));
      if (!fresh.length) continue;
      const label = j.name || `#${j.jobNumber}`;
      if (!j.companycamProjectId) {
        const sig = String(fresh.length);
        if (s.noProject[j.jobNumber] !== sig) { out.waiting.push(`#${j.jobNumber} (${fresh.length})`); s.noProject[j.jobNumber] = sig; }
        continue;
      }
      delete s.noProject[j.jobNumber];
      let sentHere = 0, inARow = 0;
      // What has already gone to this job's project. (Photos sent before their content was noted are read once now.)
      const known: Known[] = [];
      for (const [key, x] of Object.entries(s.sent)) {
        if (!key.startsWith(`${j.jobNumber}/`)) continue;
        const n = key.slice(key.indexOf("/") + 1);
        x.sha ??= shaOf(path.join(dir, n));
        known.push({ id: photoId(n), name: bareName(n), sha: x.sha });
      }
      for (const f of fresh) {
        if (budget <= 0 || inARow >= 3) break;
        const me: Known = { id: photoId(f.n), name: bareName(f.n), sha: shaOf(f.p) };
        if (known.some((k) => samePhoto(k, me))) { s.sent[f.key] = { photoId: "", at: new Date(now).toISOString(), sha: me.sha }; continue; }
        budget--;
        let copy: State["relay"][number] | undefined;
        try {
          relayId ??= (await drive.findFolder(RELAY_FOLDER))?.id ?? (await drive.ensureFolder(RELAY_FOLDER, "root")).id;
          const up = await drive.upload(relayId, f.p, `${j.jobNumber}-${f.n}`);
          copy = { fileId: up.id, photoId: "", at: new Date(now).toISOString() };
          s.relay.push(copy);
          save(hub, s);
          const uri = await drive.publicLink(up.id);
          const info = scanPhotoInfo(f.n);
          const { id } = await cc.addPhoto(j.companycamProjectId, {
            uri,
            capturedAt: info.capturedAt ?? Math.round(f.mtime / 1000),
            description: info.scan ? `${info.important ? "IMPORTANT (see the red ring). " : ""}${info.room ? `${info.room}, ` : ""}taken by the Keystone room scanner` : "From the Keystone phone app",
            tags: info.scan ? ["Keystone", "Room scan", ...(info.important ? ["Important"] : [])] : ["Keystone"],
          });
          copy.photoId = id;
          s.sent[f.key] = { photoId: id, at: new Date(now).toISOString(), sha: me.sha };
          known.push(me);
          delete s.refused[f.key];
          delete s.stuck[f.key];
          inARow = 0;
          sentHere++;
        } catch (e) {
          // The copy anyone with the link can open doesn't stay behind.
          if (copy && (await removeCopy(copy.fileId))) s.relay = s.relay.filter((r) => r !== copy);
          const why = (e as Error).message;
          if (refusal(why)) {
            s.refused[f.key] = (s.refused[f.key] ?? 0) + 1;
            if (s.refused[f.key] >= MAX_TRIES) out.failed.push(`${label}: ${f.n} (${why.slice(0, 120)})`);
          } else { trouble = why; inARow++; s.stuck[f.key] = new Date(now).toISOString(); }
        }
        save(hub, s);
      }
      if (sentHere) {
        out.sent += sentHere;
        out.jobs.push(`${label} (${sentHere})`);
        hub.jobs.log(j.jobNumber, `To CompanyCam: ${sentHere} photo${sentHere === 1 ? "" : "s"} from the phone`);
      }
    }
    save(hub, s);
    if (out.sent) hub.say(`Sent ${out.sent} photo${out.sent === 1 ? "" : "s"} from the phone to CompanyCam: ${out.jobs.join(", ")}.`);
    if (out.failed.length) hub.say(`CompanyCam wouldn't take ${out.failed.length} photo${out.failed.length === 1 ? "" : "s"} (tried 3 times): ${out.failed.slice(0, 3).join("; ")}. Tell Claude.`);
    const today = new Date(now).toISOString().slice(0, 10);
    if (trouble && s.troubleDay !== today) {
      s.troubleDay = today;
      save(hub, s);
      hub.say(`Some phone photos couldn't go to CompanyCam just now (${trouble.slice(0, 120)}). Keystone keeps trying after each sync.`);
    }
    if (out.waiting.length) hub.say(`Phone photos waiting for a CompanyCam project: ${out.waiting.join(", ")}. Link the job to its CompanyCam project ("Wrong CompanyCam?" on the job page) and they'll go.`);
    return out;
  } finally {
    running = false;
  }
}
