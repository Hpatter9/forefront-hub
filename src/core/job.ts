import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { safeFileName } from "./fileName.js";
import { isKeptCopy, readText, setAside, writeText } from "./jsonFile.js";
import path from "node:path";
import { z } from "zod";

/** Homebase's stages in pipeline order (GET /api/v1/vocabulary, 2026-11-05). */
export const STAGES = [
  "Qualify", "Lead", "FDA", "Scope Walk", "Adjustment", "Estimating", "Proposal Review", "Proposal Submitted",
  "Closed Lost", "Job Won", "Waitlist", "WA/Contract Sent", "Job Prep", "Ordering Materials", "Materials Stand-by",
  "Scheduling", "Work In Progress", "Supplement", "On-Hold", "Job Complete", "Billing Prep", "Ready to Be Sent",
  "Sent To Insurance", "Invoiced", "Payment Received", "Lien/Collections",
] as const;

/** Stages that mean the proposal has gone out (or the job is past it). */
export const AT_OR_PAST_PROPOSAL = new Set<string>(STAGES.slice(STAGES.indexOf("Proposal Submitted")));

const Person = z.object({
  name: z.string().default(""),
  email: z.string().default(""),
  phone: z.string().default(""),
  /** Property-management jobs: the management company (then `name` is the company too). */
  company: z.string().default(""),
  /** Property-management jobs: the person at the company to address ("Hi <first>"). */
  attention: z.string().default(""),
});

const Draft = z.object({
  id: z.string(),
  kind: z.enum(["homeowner", "adjuster", "other"]),
  to: z.array(z.string()),
  subject: z.string(),
  messageId: z.string().default(""),
  attachments: z.array(z.string()).default([]),
  createdAt: z.string(),
  sentAt: z.string().optional(),
  /** From an earlier send-off that's already in Homebase: a newer one was drafted after it. */
  logged: z.boolean().optional(),
});

