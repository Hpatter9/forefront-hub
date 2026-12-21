import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
 * Only photos that arrive after this first ran are sent (older field photos stay as they are). COMPANYCAM_UPLOAD=off
 * turns it off.
 */
export const RELAY_FOLDER = "Keystone CompanyCam relay";
const MAX_PER_RUN = 60;
const MAX_TRIES = 3;
const DAY = 864e5;

interface State {
  since?: string;
  sent: Record<string, { photoId: string; at: string }>;
  relay: { fileId: string; photoId: string; at: string }[];
  tries: Record<string, number>;
  noProject: Record<string, string>;
}

const file = (hub: Hub) => path.join(hub.cfg.stateDir, "companycam-uploads.json");
function load(hub: Hub): State {
  try { return { sent: {}, relay: [], tries: {}, noProject: {}, ...JSON.parse(readFileSync(file(hub), "utf8")) }; } catch { return { sent: {}, relay: [], tries: {}, noProject: {} }; }
}
function save(hub: Hub, s: State) {
  mkdirSync(path.dirname(file(hub)), { recursive: true });
  writeFileSync(file(hub), JSON.stringify(s, null, 2));
}

/** This job's field photos already in CompanyCam: file name -> CompanyCam photo id (so nothing shows the same picture twice). */
export function fieldPhotoIds(hub: Hub, n: number): Map<string, string> {
  return new Map(Object.entries(load(hub).sent).filter(([k]) => k.startsWith(`${n}/`)).map(([k, v]) => [k.slice(`${n}/`.length), v.photoId]));
}

/** "field-photo-scan-3249-1765862400-Main-Bedroom-3.jpg" -> the time it was taken and "Main Bedroom". */
export function scanPhotoInfo(name: string): { capturedAt?: number; room?: string; scan: boolean; important?: boolean } {
  const m = name.match(/^field-photo-scan-\d+-(\d{9,11})-(.*?)(?:-\d+)?\.jpe?g$/i);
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
  try {
    const now = o.now ?? Date.now();
    const s = load(hub);
    if (!s.since) { s.since = new Date(now).toISOString(); save(hub, s); return out; }
    const since = Date.parse(s.since);

    // Relay copies CompanyCam has finished with (or a day old) are deleted.
    const keep: State["relay"] = [];
    for (const r of s.relay) {
      let done = now - Date.parse(r.at) > DAY;
      if (!done && now - Date.parse(r.at) > 5 * 60e3) done = await cc.photoReady?.(r.photoId).catch(() => false) ?? true;
      if (done) { await drive.remove(r.fileId).catch(() => {}); out.cleaned++; } else keep.push(r);
    }
    s.relay = keep;

    let relayId: string | undefined;
    let budget = MAX_PER_RUN;
    for (const j of hub.jobs.active()) {
      const dir = hub.jobs.path(j.jobNumber, "photos", "field");
      if (!existsSync(dir)) continue;
      const fresh = readdirSync(dir)
        .filter((n) => /^field-photo-.*\.jpe?g$/i.test(n))
        .map((n) => ({ n, key: `${j.jobNumber}/${n}`, p: path.join(dir, n), mtime: statSync(path.join(dir, n)).mtimeMs }))
        .filter((f) => !s.sent[f.key] && (s.tries[f.key] ?? 0) < MAX_TRIES && f.mtime >= since)
        .sort((a, b) => a.n.localeCompare(b.n));
      if (!fresh.length) continue;
      const label = j.name || `#${j.jobNumber}`;
      if (!j.companycamProjectId) {
        const sig = String(fresh.length);
        if (s.noProject[j.jobNumber] !== sig) { out.waiting.push(`#${j.jobNumber} (${fresh.length})`); s.noProject[j.jobNumber] = sig; }
        continue;
      }
      delete s.noProject[j.jobNumber];
      let sentHere = 0;
      for (const f of fresh) {
        if (budget-- <= 0) break;
        try {
          relayId ??= (await drive.findFolder(RELAY_FOLDER))?.id ?? (await drive.ensureFolder(RELAY_FOLDER, "root")).id;
          const up = await drive.upload(relayId, f.p, `${j.jobNumber}-${f.n}`);
          const uri = await drive.publicLink(up.id);
          const info = scanPhotoInfo(f.n);
          const { id } = await cc.addPhoto(j.companycamProjectId, {
            uri,
            capturedAt: info.capturedAt ?? Math.round(f.mtime / 1000),
            description: info.scan ? `${info.important ? "IMPORTANT (see the red ring). " : ""}${info.room ? `${info.room}, ` : ""}taken by the Keystone room scanner` : "From the Keystone phone app",
            tags: info.scan ? ["Keystone", "Room scan", ...(info.important ? ["Important"] : [])] : ["Keystone"],
          });
          s.sent[f.key] = { photoId: id, at: new Date(now).toISOString() };
          s.relay.push({ fileId: up.id, photoId: id, at: new Date(now).toISOString() });
          delete s.tries[f.key];
          sentHere++;
        } catch (e) {
          s.tries[f.key] = (s.tries[f.key] ?? 0) + 1;
          if (s.tries[f.key] >= MAX_TRIES) out.failed.push(`${label}: ${f.n} (${(e as Error).message.slice(0, 120)})`);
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
    if (out.waiting.length) hub.say(`Phone photos waiting for a CompanyCam project: ${out.waiting.join(", ")}. Link the job to its CompanyCam project ("Wrong CompanyCam?" on the job page) and they'll go.`);
    return out;
  } finally {
    running = false;
  }
}
