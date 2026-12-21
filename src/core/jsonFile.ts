import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Keystone's own memory files (what's been handled, dismissed, sent...). They often sit in a Google Drive folder,
 * where a file can be cut short or locked for a moment, so nothing here ever takes an unreadable file for an empty one:
 * every save goes to a temporary file first and leaves a copy (<name>.bak), and a damaged file is put back from that
 * copy, or kept under <name>.damaged-<time> when there isn't one.
 */
let tell: (msg: string) => void = (m) => console.warn(m);
/** Where a repaired or damaged file is reported (Keystone's screen shows it). */
export function onJsonProblem(fn: (msg: string) => void): void { tell = fn; }

/** Keystone's own copies and set-aside files: never listed as a job's files. */
export const isKeptCopy = (name: string) => /\.json\.(bak|tmp|damaged-[\w-]+)$/i.test(name);

/** Google Drive and virus scanners hold a file for a moment; so does another program that has it open. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN", "EMFILE", "ENFILE", "UNKNOWN"]);
const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";
const sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
function retrying<T>(fn: () => T): T {
  for (const ms of [20, 60, 150, 300]) {
    try { return fn(); } catch (e) { if (!LOCKED.has(code(e))) throw e; sleep(ms); }
  }
  return fn();
}

/** Reads a file, waiting out a short lock. */
export const readText = (file: string) => retrying(() => readFileSync(file, "utf8"));

/** Files that were there but couldn't be read at all, and had no copy: nothing is saved over them until they can be. */
const unread = new Set<string>();
/** Whether the last read of this file failed, so what came back was only the fallback (don't remember it). */
export const unreadable = (file: string) => unread.has(file);
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** Moves a damaged file out of the way (nothing is deleted). Returns its new name. */
export function setAside(file: string): string {
  const to = `${file}.damaged-${stamp()}`;
  retrying(() => renameSync(file, to));
  return to;
}

/** Writes through a temporary file in the same folder, so a crash midway leaves the old file whole. */
export function writeText(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    retrying(() => writeFileSync(tmp, text));
    retrying(() => renameSync(tmp, file));
  } catch (e) {
    // Something keeps one of them open: the file can still be written in place (the copy in .bak covers a crash).
    if (!LOCKED.has(code(e))) throw e;
    writeFileSync(file, text);
    try { unlinkSync(tmp); } catch { /* left behind */ }
  }
}

const sameShape = (v: unknown, fallback: unknown) =>
  fallback === null || typeof fallback !== "object" || (v !== null && typeof v === "object" && Array.isArray(v) === Array.isArray(fallback));

/** The file's contents. Missing: the fallback. Damaged: put back from its copy, or set aside and the fallback. */
export function readJson<T>(file: string, fallback: T): T {
  const parse = (f: string): T => {
    const v = JSON.parse(readText(f).replace(/^\uFEFF/, ""));
    if (!sameShape(v, fallback)) throw new SyntaxError("not what Keystone keeps in it");
    return v as T;
  };
  let bad: unknown;
  try {
    const v = parse(file);
    unread.delete(file);
    return v;
  } catch (e) {
    if (code(e) === "ENOENT") return structuredClone(fallback);
    bad = e;
  }
  const name = path.basename(file), damaged = bad instanceof SyntaxError;
  let copy: { v: T } | null = null;
  try { copy = { v: parse(`${file}.bak`) }; } catch { /* no good copy */ }
  if (!damaged) {
    // It's there but can't be read right now (Drive is offline, say). Leave it alone.
    if (copy) return copy.v;
    if (!unread.has(file)) tell(`Keystone couldn't read one of its own files just now (${name}): ${(bad as Error).message}`);
    unread.add(file);
    return structuredClone(fallback);
  }
  try {
    const kept = path.basename(setAside(file));
    if (copy) {
      copyFileSync(`${file}.bak`, file);
      tell(`One of Keystone's own files (${name}) was damaged. It was put back from its copy.`);
    } else tell(`One of Keystone's own files (${name}) was damaged and had no copy, so it starts over. The damaged one is kept as ${kept}.`);
  } catch {
    unread.add(file); // it can't even be moved: not to be saved over until it can
  }
  return copy ? copy.v : structuredClone(fallback);
}

/** Saves the value (and the copy it can be put back from). */
export function writeJson(file: string, value: unknown, indent?: number): void {
  if (unread.has(file) && existsSync(file)) {
    // The value was built without what's in the file. Whole or still out of reach: leave it, the next read gets it.
    let damaged = false;
    try { JSON.parse(readText(file)); } catch (e) { damaged = e instanceof SyntaxError; }
    if (!damaged) throw new Error(`Keystone couldn't read one of its own files (${path.basename(file)}) a moment ago, so that wasn't saved. Please try again.`);
    setAside(file); // throws when it's still locked: better not saved than saved over
  }
  unread.delete(file);
  const text = JSON.stringify(value, null, indent);
  writeText(file, text);
  try { writeFileSync(`${file}.bak`, text); } catch { /* the file itself is saved */ }
}
