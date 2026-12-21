import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { aiProvider, BUSY_RX, complete } from "../agent/llm.js";
import { confirmText } from "../core/approval.js";
import { restFor } from "../connectors/gemini/index.js";
import type { Hub } from "../hub.js";
import { myEvents } from "./myEvents.js";

/**
 * Walk recordings: Hunter records a scope walk on his watch (his own notes and the conversation with the customer),
 * the recording reaches a folder on this PC (phone -> Google Drive -> Drive for desktop), and Keystone transcribes
 * it with Gemini, works out which job it belongs to (the calendar event at that time, else what's said in it),
 * and files the transcript and a structured summary in the job folder (notes/walks/). The Estimator reads those as a
 * source for the scope. Nothing leaves the PC except the audio sent to Gemini to be transcribed.
 */
export interface WalkNotes {
  transcript: string;
  summary: string;
  rooms: { room: string; notes: string }[];
  measurements: string[];
  customerWants: string[];
  promises: { what: string; due?: string }[];
  /** Clues to which job this is, as said in the recording. */
  address?: string;
  names?: string[];
  /** Stretches left out because they weren't the walk (recorder left running: a drive, a call, the radio), described, never transcribed. */
  leftOut?: string[];
  /** Where those stretches are in the recording, in seconds, so they can be cut out of the job's copy. */
  cuts?: [number, number][];
}

/** "12:30" or "1:02:30" -> seconds. */
const secs = (t: string) => t.split(":").reduce((a, x) => a * 60 + Number(x), 0);

/**
 * Takes the "[Left out 12:30-18:45: ...]" markers out of a transcript and returns them separately, with where each
 * one is (the time is optional: older transcripts have "[Left out: ...]").
 */
export function splitLeftOut(raw: string): { transcript: string; leftOut: string[]; cuts: [number, number][] } {
  const leftOut: string[] = [];
  const cuts: [number, number][] = [];
  const transcript = raw
    .split("\n")
    .filter((line) => {
      const m = line.trim().match(/^\[\s*left out\s*(?:(\d{1,2}(?::\d{2}){1,2})\s*[-–]\s*(\d{1,2}(?::\d{2}){1,2}))?\s*:?\s*(.*?)\]?$/i);
      if (m) {
        leftOut.push(m[3].trim() || "something that wasn't the walk");
        if (m[1] && m[2] && secs(m[2]) > secs(m[1])) cuts.push([secs(m[1]), secs(m[2])]);
      }
      return !m;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { transcript, leftOut, cuts };
}

export interface Walk {
  id: string; // file name + size
  file: string;
  name: string;
  recordedAt: string;
  status: "filed" | "needs-job" | "error";
  jobNumber?: number;
  why?: string; // how the job was picked
  candidates?: { jobNumber: number; name: string }[];
  summary?: string;
  promises?: { what: string; due?: string }[];
  notesFile?: string; // relative to the job folder once filed, else the holding copy
  /** Stretches cut out of the job's copy of the audio (seconds), and whether it was trimmed. */
  cuts?: [number, number][];
  trimmed?: string;
  error?: string;
  processedAt: string;
}

const AUDIO = /\.(m4a|mp3|wav|aac|ogg|oga|flac|3gp|amr|mp4|opus)$/i;
const MIME: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", mp3: "audio/mp3", wav: "audio/wav", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", "3gp": "audio/3gpp", amr: "audio/amr" };

const stateFile = (hub: Hub) => path.join(hub.cfg.stateDir, "walks.json");
export function walks(hub: Hub): Walk[] {
  try {
    return existsSync(stateFile(hub)) ? JSON.parse(readFileSync(stateFile(hub), "utf8")) : [];
  } catch {
    return [];
  }
}
function save(hub: Hub, list: Walk[]) {
  mkdirSync(hub.cfg.stateDir, { recursive: true });
  writeFileSync(stateFile(hub), JSON.stringify(list, null, 2));
}

export function walksStatus(hub: Hub): { on: boolean; dir: string; problem?: string } {
  const dir = hub.cfg.walks.dir;
  if (!dir) return { on: false, dir: "", problem: "Walk recordings aren't set up. Double-click Connect walk recordings." };
  if (!existsSync(dir)) return { on: false, dir, problem: `The recordings folder isn't there: ${dir}` };
  return { on: true, dir };
}

/** When a recording was made: Samsung names files "Voice 251110_143005.m4a"; otherwise the file's own time. */
export function recordedAt(name: string, mtime: Date): Date {
  const m = name.match(/(\d{2}|\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/);
  if (m) {
    const d = new Date(Number(m[1].length === 2 ? `20${m[1]}` : m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    if (!Number.isNaN(d.getTime()) && Math.abs(d.getTime() - mtime.getTime()) < 400 * 864e5) return d;
  }
  return mtime;
}

const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "3-6 sentences: what the walk covered and what was decided." },
    rooms: { type: "array", items: { type: "object", properties: { room: { type: "string" }, notes: { type: "string", description: "damage seen, what to remove/replace/repair, materials and finishes mentioned" } }, required: ["room", "notes"] } },
    measurements: { type: "array", items: { type: "string" }, description: "each measurement or count said out loud, with what it's of" },
    customerWants: { type: "array", items: { type: "string" }, description: "preferences, selections, upgrades, concerns, deadlines the customer voiced" },
    promises: { type: "array", items: { type: "object", properties: { what: { type: "string" }, due: { type: "string", description: "when, as said (\"Friday\"), if a time was given" } }, required: ["what"] }, description: "things Hunter said he would do" },
    address: { type: "string", description: "the property's street address if it's said" },
    names: { type: "array", items: { type: "string" }, description: "people's names said in the recording (customer, adjuster)" },
  },
  required: ["summary", "rooms", "measurements", "customerWants", "promises"],
};

const PART_SECONDS = 8 * 60;
const OVERLAP = 10;
const mmss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
/** "[Left out 1:20-3:05: ...]" in a part's own times, moved to the whole recording's times. */
export function shiftLeftOut(text: string, offset: number): string {
  if (!offset) return text;
  return text.replace(/^(\s*\[\s*left out\s*)(\d{1,2}(?::\d{2}){1,2})\s*[-–]\s*(\d{1,2}(?::\d{2}){1,2})/gim, (_m, head, a, b) => `${head}${mmss(secs(a) + offset)}-${mmss(secs(b) + offset)}`);
}

/** Runs ffmpeg without holding up the rest of Keystone (an hour of audio takes a minute). */
function runFfmpeg(ff: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(ff, ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "";
    child.stderr.on("data", (b) => { err = (err + b).slice(-20_000); });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => { clearTimeout(t); resolve({ ok: false, err: e.message }); });
    child.on("close", (code) => { clearTimeout(t); resolve({ ok: code === 0, err }); });
  });
}