export const JobSchema = z.object({
  jobNumber: z.number().int(),
  name: z.string().default(""), // usually the customer's last name
  homebaseId: z.string().default(""),
  homebaseUrl: z.string().default(""),
  address: z.string().default(""),
  market: z.string().default(""), // CODE8X (Denver metro) / COBO8X (Boulder County)
  stage: z.string().default(""),
  stageSince: z.string().default(""),
  customer: Person.default({ name: "", email: "", phone: "", company: "", attention: "" }),
  /** Property-management jobs: the owner or tenant Homebase lists, for site access only (never the customer). */
  occupant: Person.nullable().default(null),
  adjuster: Person.default({ name: "", email: "", phone: "", company: "", attention: "" }),
  /** The adjuster's email as Homebase itself has it on the job ("" = none), from the last pull. The job's own
   *  `adjuster` can be filled from the emails, so this is what says whether Homebase still needs fixing. */
  homebaseAdjuster: z.string().default(""),
  /** The newest estimate PDF the proposal-amount check last asked about (asked once per file). */
  proposalRefresh: z.object({ key: z.string(), answeredAt: z.string() }).nullable().default(null),
  carrier: z.string().default(""),
  claimNumber: z.string().default(""),
  dateOfLoss: z.string().default(""),
  insurance: z.enum(["claim", "oop", "unknown"]).default("unknown"),
  companycamProjectId: z.string().default(""),
  /** Set by hand on the job page: Keystone never re-checks or changes this link. */
  companycamPinned: z.boolean().default(false),
  docusketchProjectId: z.string().default(""),
  estimate: z
    .object({
      status: z.enum(["none", "draft", "rendered", "sent"]).default("none"),
      version: z.number().int().default(0),
      total: z.number().optional(),
      files: z.array(z.string()).default([]),
      renderedAt: z.string().optional(),
    })
    .default({ status: "none", version: 0, files: [] }),
  sendoff: z
    .object({
      drafts: z.array(Draft).default([]),
      proposalAmount: z.number().optional(),
      sentAt: z.string().optional(),
      homebaseLoggedAt: z.string().optional(),
    })
    .default({ drafts: [] }),
  log: z.array(z.object({ at: z.string(), what: z.string() })).default([]),
  /** From Homebase at each pull, for the job card: how to get in, who's on the team, the money, everyone on the job. */
  access: z.object({ lockboxCode: z.string().optional(), gateCode: z.string().optional(), accessNotes: z.string().optional(), alarm: z.string().optional(), parking: z.string().optional(), pets: z.string().optional() }).default({}),
  team: z.object({ estimator: z.string().default(""), projectManager: z.string().default(""), owner: z.string().default("") }).default({ estimator: "", projectManager: "", owner: "" }),
  money: z.object({ proposal: z.number().nullable().default(null), proposalAt: z.string().default(""), contract: z.number().nullable().default(null) }).default({ proposal: null, proposalAt: "", contract: null }),
  people: z.array(z.object({ name: z.string(), role: z.string().default(""), phone: z.string().default(""), email: z.string().default(""), company: z.string().default("") })).default([]),
  /** What Hunter's calendar says about the job (calendarJobs.ts): walked, last visit, next event booked. */
  calendar: z.object({ walkedAt: z.string().default(""), lastVisitAt: z.string().default(""), nextAt: z.string().default(""), nextTitle: z.string().default(""), checkedAt: z.string().default("") }).default({ walkedAt: "", lastVisitAt: "", nextAt: "", nextTitle: "", checkedAt: "" }),
  /** Whether the email waiting on Hunter actually needs an answer (a "thanks!" or a notice doesn't), for `key`. */
  replyCheck: z.object({ key: z.string().default(""), needsReply: z.boolean().default(true), why: z.string().default("") }).default({ key: "", needsReply: true, why: "" }),
  /** Agreement signed and deposit paid, as the Homebase job read shows them (with the fields they came from). */
  contract: z.object({ signedAt: z.string().default(""), depositPaid: z.boolean().default(false), depositPaidAt: z.string().default(""), fields: z.array(z.string()).default([]) }).default({ signedAt: "", depositPaid: false, depositPaidAt: "", fields: [] }),
  /** Last background sync with Homebase, and the last CompanyCam/DocuSketch look-up (those run at most daily). */
  syncedAt: z.string().default(""),
  /** When the sync first found this job no longer open in Homebase ("" while open). 30 days on, it's retired. */
  closedSince: z.string().default(""),
  lookupsAt: z.string().default(""),
  /** Follow-ups: when Hunter last ticked one off in the brief (counts as contact), and when the brief last asked. */
  followups: z.object({ doneAt: z.string().default(""), nudgedAt: z.string().default("") }).default({ doneAt: "", nudgedAt: "" }),
  /** When Hunter said what was waiting on him is handled, or wasn't for him: anything up to then stops counting. */
  waitingCleared: z.object({ at: z.string().default(""), why: z.string().default("") }).default({ at: "", why: "" }),
  /** Texts with the people on the job, from the iPhone backup (as of `checkedAt`, the backup's time). */
  texts: z
    .object({
      lastAt: z.string().default(""),
      lastFromMeAt: z.string().default(""),
      last: z.string().default(""),
      /** Their newest text, when nothing from Hunter to that person came after it. */
      waiting: z.object({ from: z.string(), text: z.string(), at: z.string() }).nullable().default(null),
      /** Everyone whose text is waiting (one each, newest first): `waiting` is the first of them. */
      waitingAll: z.array(z.object({ from: z.string(), text: z.string(), at: z.string() })).default([]),
      /** Hunter's last text to each person on the job, with the email addresses they're known by. */
      toWhom: z.array(z.object({ who: z.string(), emails: z.array(z.string()).default([]), at: z.string() })).default([]),
      checkedAt: z.string().default(""),
    })
    .default({ lastAt: "", lastFromMeAt: "", last: "", waiting: null, waitingAll: [], toWhom: [], checkedAt: "" }),
  /** What the background sync last saw on the job, for the Today screen's reminders. */
  pulse: z
    .object({
      lastTouchAt: z.string().default(""),
      lastTouch: z.string().default(""),
      /** Hunter's own last call, note or email on the job (a coworker's note isn't an answer from him). */
      lastMineAt: z.string().default(""),
      /** The newest email from someone else on the job that has no answer from Hunter after it. */
      waiting: z.object({ from: z.string(), subject: z.string(), at: z.string(), threadId: z.string().default(""), snippet: z.string().optional(), /** Their address. */ email: z.string().optional() }).nullable().default(null),
      proposalAmount: z.number().nullable().default(null),
      checkedAt: z.string().default(""),
      gmailCheckedAt: z.string().default(""),
      /** The last email or call with the job's adjuster (for the weekly review check-in). */
      adjusterTouchAt: z.string().default(""),
      adjusterTouch: z.string().default(""),
      /** Who the adjuster seems to be, from the job's emails, when Homebase doesn't name one. */
      adjusterGuess: z.object({ name: z.string(), email: z.string(), why: z.string() }).nullable().default(null),
    })
    .default({ lastTouchAt: "", lastTouch: "", lastMineAt: "", waiting: null, proposalAmount: null, checkedAt: "", gmailCheckedAt: "", adjusterTouchAt: "", adjusterTouch: "", adjusterGuess: null }),
});

