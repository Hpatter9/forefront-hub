import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { savedNotes } from "./pull.js";

/**
 * Covering for the project manager (Shannon) while she's out. A switch Hunter turns on and off on the dashboard
 * (kept in <data>/covering.json). While it's on:
 *  - the dashboard lists her jobs (past his own stages, with her as PM in Homebase or no PM named): who's waiting on a reply,
 *    the last contact, the newest team note;
 *  - the task check and the tasks made from emails treat her production work as his for now (not "not yours");
 *  - the brief keeps her jobs' follow-ups instead of leaving them out as someone else's stage.
 * It never writes to Homebase or sends anything by itself.
 */
export interface Covering {
  on: boolean;
  pm: string;
  since: string;
}

const file = (hub: Hub) => path.join(hub.cfg.stateDir, "covering.json");

export function covering(hub: Hub): Covering {
  const pm = hub.cfg.handoff.pmName || "Shannon Hoag";
  try {
    if (existsSync(file(hub))) return { pm, since: "", ...JSON.parse(readFileSync(file(hub), "utf8")) };
  } catch {
    /* off */
  }
  return { on: false, pm, since: "" };
}

export function setCovering(hub: Hub, on: boolean): Covering {
  const c: Covering = { on, pm: covering(hub).pm, since: on ? new Date().toISOString() : "" };
  mkdirSync(path.dirname(file(hub)), { recursive: true });
  writeFileSync(file(hub), JSON.stringify(c, null, 1));
  return c;
}

const PRODUCTION = new Set(["Job Won", "Waitlist", "WA/Contract Sent", "Job Prep", "Ordering Materials", "Materials Stand-by", "Scheduling", "Work In Progress", "On-Hold", "Punch List", "Final Walkthrough"]);

/** Hunter's own stages: every open recon job names her as PM, but until it's won (or in a supplement) the work is his. */
const HUNTERS = new Set(["Qualify", "Lead", "FDA", "Scope Walk", "Adjustment", "Estimating", "Proposal Review", "Proposal Submitted", "Supplement"]);

/** Is this job the PM's? It's past Hunter's stages and Homebase names them as PM, or it's won and no PM is named. */
export function isPmJob(j: Job, pm: string): boolean {
  if (HUNTERS.has(j.stage)) return false;
  const named = (j.team?.projectManager || "").toLowerCase();
  const first = pm.toLowerCase().split(/\s+/)[0];
  if (named) return named === pm.toLowerCase() || (!!first && named.split(/\s+/)[0] === first);
  return PRODUCTION.has(j.stage);
}

export interface CoverJob {
  jobNumber: number;
  name: string;
  stage: string;
  stageSince: string;
  waiting: { from: string; subject: string; at: string; threadId: string } | null;
  lastTouchAt: string;
  lastTouch: string;
  latestNote: string;
}

/** Her open jobs, the ones with someone waiting on a reply first, then the quietest. */
export function coveringJobs(hub: Hub): CoverJob[] {
  const c = covering(hub);
  return hub.jobs
    .active()
    .filter((j) => isPmJob(j, c.pm) && !["Payment Received", "Closed Lost"].includes(j.stage))
    .map((j) => {
      const note = (() => { try { return savedNotes(hub, j.jobNumber)[0]; } catch { return undefined; } })();
      return {
        jobNumber: j.jobNumber,
        name: j.name,
        stage: j.stage,
        stageSince: j.stageSince,
        waiting: j.pulse.waiting ? { from: j.pulse.waiting.from, subject: j.pulse.waiting.subject, at: j.pulse.waiting.at, threadId: j.pulse.waiting.threadId } : null,
        lastTouchAt: j.pulse.lastTouchAt,
        lastTouch: j.pulse.lastTouch,
        latestNote: note ? `${note.postedAt?.slice(0, 10) ?? ""} ${note.author}: ${note.body}`.slice(0, 240) : "",
      };
    })
    .sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || (a.lastTouchAt || "").localeCompare(b.lastTouchAt || ""));
}

/** A line for the AI's instructions while covering (task check, tasks from email, the brief). Empty when off. */
export function coverNote(hub: Hub): string {
  const c = covering(hub);
  if (!c.on) return "";
  return `Right now Hunter is covering for ${c.pm}, the project manager, while ${c.pm.split(" ")[0]} is out: production work on ${c.pm.split(" ")[0]}'s jobs (scheduling, materials, subs, customer questions on won jobs) IS Hunter's for now. Don't call it someone else's, and do count asks put to ${c.pm.split(" ")[0]} on those jobs as Hunter's.`;
}