/** The recording in 8-minute pieces (ffmpeg, small mono files), so each is transcribed whole. One piece without ffmpeg. */
async function audioParts(file: string): Promise<{ file: string; start: number; tmp?: string }[]> {
  const ff = ffmpegPath();
  if (!ff) return [{ file, start: 0 }];
  const total = await duration(ff, file);
  if (!total || total <= PART_SECONDS + 60) return [{ file, start: 0 }];
  // (Pieces go in the computer's temp folder, never beside the recording: the recordings folder is watched.)
  const dir = mkdtempSync(path.join(os.tmpdir(), "keystone-walk-"));
  mkdirSync(dir, { recursive: true });
  const out: { file: string; start: number; tmp?: string }[] = [];
  for (let start = 0, i = 1; start < total; start += PART_SECONDS, i++) {
    const from = Math.max(0, start - (start ? OVERLAP : 0));
    const f = path.join(dir, `part-${String(i).padStart(2, "0")}.mp3`);
    const r = await runFfmpeg(ff, ["-loglevel", "error", "-y", "-ss", String(from), "-t", String(PART_SECONDS + (start ? OVERLAP : 0)), "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", f], 180_000);
    if (!r.ok || !existsSync(f)) { rmSync(dir, { recursive: true, force: true }); return [{ file, start: 0 }]; }
    out.push({ file: f, start: from, tmp: dir });
  }
  return out;
}

const TRANSCRIBE_SYSTEM = "You transcribe site-walk recordings for a reconstruction estimator (water, fire and mold repairs), word for word. Write down everything said at the property, in order, in full: never summarize, shorten or skip. Unclear words: [unclear].";
const transcribePrompt = (part: { n: number; of: number; from: number; overlap: boolean }) => `This is ${part.of > 1 ? `part ${part.n} of ${part.of} of ` : ""}a recording from Hunter's scope walk at a customer's property: his own spoken notes and his conversation with the customer${part.of > 1 ? ` (this part starts ${mmss(part.from)} into the recording${part.overlap ? `; its first ${OVERLAP} seconds repeat the end of the last part, so start after them` : ""})` : ""}. Transcribe it as plain text, one speaker turn per line. Start a line with "Hunter:" for the estimator, "Customer:" (or the person's name) for others when you can tell, and "Note:" when Hunter is talking to himself.

Languages: customers and family members often speak Spanish (or mix Spanish and English). Write every line in the language it was spoken, word for word, and when a line isn't in English add the English translation in brackets on the same line, like:
Customer: Aquí se mojó toda la pared y el piso. [English: The whole wall and the floor got wet here.]
A conversation in another language is part of the walk: never leave it out or summarize it.

Hunter sometimes forgets to stop the recorder, or starts it early. Leave out ONLY a stretch you're sure has nothing to do with this property and lasts over a minute: an audiobook, podcast, radio, music or TV; a phone call about something else; driving with no talk about this job. In its place write one line (times from the start of this ${part.of > 1 ? "part" : "recording"}, minutes:seconds):
[Left out <start>-<end>: <what kind of thing it was>, about <N> minutes]
When unsure, keep it and transcribe it.

No headings, no summary, nothing but the transcript and those lines.`;

/**
 * The pieces of a recording already transcribed, kept in the state folder until the whole walk is done, so a try that
 * stops partway (Gemini busy, or its daily limit used up) picks up there instead of asking for everything again.
 */
interface SavedPiece { text: string; flags: string[] }
const piecesDir = (hub: Hub) => path.join(hub.cfg.stateDir, "walks", "pieces");
function piecesFile(hub: Hub, file: string, parts: number): string {
  const s = statSync(file);
  return path.join(piecesDir(hub), `${createHash("sha1").update(`${path.basename(file)}|${s.size}|${Math.round(s.mtimeMs)}|${parts}`).digest("hex").slice(0, 16)}.json`);
}
function savedPieces(hub: Hub, f: string): Record<string, SavedPiece> {
  // (Ones never finished are dropped after two weeks.)
  if (existsSync(piecesDir(hub))) for (const x of readdirSync(piecesDir(hub))) { const p = path.join(piecesDir(hub), x); try { if (p !== f && Date.now() - statSync(p).mtimeMs > 14 * 864e5) rmSync(p); } catch { /* next time */ } }
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; }
}

/**
 * Transcribes and structures one recording with Gemini. A long recording is cut into 8-minute pieces, each transcribed
 * on its own with room for its whole transcript (one request for an hour of audio came back short), Spanish kept word
 * for word with the English beside it; then the estimator's notes are made from the whole transcript. A piece that
 * still comes back cut off, or from a lighter model, is said so in the transcript.
 */
