import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hub } from "../hub.js";
import type { Reminder } from "./reminders.js";

/**
 * Things Hunter took off the dashboard with its ✕: each item's key (kind, job and what it says) is kept, so it stays
 * off the dashboard and the brief. A new email, a new stage or anything that changes what the item says makes a new
 * key, so real news still shows. Keys older than 60 days are let go.
 */
export const itemKey = (r: Pick<Reminder, "kind" | "jobNumber" | "title">) => `${r.kind}:${r.jobNumber}:${r.title}`;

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
export function notDismissed<T extends Pick<Reminder, "kind" | "jobNumber" | "title">>(hub: Hub, list: T[]): T[] {
  const d = dismissed(hub);
  return list.filter((r) => !d[itemKey(r)]);
}