export type Job = z.infer<typeof JobSchema>;
export type SendoffDraft = z.infer<typeof Draft>;
/** A partial job.json; nested objects merge, arrays replace, and `null` clears a field. */
export type JobPatch = { [K in keyof Job]?: Job[K] extends object ? Job[K] | { [P in keyof Job[K]]?: Job[K][P] | null } : Job[K] };

/** `homebase/` mirrors the job's Documents tab in Homebase (see workflows/files.ts). */
export const SUBDIRS = ["sketch", "photos", "estimate", "email", "notes", "homebase", "files"] as const;

/** One folder per job number under JOBS_ROOT ("3226 Augustine"), holding job.json and the job's files. */
/** A job closed in Homebase this many days ago drops out of the sync, the brief and the lists (its folder stays). */
export const RETIRE_DAYS = 30;
export function retired(j: { closedSince?: string }, now = Date.now()): boolean {
  return !!j.closedSince && now - Date.parse(j.closedSince) > RETIRE_DAYS * 864e5;
}

export class JobStore {
  constructor(readonly root: string) {}

  /*
   * With the job folders in Google Drive (a slow, network-backed G: drive) reading them is costly, so the store
   * remembers: which folder is which job (one listing of the root, refreshed every few seconds or on a miss) and each
   * job.json it parsed (reused until the file's modified time changes; Keystone's own writes update it directly).
   * Callers always get their own copy, so changing a returned job never changes the remembered one.
   */
  private index: { at: number; dirs: Map<number, string> } | null = null;
  private cache = new Map<number, { mtimeMs: number; checkedAt: number; job: Job }>();
  private static readonly INDEX_MS = 5_000;
  private static readonly RECHECK_MS = 2_000;

  private dirs(fresh = false): Map<number, string> {
    if (!fresh && this.index && Date.now() - this.index.at < JobStore.INDEX_MS) return this.index.dirs;
    const dirs = new Map<number, string>();
    if (existsSync(this.root)) {
      for (const d of readdirSync(this.root)) {
        const m = d.match(/^(\d+)(?: |$)/);
        if (m && !dirs.has(Number(m[1]))) dirs.set(Number(m[1]), d);
      }
    }
    this.index = { at: Date.now(), dirs };
    return dirs;
  }

