import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { asLater, confirmOrReply } from "../core/approval.js";
import type { Job } from "../core/job.js";
import { jobLabels } from "../core/jobLabel.js";
import type { Hub } from "../hub.js";
import { jobsInList } from "./jobPick.js";

/**
 * Every reconstruction job has Hunter as the Estimator and Shannon (HANDOFF_PM_NAME) as the PM (Hunter's rule).
 * After each sync Keystone lists the open jobs whose Homebase team says otherwise on ONE card (To review); on Yes it
 * sets both in Homebase, job by job, and says which ones Homebase refused. Jobs he
 * skipped or said No to aren't offered again until their team changes in Homebase; a card nobody answered is. The Dashboard's "Set the team" button asks at once.
 */
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export function teamTarget(hub: Hub) { return { estimator: hub.cfg.homebase.me, projectManager: hub.cfg.handoff.pmName }; }

export interface TeamChange { jobNumber: number; name: string; changes: Partial<Record<"estimator" | "projectManager", { from: string; to: string }>> }

export function teamChanges(hub: Hub, jobs: Job[] = hub.jobs.active()): TeamChange[] {
  const t = teamTarget(hub);
  const out: TeamChange[] = [];
  for (const j of jobs) {
    if (j.closedSince) continue;
    const c: TeamChange["changes"] = {};
    if (!same(j.team?.estimator ?? "", t.estimator)) c.estimator = { from: j.team?.estimator ?? "", to: t.estimator };
    if (!same(j.team?.projectManager ?? "", t.projectManager)) c.projectManager = { from: j.team?.projectManager ?? "", to: t.projectManager };
    if (Object.keys(c).length) out.push({ jobNumber: j.jobNumber, name: j.name, changes: c });
  }
  return out.sort((a, b) => b.jobNumber - a.jobNumber);
}

const stateFile = (hub: Hub) => path.join(hub.cfg.stateDir, "team-fix.json");
const sig = (list: TeamChange[]) => list.map((c) => `${c.jobNumber}:${Object.entries(c.changes).map(([k, v]) => `${k}=${v!.from}`).join(",")}`).join("|");

