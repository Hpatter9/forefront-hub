import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { jobLabels } from "../core/jobLabel.js";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";
import { savedNotes } from "./pull.js";
import { dismissed, repliesGoneAt } from "./dismissed.js";
import { adjusterReview } from "./reminders.js";

/**
 * Google Drive as the shared place for job info. With the job folders in Drive, Keystone keeps:
 *  - <Jobs>/keystone-jobs.json: every open job's card in ONE file, so the phone app gets everything (lockbox and gate
 *    codes, address, people and numbers, stage, money, the estimate) with a single read, even with the laptop off.
 *  - <job>/job-card.md: the same card as plain text, for Claude (or anyone) opening the job folder.
 * Both are rewritten after each Homebase sync, and only when something on them changed (no needless Drive uploads).
 *
 * The phone saves what it does into <job>/phone/ (one new file per note or call, never editing anything), and
 * `readPhoneInbox` puts each one in the job's log once. Homebase stays the official record either way.
 */
export const INDEX_FILE = "keystone-jobs.json";
export const CARD_FILE = "job-card.md";
export const PHONE_DIR = "phone";

export interface JobCard {
  jobNumber: number;
  name: string;
  label: string;
  folder: string;
  address: string;
  stage: string;
  stageSince: string;
  access: Job["access"];
  team: Job["team"];
  money: Job["money"];
  insurance: { carrier: string; claimNumber: string; dateOfLoss: string; waitDays: number | null; waitSince: string };
  people: Job["people"];
  estimate: { status: string; total: number | null; version: number };
  lastContactAt: string;
  /** The newest text on the job; the texts themselves are in <job>/notes/texts.md. */
  textsLastAt: string;
  recent: string[];
  teamNotes: string[];
  /** From his calendar: the last walk that happened and the next thing booked (the phone's My day uses these). */
  calendar: { walkedAt: string; nextAt: string; nextTitle: string };
  /** Whether the email waiting on him needs an answer (the free AI's or the plain rules' call). */
  replyCheck: { subject: string; needsReply: boolean; /** When that email came in: a newer one with the same subject isn't covered. */ at: string };
  /** Kinds of dashboard items he took off with ✕ for this job ("walk", "followup"...), so the phone hides them too. Replies go by time instead (repliesGoneAt). */
  dismissed: string[];
  /** Emails that came in up to this time were taken off, handled or not for him; a newer one still shows. */
  repliesGoneAt: string;
  syncedAt: string;
}

export function jobCard(hub: Hub, j: Job, label = j.name, gone: Record<string, string> = dismissed(hub)): JobCard {
  const notes = (() => { try { return savedNotes(hub, j.jobNumber); } catch { return []; } })();
  // Everyone on the job: Homebase's people first, then the job file's own customer/adjuster/occupant if they're missing.
  const people = [...j.people];
  for (const [p, role] of [[j.customer, "Homeowner"], [j.adjuster, "Adjuster"], [j.occupant, "Occupant"]] as const) {
    if (p && (p.name || p.email || p.phone) && !people.some((x) => (p.email && x.email === p.email) || (p.name && x.name === p.name))) {
      people.push({ name: p.attention || p.name, role, phone: p.phone, email: p.email, company: p.company });
    }
  }
  return {
    jobNumber: j.jobNumber,
    name: j.name,
    label,
    folder: path.basename(hub.jobs.folder(j.jobNumber)),
    address: j.address,
    stage: j.stage,
    stageSince: j.stageSince,
    access: j.access,
    team: j.team,
    money: j.money,
    insurance: (() => { const w = adjusterReview(j); return { carrier: j.carrier, claimNumber: j.claimNumber, dateOfLoss: j.dateOfLoss, waitDays: w?.days ?? null, waitSince: w?.since ?? "" }; })(),
    people,
    estimate: { status: j.estimate.status, total: j.estimate.total ?? null, version: j.estimate.version },
    lastContactAt: j.pulse?.lastTouchAt ?? "",
    textsLastAt: j.texts?.lastAt ?? "",
    recent: j.log.slice(-8).map((l) => `${day(l.at)} ${l.what}`),
    teamNotes: notes.slice(0, 3).map((n) => `${day(n.postedAt)} ${n.author}: ${n.body}`.slice(0, 300)),
    calendar: { walkedAt: j.calendar.walkedAt, nextAt: j.calendar.nextAt, nextTitle: j.calendar.nextTitle },
    replyCheck: { subject: j.replyCheck.key ? j.replyCheck.key.slice(j.replyCheck.key.indexOf("|") + 1) : "", needsReply: j.replyCheck.needsReply, at: j.replyCheck.key.split("|")[0] },
    dismissed: [...new Set(Object.keys(gone).filter((k) => k.split(":")[1] === String(j.jobNumber)).map((k) => k.split(":")[0]).filter((k) => k !== "reply"))],
    repliesGoneAt: [repliesGoneAt(gone, j.jobNumber), j.waitingCleared.at].filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? "",
    syncedAt: j.syncedAt,
  };
}