  /** The folder for a job number: an existing "3226" / "3226 Augustine" folder, else a new one. */
  folder(jobNumber: number, name = ""): string {
    const hit = this.dirs().get(jobNumber) ?? this.dirs(true).get(jobNumber);
    if (hit) return path.join(this.root, hit);
    const clean = name.trim() ? safeFileName(name.replace(/[<>:"/\\|?*]/g, ""), "") : "";
    return path.join(this.root, clean ? `${jobNumber} ${clean}` : String(jobNumber));
  }

  exists(jobNumber: number): boolean {
    if (this.cache.has(jobNumber)) return true;
    return existsSync(path.join(this.folder(jobNumber), "job.json"));
  }

  /** Jobs still worth showing and syncing: open ones, and ones closed less than RETIRE_DAYS ago. */
  active(now = Date.now()): Job[] {
    return this.list().filter((j) => !retired(j, now));
  }

  /** Every job that can be read. One damaged job.json leaves out that job only (and is reported once). */
  list(): Job[] {
    const out: Job[] = [];
    for (const n of this.dirs().keys()) {
      try {
        const j = this.read(n);
        if (j) out.push(structuredClone(j));
      } catch {
        // reported by read()
      }
    }
    return out;
  }

  get(jobNumber: number): Job {
    const j = this.read(jobNumber);
    if (!j) throw new Error(`No job folder for #${jobNumber} under ${this.root}. Run: hub pull ${jobNumber}`);
    return structuredClone(j);
  }

  /** Called once for each job.json that turns out damaged or unreadable. */
  onProblem: (msg: string) => void = (m) => console.warn(m);
  private bad = new Map<number, string>();
  /** The jobs that can't be read right now, in words for Hunter. */
  problems(): string[] { return [...this.bad.values()]; }
  private problem(jobNumber: number, msg: string) {
    if (this.bad.get(jobNumber) === msg) return;
    this.bad.set(jobNumber, msg);
    this.onProblem(msg);
  }

  /** The parsed job.json, from memory when the file hasn't changed; null when there isn't one. */
  private read(jobNumber: number): Job | null {
    const hit = this.cache.get(jobNumber);
    const now = Date.now();
    if (hit && now - hit.checkedAt < JobStore.RECHECK_MS) return hit.job;
    const file = path.join(this.folder(jobNumber), "job.json");
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch (e) {
      // Gone, or Drive can't say right now: then what was read last still stands.
      if (hit && (e as NodeJS.ErrnoException).code !== "ENOENT") { hit.checkedAt = now; return hit.job; }
      this.cache.delete(jobNumber);
      return null;
    }
    if (hit && hit.mtimeMs === mtimeMs) { hit.checkedAt = now; return hit.job; }
    let job: Job;
    try {
      const text = hit ? readFileSync(file, "utf8") : readText(file);
      job = JobSchema.parse(JSON.parse(text));
      this.bad.delete(jobNumber);
    } catch (e) {
      // Only locked for a moment (Drive): what was read last still stands, and there's nothing to say.
      if (hit && (e as NodeJS.ErrnoException).code) { hit.checkedAt = now; return hit.job; }
      const good = hit?.job ?? this.backup(file);
      if (!good) {
        const msg = `The job file for #${jobNumber} can't be read, so that job is left out until it's fixed. The file is ${file}`;
        this.problem(jobNumber, msg);
        throw new Error(msg);
      }
      this.problem(jobNumber, `The job file for #${jobNumber} is damaged or can't be read. Keystone is using its last good copy.`);
      this.cache.set(jobNumber, { mtimeMs: -1, checkedAt: now, job: good }); // looked at again shortly: it may only have been locked
      return good;
    }
    this.cache.set(jobNumber, { mtimeMs, checkedAt: now, job });
    return job;
  }

  /** The copy kept beside job.json, when it's good. */
  private backup(file: string): Job | null {
    try { return JobSchema.parse(JSON.parse(readFileSync(`${file}.bak`, "utf8"))); } catch { return null; }
  }

  /** What's in job.json now, to merge a change into. A damaged one is set aside and its last good copy used. */
  private current(jobNumber: number, file: string): unknown {
    if (!existsSync(file)) return { jobNumber };
    const text = readText(file); // can't be read right now: the error says so, nothing is overwritten
    let v: unknown;
    try {
      v = JSON.parse(text);
      JobSchema.parse({ ...(v as object), jobNumber });
      return v;
    } catch {
      const good = this.cache.get(jobNumber)?.job ?? this.backup(file);
      if (!good && v && typeof v === "object" && !Array.isArray(v)) return v; // whole but odd: the change may put it right, else it isn't saved
      if (!good) throw new Error(`The job file for #${jobNumber} is damaged, so nothing was saved over it. The file is ${file}`);
      setAside(file);
      this.bad.delete(jobNumber);
      return structuredClone(good);
    }
  }

  /** job.json.bak follows a few seconds behind, once for a burst of changes (the folders can be on a slow Drive). */
  private copying = new Map<number, NodeJS.Timeout>();
  private copySoon(jobNumber: number, file: string) {
    if (this.copying.has(jobNumber)) return;
    const t = setTimeout(() => { this.copying.delete(jobNumber); this.copyNow(jobNumber, file); }, 10_000);
    t.unref?.();
    this.copying.set(jobNumber, t);
  }
  private copyNow(jobNumber: number, file: string) {
    const job = this.cache.get(jobNumber)?.job;
    if (!job || !existsSync(file)) return;
    try { writeFileSync(`${file}.bak`, JSON.stringify(job, null, 2) + "\n"); } catch { /* next change tries again */ }
  }
  /** Writes the copies still waiting (when Keystone closes). */
  flushCopies(): void {
    for (const [n, t] of this.copying) { clearTimeout(t); this.copyNow(n, path.join(this.folder(n), "job.json")); }
    this.copying.clear();
  }

  /** Create the folder (and subfolders) if needed, merge `patch` into job.json, and return the result. */
  upsert(jobNumber: number, patch: JobPatch): Job {
    const dir = this.folder(jobNumber, patch.name);
    for (const sub of SUBDIRS) mkdirSync(path.join(dir, sub), { recursive: true });
    const file = path.join(dir, "job.json");
    const next = JobSchema.parse(deepMerge(this.current(jobNumber, file), { ...patch, jobNumber }));
    writeText(file, JSON.stringify(next, null, 2) + "\n");
    if (!this.dirs().has(jobNumber)) this.index = null; // a new folder: list the root again next time
    let mtimeMs = 0;
    try { mtimeMs = statSync(file).mtimeMs; } catch { /* re-read next time */ }
    this.cache.set(jobNumber, { mtimeMs, checkedAt: Date.now(), job: structuredClone(next) });
    this.copySoon(jobNumber, file);
    return next;
  }

  log(jobNumber: number, what: string): void {
    const job = this.get(jobNumber);
    this.upsert(jobNumber, { log: [...job.log, { at: new Date().toISOString(), what }] });
  }

  path(jobNumber: number, ...parts: string[]): string {
    return path.join(this.folder(jobNumber), ...parts);
  }

  /** Files in a job subfolder, newest first. */
  files(jobNumber: number, sub: (typeof SUBDIRS)[number], ext?: RegExp): string[] {
    const dir = this.path(jobNumber, sub);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => (!ext || ext.test(f)) && !isKeptCopy(f))
      .map((f) => path.join(dir, f))
      .filter((f) => statSync(f).isFile())
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  }

  /** Copy the estimate folder's PDFs, JSON and text files (the production hand-off) to estimate/revisions/vN before they are overwritten. Returns the folder. */
  snapshotEstimate(jobNumber: number): string | null {
    const files = this.files(jobNumber, "estimate", /\.(pdf|json|txt)$/i);
    if (!files.length) return null;
    const revs = this.path(jobNumber, "estimate", "revisions");
    mkdirSync(revs, { recursive: true });
    const n = readdirSync(revs).filter((d) => /^v\d+$/.test(d)).length + 1;
    const dest = path.join(revs, `v${n}`);
    mkdirSync(dest);
    for (const f of files) cpSync(f, path.join(dest, path.basename(f)));
    return dest;
  }
}

export function lastName(full: string): string {
  const s = (full || "").trim();
  if (!s) return "";
  return s.includes(",") ? s.split(",")[0].trim() : s.split(/\s+/).at(-1)!;
}

export function firstName(full: string): string {
  const s = (full || "").trim();
  if (!s) return "";
  return s.includes(",") ? (s.split(",")[1] || "").trim().split(/\s+/)[0] : s.split(/\s+/)[0];
}

function deepMerge(a: any, b: any): any {
  if (Array.isArray(b) || typeof b !== "object" || b === null) return b === undefined ? a : b;
  const out: any = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    if (v === null) {
      delete out[k]; // null in a patch clears the field
      continue;
    }
    out[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}
