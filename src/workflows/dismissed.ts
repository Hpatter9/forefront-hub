import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hub } from "../hub.js";
import type { Reminder } from "./reminders.js";

/**
 * Things Hunter took off the dashboard with its ✕: each item's key (kind, job and what it says) is kept, so it stays
 * off the dashboard and the brief. A new email, a new stage or anything that changes what the item says makes a new
 * key, so real news still shows. A reply's key also has the message's time: the next email in the same conversation
 * has the same subject but is news. Keys older than 60 days are let go.
 */
type Item = Pick<Reminder, "kind" | "jobNumber" | "title" | "at">;
const baseKey = (r: Item) => `${r.kind}:${r.jobNumber}:${r.title}`;
export const itemKey = (r: Item) => (r.kind === "reply" && r.at ? `${baseKey(r)}|${r.at}` : baseKey(r));

const file = (hub: Hub) => path.join(hub.cfg.stateDir, "dismissed.json");
export function dismissed(hub: Hub): Record<string, string> {
  try { return existsSync(file(hub)) ? JSON.parse(readFileSync(file(hub), "utf8")) : {}; } catch { return {}; }
}
export function dismiss(hub: Hub, key: string, undo = false): void {
  const d = dismissed(hub);
  if (undo) delete d[key]; else d[key] = new Date().toISOString();
  const cut = Date.now() - 60 * 864e5;
  for (const [k, at] of Object.entries(d)) if (Date.parse(at) < cut) delete d[k];
  mkdirSync(path.dirname(file(hub)), { recursive: true });
  writeFileSync(file(hub), JSON.stringify(d, null, 1));
}
export function notDismissed<T extends Item>(hub: Hub, list: T[]): T[] {
  const d = dismissed(hub);
  return list.filter((r) => {
    if (d[itemKey(r)]) return false;
    // A reply taken off before its key had a time: what had come in by then stays off.
    const old = r.kind === "reply" ? d[baseKey(r)] : undefined;
    return !(old && (!r.at || Date.parse(r.at) <= Date.parse(old)));
  });
}
/** The newest email he took off a job's list with ✕ (its time), for the phone: emails up to then stay off there too. */
export function repliesGoneAt(gone: Record<string, string>, jobNumber: number): string {
  let out = "";
  for (const [k, at] of Object.entries(gone)) {
    if (!k.startsWith(`reply:${jobNumber}:`) || k.startsWith(`reply:${jobNumber}:Text: `)) continue;
    const t = k.match(/\|(\d{4}-\d\d-\d\dT[^|]*)$/)?.[1] ?? at;
    if (!out || Date.parse(t) > Date.parse(out)) out = t;
  }
  return out;
}