/** A date in Denver, "2026-11-30" (a plain date stays as it is). */
const plainDate = (iso: string) => /^\d{4}-\d\d-\d\d(T00:00(:00(\.0+)?)?Z?)?$/.test(iso);
const day = (iso?: string) => (!iso ? "" : plainDate(iso) || Number.isNaN(Date.parse(iso)) ? iso.slice(0, 10) : new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Denver" }));
/** Date and time in Denver, "2026-11-30 16:10". */
const dayTime = (iso?: string) => (!iso || plainDate(iso) || Number.isNaN(Date.parse(iso)) ? day(iso) : `${day(iso)} ${new Date(iso).toLocaleTimeString("en-GB", { timeZone: "America/Denver", hour: "2-digit", minute: "2-digit" })}`);

const usd = (n: number | null | undefined) => (n == null ? "" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export function cardText(c: JobCard): string {
  const line = (k: string, v: string | null | undefined): string | null => (v ? `- ${k}: ${v}` : null);
  const access = Object.entries({ Lockbox: c.access.lockboxCode, "Gate code": c.access.gateCode, Alarm: c.access.alarm, Parking: c.access.parking, Pets: c.access.pets })
    .map(([k, v]) => line(k, v))
    .filter((x): x is string => !!x);
  const lines: (string | null)[] = [
    `# ${c.label} (job #${c.jobNumber})`,
    "",
    `Kept by Keystone from Homebase; as of ${c.syncedAt ? dayTime(c.syncedAt) : "never synced"} (checked at every sync, rewritten only when something here changes). Homebase is the official record.`,
    "",
    line("Address", c.address),
    line("Stage", `${c.stage}${c.stageSince ? ` since ${day(c.stageSince)}` : ""}`),
    line("Estimator", c.team.estimator),
    line("Project manager", c.team.projectManager),
    line("Proposal", c.money.proposal != null ? `${usd(c.money.proposal)}${c.money.proposalAt ? ` (${day(c.money.proposalAt)})` : ""}` : ""),
    line("Contract", usd(c.money.contract)),
    line("Estimate", c.estimate.status !== "none" ? `${c.estimate.status}${c.estimate.total != null ? `, ${usd(c.estimate.total)}` : ""}${c.estimate.version ? `, v${c.estimate.version}` : ""}` : ""),
    line("Carrier", c.insurance.carrier),
    line("Claim #", c.insurance.claimNumber),
    line("Date of loss", c.insurance.dateOfLoss),
    line("Texts", c.textsLastAt ? `notes/texts.md (newest ${day(c.textsLastAt)}); every conversation on the phone is in Jobs/Texts/` : ""),
    line("With the adjuster", c.insurance.waitDays != null ? `${c.insurance.waitDays} days quiet (${c.insurance.waitSince})` : ""),
    ...(access.length ? ["", "## Access", ...access] : []),
    ...(c.people.length
      ? ["", "## People", ...c.people.map((p) => `- ${p.name}${p.role ? ` (${p.role}${p.company ? `, ${p.company}` : ""})` : p.company ? ` (${p.company})` : ""}${p.phone ? ` · ${p.phone}` : ""}${p.email ? ` · ${p.email}` : ""}`)]
      : []),
    ...(c.teamNotes.length ? ["", "## Latest team notes", ...c.teamNotes.map((n) => `- ${n}`)] : []),
    ...(c.recent.length ? ["", "## Recent in Keystone", ...c.recent.map((n) => `- ${n}`)] : []),
    "",
  ];
  // Empty fields drop out; blank lines never double up.
  return lines.filter((x) => x !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Writes a file only when its content changed (the time of the sync doesn't count), so Drive doesn't re-upload the
 *  same thing every sync. */
const withoutTime = (s: string) => s.replace(/"syncedAt": "[^"]*"/g, "").replace(/^Kept by Keystone from Homebase; as of [^(]*\(/m, "");
function writeIfChanged(file: string, text: string): boolean {
  try {
    if (existsSync(file) && withoutTime(readFileSync(file, "utf8")) === withoutTime(text)) return false;
  } catch {
    /* write it */
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return true;
}

/** Rewrites the job cards and the one-file index. Returns how many files actually changed. */
export function writeJobCards(hub: Hub): number {
  const jobs = hub.jobs.active();
  const labels = jobLabels(jobs.map((j) => ({ jobNumber: j.jobNumber, name: j.name, address: j.address, company: j.customer.company })));
  const gone = dismissed(hub);
  const cards = jobs.map((j) => jobCard(hub, j, labels.get(j.jobNumber) ?? j.name, gone)).sort((a, b) => b.jobNumber - a.jobNumber);
  let changed = 0;
  for (const c of cards) if (writeIfChanged(path.join(hub.jobs.folder(c.jobNumber), CARD_FILE), cardText(c))) changed++;
  const index = {
    about: "Keystone's job cards: every open job, kept from Homebase after each sync. A read-only copy; Homebase is the record. The phone saves its notes in <job folder>/phone/.",
    jobs: cards,
  };
  if (writeIfChanged(path.join(hub.jobs.root, INDEX_FILE), JSON.stringify(index, null, 1))) changed++;
  return changed;
}

/** One file the phone saved in <job>/phone/. */
export interface PhoneEntry {
  kind: "note" | "call";
  at: string;
  text: string;
  who?: string;
  direction?: string;
}

const seenFile = (hub: Hub) => path.join(hub.cfg.stateDir, "phone-inbox.json");

/** Logs each new phone file in its job's log, once. Returns how many were new. */
export function readPhoneInbox(hub: Hub): number {
  let seen: Record<string, string> = {};
  try {
    seen = existsSync(seenFile(hub)) ? JSON.parse(readFileSync(seenFile(hub), "utf8")) : {};
  } catch {
    seen = {};
  }
  let n = 0;
  for (const j of hub.jobs.active()) {
    const dir = path.join(hub.jobs.folder(j.jobNumber), PHONE_DIR);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      const key = `${j.jobNumber}/${f}`;
      if (seen[key]) continue;
      try {
        const e = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as PhoneEntry;
        const what = e.kind === "call" ? `Call ${e.direction === "Inbound" ? "from" : "with"} ${e.who || "someone"}${e.text ? `: ${e.text}` : ""}` : `Note: ${e.text}`;
        hub.jobs.log(j.jobNumber, `From the phone (${dayTime(e.at)}): ${what}`.slice(0, 600));
        seen[key] = new Date().toISOString();
        n++;
      } catch {
        /* a half-synced file: next time */
      }
    }
  }
  if (n) {
    mkdirSync(path.dirname(seenFile(hub)), { recursive: true });
    writeFileSync(seenFile(hub), JSON.stringify(seen, null, 1));
  }
  return n;
}