export async function transcribe(hub: Hub, file: string): Promise<WalkNotes> {
  if (aiProvider(hub) !== "gemini" || !hub.gemini) throw new Error("Transcribing recordings needs Gemini (double-click Connect Gemini).");
  const parts = await audioParts(file);
  const kept = piecesFile(hub, file, parts.length), got = savedPieces(hub, kept);
  const pieces: string[] = [];
  const flags: string[] = [];
  // Over ~15 minutes of audio (about 15 MB) in one piece: say why, so a short transcript can be fixed.
  if (parts.length === 1 && !ffmpegPath() && statSync(file).size > 15e6) flags.push("This long recording went to Gemini in one piece because ffmpeg isn't installed on this PC, so the transcript may stop early. Install ffmpeg, then Transcribe again.");
  try {
    for (const [i, part] of parts.entries()) {
      if (got[i]) { pieces.push(got[i].text); flags.push(...got[i].flags); continue; }
      const ext = path.extname(part.file).slice(1).toLowerCase();
      const up = await hub.gemini.uploadFile(part.file, MIME[ext] ?? "audio/mp4");
      const meta: { model?: string; truncated?: boolean } = {};
      const text = await complete<string>(hub, {
        system: TRANSCRIBE_SYSTEM,
        prompt: transcribePrompt({ n: i + 1, of: parts.length, from: part.start, overlap: i > 0 }),
        files: [up],
        stream: true,
        maxOutputTokens: 65_536,
        meta,
      });
      const mine: SavedPiece = { text: shiftLeftOut(String(text ?? "").trim(), part.start), flags: [] };
      const where = parts.length > 1 ? ` (part ${i + 1}, from ${mmss(part.start)})` : "";
      if (meta.truncated) mine.flags.push(`The transcript${where} stops early: Gemini hit its length limit. Use Transcribe again later.`);
      if (meta.model && /lite/i.test(meta.model)) mine.flags.push(`Transcribed${where} by a lighter Gemini model (${meta.model}) because the better ones were busy: Transcribe again later for a fuller one.`);
      pieces.push(mine.text);
      flags.push(...mine.flags);
      got[i] = mine;
      mkdirSync(path.dirname(kept), { recursive: true });
      writeFileSync(kept, JSON.stringify(got));
    }
  } finally {
    const tmp = parts.find((p) => p.tmp)?.tmp;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  const { transcript, leftOut, cuts } = splitLeftOut(pieces.join("\n"));
  if (!transcript) rmSync(kept, { force: true });
  if (!transcript) throw new Error(leftOut.length ? `Nothing in that recording was a walk (left out: ${leftOut.join("; ")}).` : "Nothing could be heard in that recording.");
  const notes = await complete<Omit<WalkNotes, "transcript">>(hub, {
    system: "You organize site-walk transcripts for a reconstruction estimator. Use only what is in the transcript; never invent rooms, measurements or promises. Lines in Spanish carry their English in brackets: use the English. Write the notes in English. If part of the transcript plainly isn't about this property (another job, a personal call, something playing in the background), leave it out of the notes.",
    prompt: `From this transcript of Hunter's scope walk, pull out what an estimator needs to write the scope.\n\n${transcript.slice(0, 400_000)}`,
    schema: SCHEMA,
    maxOutputTokens: 32_768,
  });
  rmSync(kept, { force: true });
  const n = (notes ?? {}) as Partial<WalkNotes>;
  const full = flags.length ? `${flags.map((f) => `[Note: ${f}]`).join("\n")}\n\n${transcript}` : transcript;
  return { summary: n.summary ?? "", rooms: n.rooms ?? [], measurements: n.measurements ?? [], customerWants: n.customerWants ?? [], promises: n.promises ?? [], address: n.address, names: n.names, transcript: full, leftOut: leftOut.length ? leftOut : undefined, cuts: cuts.length ? cuts : undefined };
}

/** Which job a recording belongs to: the calendar visit at that time, else the address or names said in it. */
export async function matchWalk(hub: Hub, at: Date, notes: Pick<WalkNotes, "address" | "names" | "transcript">): Promise<{ jobNumber?: number; why?: string; candidates: { jobNumber: number; name: string }[] }> {
  const jobs = hub.jobs.list();
  const byNum = new Map(jobs.map((j) => [j.jobNumber, j]));
  // 1. A calendar event for a job around that time (the walk can start early or run long).
  if (hub.calendar.connected()) {
    const ev = await myEvents(hub, { start: new Date(at.getTime() - 3 * 3600e3).toISOString(), end: new Date(at.getTime() + 3 * 3600e3).toISOString() }).catch(() => []);
    const near = ev
      .filter((e) => !e.allDay)
      .map((e) => {
        const street = (e.location ?? "").split(",")[0].trim().toLowerCase();
        // The event names the job: "#3184", its address, or the job's name in the title ("Sanders walk").
        const title = ` ${e.title.toLowerCase()} `;
        const named = jobs.filter((j) => j.name.trim().length >= 4 && new RegExp(`\\b${j.name.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(title));
        const job = e.jobNumber && byNum.has(e.jobNumber) ? e.jobNumber : (street.length >= 6 ? jobs.find((j) => j.address.toLowerCase().startsWith(street))?.jobNumber : undefined) ?? (named.length === 1 ? named[0].jobNumber : undefined);
        const gap = at.getTime() < Date.parse(e.start) ? Date.parse(e.start) - at.getTime() : at.getTime() > Date.parse(e.end) ? at.getTime() - Date.parse(e.end) : 0;
        return { job, gap, title: e.title };
      })
      .filter((x) => x.job && x.gap <= 90 * 60e3)
      .sort((a, b) => a.gap - b.gap);
    const distinct = [...new Set(near.map((x) => x.job!))];
    if (distinct.length === 1 || (near[0] && near[0].gap === 0 && near.filter((x) => x.gap === 0).length === 1)) return { jobNumber: near[0].job, why: `calendar: ${near[0].title}`, candidates: [] };
    if (distinct.length > 1) return { candidates: distinct.map((n) => ({ jobNumber: n, name: byNum.get(n)!.name })) };
  }
  // 2. What's said: the street address, or a customer's last name.
  const text = `${notes.address ?? ""} ${(notes.names ?? []).join(" ")} ${notes.transcript.slice(0, 4000)}`.toLowerCase();
  const hits = jobs.filter((j) => {
    const street = j.address.split(",")[0].trim().toLowerCase();
    const last = (j.customer.attention || j.customer.name).split(/\s+/).at(-1)?.toLowerCase() ?? "";
    return (street.length >= 6 && text.includes(street)) || (last.length >= 4 && (notes.names ?? []).some((n) => n.toLowerCase().split(/\s+/).includes(last)));
  });
  if (hits.length === 1) return { jobNumber: hits[0].jobNumber, why: "from what's said in the recording", candidates: [] };
  return { candidates: hits.slice(0, 4).map((j) => ({ jobNumber: j.jobNumber, name: j.name })) };
}

/** How many times a recording has hit a "try again later" error since Keystone started. */
const retries = new Map<string, number>();
/** Recordings waiting for Gemini's free limit to reset (id -> when to try again). */
const heldUntil = new Map<string, number>();
/** Recordings he pressed Transcribe on that had to wait: done after the wait even if they're from before set-up. */
const askedFor = new Set<string>();
/**
 * The free limit is used up (not just busy): how long to wait, or 0. The daily one resets at midnight Pacific; when
 * one of Keystone's Gemini models is free sooner (it was only busy), that's soon enough.
 */
function limitWait(hub: Hub, msg: string, now: Date): number {
  if (/per-minute/i.test(msg)) return 0;
  const wait = /daily|per ?day/i.test(msg) ? restFor("daily quota", now) : /quota|resting right now/i.test(msg) ? 3600e3 : 0;
  if (!wait) return 0;
  const free = ((hub.gemini as { status?: () => { resting: { until: string }[] } } | undefined)?.status?.().resting ?? []).map((x) => Date.parse(x.until) - now.getTime()).filter((x) => x > 0);
  return Math.max(60_000, Math.min(wait, ...free));
}

const holding = (hub: Hub) => path.join(hub.cfg.stateDir, "walks");
const stamp = (d: Date) => `${d.toLocaleDateString("en-CA", { timeZone: "America/Denver" })} ${d.toLocaleTimeString("en-GB", { timeZone: "America/Denver", hour: "2-digit", minute: "2-digit" }).replace(":", "")}`;

export function walkMarkdown(w: { recordedAt: string; name: string }, n: WalkNotes): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- (none)");
  return `# Scope walk recording, ${new Date(w.recordedAt).toLocaleString("en-US", { timeZone: "America/Denver", weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}

Source: ${w.name} (recorded on Hunter's watch; transcribed by Gemini, so check anything that matters against the audio).

## Summary
${n.summary}

## By room
${n.rooms.length ? n.rooms.map((r) => `- **${r.room}**: ${r.notes}`).join("\n") : "- (none)"}

## Measurements said out loud
${list(n.measurements)}

## What the customer wants
${list(n.customerWants)}

## What Hunter said he'd do
${list(n.promises.map((p) => `${p.what}${p.due ? ` (by ${p.due})` : ""}`))}

## Transcript
${n.transcript}
${n.leftOut?.length ? `\n## Left out (not part of the walk)\n${list(n.leftOut)}\n` : ""}`;
}

/** A name no other recording has in the folder: "2026-12-21 1415 walk", then "2026-12-21 1415 walk (2)"... */
function freeBase(dir: string, base: string): string {
  const files = existsSync(dir) ? readdirSync(dir).map((f) => f.toLowerCase()) : [];
  for (let i = 1; ; i++) {
    const b = i === 1 ? base : `${base} (${i})`;
    if (!files.some((f) => f.startsWith(`${b.toLowerCase()}.`))) return b;
  }
}
/**
 * Notes this same recording already has in the folder that no recording in the list claims (its record was dropped or
 * became an error when it was done over): replaced, not left beside a second copy.
 */
function orphanedNotes(hub: Hub, dir: string, base: string, w: Walk): string | undefined {
  const claimed = new Set(walks(hub).filter((x) => x.id !== w.id && x.jobNumber === w.jobNumber).map((x) => x.notesFile));
  return readdirSync(dir).filter((f) => f.endsWith(".md") && (f === `${base}.md` || f.startsWith(`${base} (`)) && !claimed.has(`notes/walks/${f}`)).find((f) => readFileSync(path.join(dir, f), "utf8").includes(`\nSource: ${w.name} (recorded`));
}
/** Two recordings filed under one name by an older version: neither may take the other's files with it. */
const sharesFiles = (list: Walk[], w: Walk) => !!w.notesFile && list.some((x) => x.id !== w.id && x.jobNumber === w.jobNumber && x.notesFile === w.notesFile);
/** The copies of a recording's audio beside its notes ("<base>.m4a", "<base>.mp3"). */
const audioCopies = (base: string) => (existsSync(path.dirname(base)) ? readdirSync(path.dirname(base)).filter((f) => f.startsWith(`${path.basename(base)}.`) && AUDIO.test(f)).map((f) => path.join(path.dirname(base), f)) : []);

/** Changes the list as it is on disk now: recordings are filed, moved and removed while another is being worked on. */
function putWalk(hub: Hub, w: Walk) {
  const list = walks(hub), i = list.findIndex((x) => x.id === w.id);
  if (i >= 0) list[i] = w; else list.push(w);
  save(hub, list);
}

/**
 * Puts a processed recording in its job: the notes and a copy of the audio in notes/walks/. `own`: the notes this
 * same recording already has in the job (done over), which are replaced; another recording's never are.
 */
function fileToJob(hub: Hub, w: Walk, md: string, own?: string): Walk {
  const n = w.jobNumber!;
  const dir = hub.jobs.path(n, "notes", "walks");
  mkdirSync(dir, { recursive: true });
  const named = `${stamp(new Date(w.recordedAt))} walk`;
  const mine = own?.startsWith("notes/walks/") ? own : orphanedNotes(hub, dir, named, w);
  const base = mine ? path.basename(mine, ".md") : freeBase(dir, named);
  writeFileSync(path.join(dir, `${base}.md`), md);
  const whole = existsSync(w.file);
  if (whole) copyFileSync(w.file, path.join(dir, `${base}${path.extname(w.file).toLowerCase()}`));
  hub.jobs.log(n, `Walk recording filed: ${w.summary?.slice(0, 120) ?? w.name}`);
  return { ...w, status: "filed", notesFile: `notes/walks/${base}.md`, candidates: undefined, ...(whole ? { trimmed: undefined } : {}) };
}

/**
 * Looks for new recordings and processes each once. Returns what's new. Recordings still being written (changed in
 * the last minute) wait for the next pass.
 */
export async function scanWalks(hub: Hub, opts: { now?: Date; transcriber?: (file: string) => Promise<WalkNotes>; /** Process just this file, even if it's from before set-up. */ only?: string; /** With `only`: transcribe it again even though it's been done, keeping the job it's filed to. */ redo?: boolean } = {}): Promise<Walk[]> {
  const st = walksStatus(hub);
  if (!st.on) return [];
  const now = opts.now ?? new Date();
  const list = walks(hub);
  const seen = new Set(list.map((w) => w.id));
  const fresh: Walk[] = [];
  const files = readdirSync(st.dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && AUDIO.test(d.name)).map((d) => path.join(d.parentPath ?? (d as any).path ?? st.dir, d.name));
  for (const file of files) {
    const s = statSync(file);
    const id = `${path.basename(file)}:${s.size}`;
    if (opts.only && path.basename(file) !== opts.only) continue;
    const old = opts.only && opts.redo ? list.find((x) => x.id === id) : undefined;
    if ((seen.has(id) && !old) || skipReason(hub, s, now, !!opts.only || askedFor.has(id))) continue;
    if (!opts.only && (heldUntil.get(id) ?? 0) > now.getTime()) continue; // the free limit hasn't reset yet
    const at = recordedAt(path.basename(file), s.mtime);
    let w: Walk = { id, file, name: path.basename(file), recordedAt: at.toISOString(), status: "error", processedAt: now.toISOString() };
    try {
      hub.say(`Walk recording: transcribing ${w.name}…`);
      const notes = await (opts.transcriber ?? ((f) => transcribe(hub, f)))(file);
      if (!notes?.transcript?.trim()) throw new Error("Nothing could be heard in that recording.");
      // One speaker turn per line, however the AI laid it out.
      notes.transcript = notes.transcript.replace(/([.?!\]])\s+(?=(?:Hunter|Customer|Note|Adjuster|[A-Z][a-z]+):\s)/g, "$1\n");
      const md = walkMarkdown(w, notes);
      const match = old?.jobNumber && hub.jobs.exists(old.jobNumber) ? { jobNumber: old.jobNumber, why: old.why ?? "kept on its job", candidates: [] } : await matchWalk(hub, at, notes);
      // The minutes this took, Hunter may have removed this recording or moved it to another job: what he did stands.
      const all = walks(hub), cur = all.find((x) => x.id === id);
      const removed = (x: Walk) => x.status === "filed" && !x.jobNumber;
      if (cur && (!old || (removed(cur) && !removed(old)))) continue;
      const m = cur?.status === "filed" && cur.jobNumber && hub.jobs.exists(cur.jobNumber) ? { jobNumber: cur.jobNumber, why: cur.why ?? "kept on its job", candidates: [] } : match;
      w = { ...w, summary: notes.summary, promises: notes.promises, jobNumber: m.jobNumber, why: m.why, candidates: m.candidates, cuts: notes.cuts };
      if (m.jobNumber) {
        w = fileToJob(hub, w, md, cur?.jobNumber === m.jobNumber && !sharesFiles(all, cur) ? cur.notesFile : undefined);
        hub.say(`Walk recording filed to #${m.jobNumber} ${hub.jobs.get(m.jobNumber).name} (${m.why}).`);
      } else {
        mkdirSync(holding(hub), { recursive: true });
        const keep = cur?.status === "needs-job" && cur.notesFile ? cur.notesFile : path.join(holding(hub), `${freeBase(holding(hub), `${stamp(at)} ${path.basename(file)}`)}.md`);
        writeFileSync(keep, md);
        w = { ...w, status: "needs-job", notesFile: keep };
        hub.say(`Walk recording transcribed, but I couldn't tell which job it's for: pick one on the dashboard.`);
      }
    } catch (e) {
      const msg = (e as Error).message;
      // Gemini busy or the connection dropped: leave it for the next sync (up to 6 tries) instead of giving up.
      const wait = limitWait(hub, msg, now);
      // Doing one over didn't work: the notes it already has stay on the job, and so does its place in the list.
      const kept = old && walks(hub).find((x) => x.id === id);
      if (kept && kept.status !== "error") {
        const said = `Couldn't transcribe ${w.name} again: ${wait ? "Gemini's free limit is used up" : msg}. The notes it already had are kept; press Transcribe again later.`;
        hub.say(said);
        hub.notice?.(said);
        continue;
      }
      if (wait && !old) {
        if (opts.only) askedFor.add(id);
        // The free limit is used up: that's not this recording's fault, so it never counts toward giving up.
        heldUntil.set(id, now.getTime() + wait);
        hub.say(`Walk recording ${w.name}: Gemini's free limit is used up. Keystone will try it again ${wait > 2 * 3600e3 ? "after it resets at midnight Pacific" : "within a couple of hours"}.`);
        continue;
      }
      const tries = (retries.get(id) ?? 0) + 1;
      retries.set(id, tries);
      if (BUSY_RX.test(msg) && tries < 6) {
        hub.say(`Walk recording ${w.name}: Gemini is busy right now; Keystone will try it again at the next sync (try ${tries} of 5).`);
        continue;
      }
      w = { ...w, status: "error", error: msg };
      hub.say(`Walk recording ${w.name}: ${msg}`);
    }
    heldUntil.delete(id);
    askedFor.delete(id);
    fresh.push(w);
    putWalk(hub, w);
    // The job's copy of the audio, cut down to the walk (silences and what Gemini marked as not the walk).
    if (w.status === "filed" && !opts.transcriber) {
      const said = await trimWalkAudio(hub, w.id);
      if (said) hub.say(`${w.name}: ${said}`);
      Object.assign(w, { jobNumber: undefined, summary: undefined }, walks(hub).find((x) => x.id === w.id));
    }
  }
  return fresh;
}

/** Why a recording in the folder isn't being transcribed (or "" when it will be). */
function skipReason(hub: Hub, s: { size: number; mtimeMs: number }, now: Date, forced = false): string {
  if (s.size < 20_000) return "Too short (a few seconds): skipped as accidental.";
  if (now.getTime() - s.mtimeMs < 60_000) return "Just arrived: it's picked up at the next sync.";
  // Only recordings made after this was set up (the folder may hold years of voice memos).
  if (!forced && hub.cfg.walks.since && s.mtimeMs < Date.parse(hub.cfg.walks.since)) return "Recorded before walk recordings were connected. Press Transcribe to do it anyway.";
  return "";
}

/** Everything in the recordings folder, newest first, with what happened to each (for the Walks page). */
export function walkFolder(hub: Hub, now = new Date()): { name: string; at: string; sizeMb: number; walk?: Walk; waiting?: string }[] {
  const st = walksStatus(hub);
  if (!st.on) return [];
  const list = walks(hub);
  const files = readdirSync(st.dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && AUDIO.test(d.name)).map((d) => path.join(d.parentPath ?? (d as any).path ?? st.dir, d.name));
  return files
    .map((file) => {
      const s = statSync(file);
      const walk = list.find((w) => w.id === `${path.basename(file)}:${s.size}`);
      return { name: path.basename(file), at: (walk ? new Date(walk.recordedAt) : recordedAt(path.basename(file), s.mtime)).toISOString(), sizeMb: Math.round(s.size / 104857.6) / 10, walk, waiting: walk ? undefined : (heldUntil.get(`${path.basename(file)}:${s.size}`) ?? 0) > now.getTime() ? "Gemini's free limit is used up: it's tried again when that resets (midnight Pacific at the latest), or press Transcribe." : skipReason(hub, s, now) || "Waiting for the next sync." };
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 200);
}

/** A recording's notes (summary, rooms, transcript) as written to the job folder or the holding folder. */
export function walkNotesText(hub: Hub, id: string): string {
  const w = walks(hub).find((x) => x.id === id);
  if (!w?.notesFile) return "";
  const f = w.status === "filed" && w.jobNumber ? path.join(hub.jobs.folder(w.jobNumber), w.notesFile) : w.notesFile;
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

/** Moves a filed recording to a different job (it was matched to the wrong one). */
export function refileWalk(hub: Hub, id: string, jobNumber: number): Walk {
  const list = walks(hub);
  const i = list.findIndex((w) => w.id === id);
  if (i < 0) throw new Error("That recording isn't in the list any more.");
  const w = list[i];
  if (w.status === "needs-job") return fileWalk(hub, id, jobNumber);
  if (w.status !== "filed" || !w.jobNumber || !w.notesFile) throw new Error("That recording hasn't been transcribed yet.");
  if (!hub.jobs.exists(jobNumber)) throw new Error(`There's no job folder for #${jobNumber}.`);
  if (w.jobNumber === jobNumber) return w;
  const from = path.join(hub.jobs.folder(w.jobNumber), w.notesFile);
  const md = readFileSync(from, "utf8");
  const moved = fileToJob(hub, { ...w, jobNumber, why: "you picked the job" }, md);
  // The notes and every audio copy (the original's format and a trimmed .m4a) leave the old job.
  const oldBase = from.replace(/\.md$/, ""), oldDir = path.dirname(from);
  const newBase = path.join(hub.jobs.folder(jobNumber), moved.notesFile!.replace(/\.md$/, ""));
  // With the original gone from the recordings folder, the old job's copy is the only audio there is: it moves too.
  if (!existsSync(w.file)) for (const f of audioCopies(oldBase)) copyFileSync(f, newBase + path.extname(f));
  if (!sharesFiles(list, w)) for (const f of readdirSync(oldDir)) if (path.join(oldDir, f).startsWith(oldBase + ".")) rmSync(path.join(oldDir, f));
  hub.jobs.log(w.jobNumber, `Walk recording moved to #${jobNumber}`);
  list[i] = moved;
  save(hub, list);
  return moved;
}

/** Files a recording that was waiting for a job (picked on the dashboard). */
export function fileWalk(hub: Hub, id: string, jobNumber: number): Walk {
  const list = walks(hub);
  const i = list.findIndex((w) => w.id === id);
  if (i < 0) throw new Error("That recording isn't in the list any more.");
  if (!hub.jobs.exists(jobNumber)) throw new Error(`There's no job folder for #${jobNumber}.`);
  const w = list[i];
  if (w.status !== "needs-job" || !w.notesFile || !existsSync(w.notesFile)) throw new Error("That recording is already filed.");
  list[i] = fileToJob(hub, { ...w, jobNumber, why: "you picked the job" }, readFileSync(w.notesFile, "utf8"));
  save(hub, list);
  return list[i];
}

/** Tries a recording again (after an error), or drops one from the list (`forget`). */
export function retryWalk(hub: Hub, id: string, forget = false) {
  const list = walks(hub);
  const w = list.find((x) => x.id === id);
  if (!w) return;
  // Forgotten ones stay in the list (so they aren't picked up again) but out of sight.
  if (forget) save(hub, list.map((x) => (x.id === id ? { ...x, status: "filed" as const, jobNumber: undefined, candidates: undefined, error: undefined, summary: "(dismissed)" } : x)));
  else save(hub, list.filter((x) => x.id !== id));
}

// ---- cutting the job's copy of a recording down to the walk

let ffmpegFound: string | null | undefined;
/** ffmpeg (a free audio tool) on this PC: FFMPEG in .env, else one on the PATH. Null when there isn't one. */
export function ffmpegPath(): string | null {
  if (ffmpegFound !== undefined) return ffmpegFound;
  for (const c of [process.env.FFMPEG, "ffmpeg"].filter(Boolean) as string[]) {
    if (spawnSync(c, ["-hide_banner", "-version"], { timeout: 15_000 }).status === 0) return (ffmpegFound = c);
  }
  return (ffmpegFound = null);
}

/** A recording's length in seconds, from ffmpeg's own report. */
async function duration(ff: string, file: string): Promise<number> {
  const out = (await runFfmpeg(ff, ["-i", file], 30_000)).err;
  const m = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

/**
 * The audio filter that cuts a recording down to the walk: the stretches Gemini marked as not the walk, then every
 * silence longer than 4 seconds shortened to a second and a half (so pauses still sound natural).
 */
export function trimFilter(cuts: [number, number][] = []): string {
  const keep = cuts.length ? `aselect='not(${cuts.map(([a, b]) => `between(t,${a},${b})`).join("+")})',asetpts=N/SR/TB,` : "";
  return `${keep}silenceremove=start_periods=1:start_duration=0.5:start_threshold=-50dB:stop_periods=-1:stop_duration=4:stop_threshold=-50dB:stop_silence=1.5`;
}

/** Recordings being trimmed right now (one at a time each). */
const trimming = new Set<string>();

/**
 * Cuts the job's copy of a filed recording (the original in the recordings folder is never touched). It always starts
 * from the original, so pressing it again gives the same result; with the original gone, a copy that was already cut
 * only has its silences shortened (the times of what wasn't the walk no longer fit it). Says what came out; without
 * ffmpeg on the PC it leaves the copy whole and says so.
 */
export async function trimWalkAudio(hub: Hub, id: string): Promise<string> {
  const w = walks(hub).find((x) => x.id === id);
  if (!w || w.status !== "filed" || !w.jobNumber || !w.notesFile) return "";
  const ff = ffmpegPath();
  if (!ff) return "The audio copy wasn't trimmed: ffmpeg isn't on this PC (the notes already leave out what wasn't the walk).";
  if (trimming.has(id)) return "That recording is already being trimmed.";
  const base = path.join(hub.jobs.folder(w.jobNumber), w.notesFile.replace(/\.md$/, ""));
  const original = existsSync(w.file) && `${path.basename(w.file)}:${statSync(w.file).size}` === w.id;
  const copy = [path.extname(w.file).toLowerCase(), ".m4a"].map((e) => base + e).find((f) => existsSync(f));
  if (!original && !copy) return "";
  trimming.add(id);
  let moved = false;
  // (Worked on in the temp folder: the job's own files stay free to be moved or removed meanwhile.)
  const work = mkdtempSync(path.join(os.tmpdir(), "keystone-trim-"));
  try {
    const src = original ? w.file : path.join(work, `copy${path.extname(copy!)}`);
    if (!original) copyFileSync(copy!, src);
    const cuts = original || !w.trimmed ? w.cuts : undefined;
    const tmp = path.join(work, "trimmed.m4a"), out = `${base}.m4a`;
    const before = await duration(ff, src);
    const r = await runFfmpeg(ff, ["-y", "-loglevel", "error", "-i", src, "-vn", "-af", trimFilter(cuts), "-c:a", "aac", "-b:a", "64k", tmp], 20 * 60_000);
    if (!r.ok || !existsSync(tmp)) return `The audio copy couldn't be trimmed: ${(r.err || "ffmpeg failed").trim().split("\n").pop()}`;
    const after = await duration(ff, tmp);
    // A cut that leaves almost nothing means the silence level was wrong for this recording: keep the whole copy.
    if (before && after < Math.min(30, before * 0.1)) return "The audio copy was left whole: trimming would have left almost nothing.";
    // Moved to another job, done over or removed while this ran: leave what's there now alone.
    const now = walks(hub).find((x) => x.id === id);
    if (!now || now.jobNumber !== w.jobNumber || now.notesFile !== w.notesFile || now.processedAt !== w.processedAt) { moved = true; return ""; }
    copyFileSync(tmp, out);
    const wholeCopy = base + path.extname(w.file).toLowerCase();
    if (wholeCopy !== out && existsSync(wholeCopy)) rmSync(wholeCopy);
    const min = (x: number) => Math.round(x / 60);
    const said = before && after ? `Trimmed the audio from ${min(before)} to ${min(after)} min (${cuts?.length ? `${cuts.length} stretch${cuts.length === 1 ? "" : "es"} that weren't the walk and ` : ""}long silences cut).` : "Trimmed the audio (long silences cut).";
    putWalk(hub, { ...now, trimmed: said });
    return said;
  } finally {
    trimming.delete(id);
    rmSync(work, { recursive: true, force: true });
    // Its copy in the job it's in now still needs trimming (that was turned away while this ran).
    if (moved) trimWalkAudio(hub, id).then((said) => { if (said) hub.say(`${w.name}: ${said}`); }).catch((e) => hub.say(`${w.name}: the audio copy couldn't be trimmed (${(e as Error).message})`));
  }
}

/**
 * Takes a recording out of Keystone: its notes and audio copy come out of the job (or the holding folder), and it's
 * kept off the list from then on. The original in the recordings folder stays where it is.
 */
export function removeWalk(hub: Hub, idOrName: string): void {
  const list = walks(hub);
  let w = list.find((x) => x.id === idOrName);
  if (!w) {
    // Not transcribed yet: remember it so it's never picked up.
    const st = walksStatus(hub);
    const file = st.on ? readdirSync(st.dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && d.name === idOrName).map((d) => path.join(d.parentPath ?? (d as any).path ?? st.dir, d.name))[0] : undefined;
    if (!file) throw new Error("That recording isn't in the folder any more.");
    const s = statSync(file);
    list.push({ id: `${path.basename(file)}:${s.size}`, file, name: path.basename(file), recordedAt: recordedAt(path.basename(file), s.mtime).toISOString(), status: "filed", summary: "(removed)", processedAt: new Date().toISOString() });
    save(hub, list);
    return;
  }
  if (w.status === "filed" && w.jobNumber && w.notesFile && hub.jobs.exists(w.jobNumber)) {
    const base = path.join(hub.jobs.folder(w.jobNumber), w.notesFile.replace(/\.md$/, ""));
    const dir = path.dirname(base);
    if (!sharesFiles(list, w)) for (const f of existsSync(dir) ? readdirSync(dir) : []) if (path.join(dir, f).startsWith(base + ".")) rmSync(path.join(dir, f));
    hub.jobs.log(w.jobNumber, `Walk recording removed: ${w.name}`);
  } else if (w.notesFile && path.isAbsolute(w.notesFile) && existsSync(w.notesFile)) rmSync(w.notesFile);
  w = { ...w, status: "filed", jobNumber: undefined, notesFile: undefined, candidates: undefined, error: undefined, summary: "(removed)" };
  save(hub, list.map((x) => (x.id === w!.id ? w! : x)));
}

/** A job's walk notes, newest first (for the timeline and the Estimator's inputs). */
export function jobWalks(hub: Hub, n: number): { file: string; at: string; summary: string }[] {
  const dir = hub.jobs.path(n, "notes", "walks");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => {
      const text = readFileSync(path.join(dir, f), "utf8");
      const w = walks(hub).find((x) => x.jobNumber === n && x.notesFile === `notes/walks/${f}`);
      return { file: `notes/walks/${f}`, at: w?.recordedAt ?? statSync(path.join(dir, f)).mtime.toISOString(), summary: text.match(/## Summary\n([\s\S]*?)\n\n## /)?.[1]?.trim() ?? "" };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * After a recording is filed: offers a short note for the job's Homebase feed (editable), and Google Tasks for what
 * Hunter said he'd do. Both ask first; nothing is written without a yes.
 */
/** Stages a job is in before its first scope walk. A walk recorded from one of these was the initial walk. */
export const BEFORE_WALK = new Set(["Qualify", "Lead", "Scope Walk"]);

/**
 * The initial scope walk is done once its recording is filed, so the job moves on to Estimating in Homebase
 * (after a Yes, like every Homebase change). A job already past that point is left where it is.
 */
export async function offerEstimatingStage(hub: Hub, w: Walk): Promise<boolean> {
  if (w.status !== "filed" || !w.jobNumber) return false;
  const n = w.jobNumber;
  const from = (await hub.homebase.getJob(n).then((j) => j.stage).catch(() => "")) || hub.jobs.get(n).stage;
  if (!BEFORE_WALK.has(from)) return false;
  const name = hub.jobs.get(n).name;
  if (!(await hub.approver.confirm(`Move #${n} ${name} from ${from} to Estimating in Homebase?`, ["The scope walk is done: its recording was just filed to the job."]))) return false;
  await hub.homebase.setStage(n, "Estimating", from);
  hub.jobs.upsert(n, { stage: "Estimating", stageSince: new Date().toISOString() });
  hub.jobs.log(n, `Homebase: stage ${from} -> Estimating (scope walk recorded)`);
  hub.say(`Moved #${n} ${name} to Estimating in Homebase.`);
  return true;
}

export async function offerWalkFollowups(hub: Hub, w: Walk): Promise<void> {
  if (w.status !== "filed" || !w.jobNumber) return;
  await offerEstimatingStage(hub, w).catch((e) => hub.say(`Couldn't move #${w.jobNumber} to Estimating: ${(e as Error).message}`));
  if (!w.summary) return;
  const n = w.jobNumber;
  const day = new Date(w.recordedAt).toLocaleDateString("en-US", { timeZone: "America/Denver", weekday: "short", month: "short", day: "numeric" });
  const note = await confirmText(hub.approver, `Add this scope walk summary to Homebase #${n}?`, ["From your walk recording. Edit it if you like."], `Scope walk ${day}: ${w.summary}`);
  if (note) {
    await hub.homebase.addNote(n, { kind: "note", body: note });
    hub.jobs.log(n, `Homebase note: ${note.slice(0, 120)}`);
    hub.say(`Added the walk summary to Homebase #${n}.`);
  }
  const promises = (w.promises ?? []).filter((p) => p.what.trim()).slice(0, 8);
  if (promises.length && hub.tasks.connected()) {
    const { jobTaskTitle, withJobNote } = await import("./taskTitle.js");
    const titles = promises.map((p) => jobTaskTitle(hub.jobs.get(n).name, `${p.what.trim().replace(/\.$/, "")}${p.due ? ` (said: ${p.due})` : ""}`));
    if (await hub.approver.confirm(`Add ${titles.length === 1 ? "this task" : `these ${titles.length} tasks`} to Google Tasks? (things you said you'd do on the walk)`, titles)) {
      for (const title of titles) await hub.tasks.create({ title, notes: withJobNote("From the scope walk recording", n) });
      hub.say(`Added ${titles.length} task${titles.length === 1 ? "" : "s"} from the walk.`);
    }
  }
}