let running = false;
/** Asks once (one card) and writes the team on every job that needs it. `ask: "now"` pops the card up at once. */
export async function fixTeams(hub: Hub, o: { now?: boolean } = {}): Promise<{ changed: number; refused: string[]; asked: boolean }> {
  if (running || !hub.homebase.updateFields) return { changed: 0, refused: [], asked: false };
  let list = teamChanges(hub);
  if (!list.length) return { changed: 0, refused: [], asked: false };
  let state: { declined?: string; /** Jobs left as they are: number -> the team they had then. */ skipped?: Record<string, string> } = {};
  try { state = existsSync(stateFile(hub)) ? JSON.parse(readFileSync(stateFile(hub), "utf8")) : {}; } catch { /* fresh */ }
  if (!o.now && state.declined === sig(list)) return { changed: 0, refused: [], asked: false };
  if (!o.now) list = list.filter((c) => state.skipped?.[c.jobNumber] !== sig([c]));
  if (!list.length) return { changed: 0, refused: [], asked: false };
  running = true;
  try {
    const t = teamTarget(hub);
    const who = (v: string) => v || "blank";
    const lines = list.slice(0, 40).map((c) => `#${c.jobNumber} ${c.name}: ${[c.changes.estimator ? `Estimator ${who(c.changes.estimator.from)} → ${t.estimator}` : "", c.changes.projectManager ? `PM ${who(c.changes.projectManager.from)} → ${t.projectManager}` : ""].filter(Boolean).join("; ")}`);
    if (list.length > 40) lines.push(`...and ${list.length - 40} more`);
    lines.push("", `To leave a job as it is, type "skip" and its name (e.g. "skip ${list[0].name}").`);
    const leave = (left: TeamChange[]) => {
      if (!left.length) return;
      mkdirSync(path.dirname(stateFile(hub)), { recursive: true });
      writeFileSync(stateFile(hub), JSON.stringify({ ...state, skipped: { ...state.skipped, ...Object.fromEntries(left.map((c) => [c.jobNumber, sig([c])])) } }));
    };
    const labels = jobLabels(hub.jobs.active().map((j) => ({ jobNumber: j.jobNumber, name: j.name, address: j.address, company: j.customer.company })));
    const names = list.map((c) => ({ n: c.jobNumber, name: c.name, label: labels.get(c.jobNumber) }));
    const skip = new Set<number>();
    let note = "";
    for (let tries = 0; ; tries++) {
      const ask = () => confirmOrReply(hub.approver, `Set ${t.estimator} as Estimator and ${t.projectManager} as PM on ${list.length} Homebase job${list.length === 1 ? "" : "s"}?`, note ? [...lines, note] : lines);
      const ans = o.now ? await ask() : await asLater(ask);
      if (ans.expired) return { changed: 0, refused: [], asked: true };
      if (ans.yes || /^(?:yes|yep|yeah|ok|okay|sure)[.!]?$/i.test(ans.reply?.trim() ?? "")) break;
      if (!ans.reply || /^(no|nope|none|no thanks?)[.!]?$/i.test(ans.reply.trim())) { leave(list); return { changed: 0, refused: [], asked: true }; }
      const named = ans.reply.match(/^(?:yes|ok|okay|sure)?[\s,.]*(?:but\s+)?skip\s+([\s\S]+)$/i);
      const r = named ? jobsInList(names, named[1]) : { picked: [], problems: ["your answer has to be Yes, No, or \"skip\" and the job names"] };
      if (r.picked.length && !r.problems.length) { for (const p of r.picked) skip.add(p.n); break; }
      // Not understood: nothing is written, and the same card comes back saying so (a couple of times at most).
      note = `Nothing was changed: ${r.problems.join("; ") || "no job named"}.`;
      if (tries >= 2) { hub.say(note); return { changed: 0, refused: [], asked: true }; }
    }
    leave(list.filter((c) => skip.has(c.jobNumber)));
    // The card can wait days: only what's still the way it showed gets written.
    const still = new Map(teamChanges(hub).map((c) => [c.jobNumber, sig([c])]));
    let changed = 0;
    const refused: string[] = [];
    for (const c of list.filter((x) => !skip.has(x.jobNumber) && still.get(x.jobNumber) === sig([x]))) {
      const body = Object.fromEntries(Object.entries(c.changes).map(([k, v]) => [k, v!.to]));
      try {
        const r = await hub.homebase.updateFields!(c.jobNumber, body);
        const bad = Object.entries(r).filter(([, x]) => x && x.ok === false);
        for (const [k, x] of bad) refused.push(`#${c.jobNumber} ${k === "projectManager" ? "PM" : "Estimator"} (${x.message ?? x.code ?? "refused"})`);
        const okKeys = Object.keys(body).filter((k) => !bad.some(([b]) => b === k));
        if (okKeys.length && hub.jobs.exists(c.jobNumber)) {
          const j = hub.jobs.get(c.jobNumber);
          hub.jobs.upsert(c.jobNumber, { team: { ...j.team, ...Object.fromEntries(okKeys.map((k) => [k, body[k]])) } });
          hub.jobs.log(c.jobNumber, `Homebase team set: ${okKeys.map((k) => `${k === "projectManager" ? "PM" : "Estimator"} ${body[k]}`).join(", ")}`);
          changed++;
        }
      } catch (e) {
        refused.push(`#${c.jobNumber} (${(e as Error).message.slice(0, 120)})`);
      }
    }
    hub.say(`Homebase team set on ${changed} job${changed === 1 ? "" : "s"} (${t.estimator} estimator, ${t.projectManager} PM).${refused.length ? ` Homebase refused: ${refused.slice(0, 8).join("; ")}${refused.length > 8 ? "…" : ""}` : ""}`);
    return { changed, refused, asked: true };
  } finally {
    running = false;
  }
}
