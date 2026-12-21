import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { safeFileName } from "../core/fileName.js";
import { hostname } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadConfig } from "../core/config.js";
import { setEnv } from "./connect.js";

/**
 * Move data to Google Drive: puts the job folders and Keystone's own data in a Google Drive folder that Google Drive
 * for desktop keeps in sync, so they're in the cloud (and on any PC signed into the same Drive). The keys and logins
 * (.env, auth/) and this computer's Python tools stay on the laptop. Nothing is deleted: the old folders stay where
 * they are as a backup, and Keystone simply starts using the Drive copies (JOBS_ROOT and HUB_DATA_DIR in .env).
 */

/** What isn't copied into Drive: tools built for this computer, and the record of this computer's updates. */
const LOCAL_ONLY = new Set(["iphone-tools", "update.json", "libraries.json", "keystone-in-use.json"]);

/** The "My Drive" folders Google Drive for desktop shows (one drive letter per Google account), plus shared drives. */
export function driveFolders(letters = "DEFGHIJKLMNOPQRSTUVWXYZ"): string[] {
  const out: string[] = [];
  for (const l of letters) {
    for (const name of ["My Drive", "Shared drives"]) {
      const p = `${l}:\\${name}`;
      try { if (existsSync(p) && statSync(p).isDirectory()) out.push(p); } catch { /* not there */ }
    }
  }
  return out;
}

const isEmpty = (dir: string) => !existsSync(dir) || readdirSync(dir).filter((f) => !f.startsWith(".")).length === 0;

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(q)).trim(); } finally { rl.close(); }
}

export interface CopyReport { copied: number; /** Already in Drive, but this PC's copy was changed since and is different. */ newer: { from: string; to: string }[]; renamed: { from: string; to: string }[]; failed: { file: string; why: string }[] }

/**
 * Copies `from` into `to`, one file at a time, never replacing a file that's already there (a second PC adding to the
 * same Drive, or running the move again after it stopped). A name Google Drive's drive refuses (ending in a dot, a
 * Windows device name, ...) is given a safe one; a file that still can't be copied is listed and the rest carry on.
 * Files where this PC has the newer, different copy are listed too (`newer`), for Hunter to decide.
 */
export function copyInto(from: string, to: string, skip: Set<string> = new Set()): CopyReport {
  const r: CopyReport = { copied: 0, newer: [], renamed: [], failed: [] };
  if (!existsSync(from)) return r;
  const walk = (src: string, dest: string, top: boolean) => {
    let names: string[];
    try { names = readdirSync(src); } catch (e) { r.failed.push({ file: src, why: (e as Error).message }); return; }
    try { mkdirSync(dest, { recursive: true }); } catch (e) { r.failed.push({ file: src, why: (e as Error).message }); return; }
    for (const name of names) {
      if (top && skip.has(name)) continue;
      const s = path.join(src, name);
      const safe = safeFileName(name);
      if (safe !== name) r.renamed.push({ from: s, to: safe });
      const d = path.join(dest, safe);
      try {
        if (statSync(s).isDirectory()) { walk(s, d, false); continue; }
        if (existsSync(d)) { if (newerHere(s, d)) r.newer.push({ from: s, to: d }); continue; }
        copyFileSync(s, d);
        r.copied++;
      } catch (e) {
        r.failed.push({ file: s, why: (e as Error).message });
      }
    }
  };
  walk(from, to, true);
  return r;
}

function newerHere(s: string, d: string): boolean {
  const a = statSync(s), b = statSync(d);
  if (a.mtimeMs <= b.mtimeMs) return false;
  return a.size !== b.size || !readFileSync(s).equals(readFileSync(d));
}

/** Puts this PC's newer files over the Drive copies, keeping each Drive copy beside it as "<name>.drive-copy-<stamp>". */
export function useNewer(files: CopyReport["newer"], stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")): { replaced: number; failed: CopyReport["failed"] } {
  const out = { replaced: 0, failed: [] as CopyReport["failed"] };
  for (const f of files) {
    try {
      copyFileSync(f.to, `${f.to}.drive-copy-${stamp}`);
      copyFileSync(f.from, f.to);
      out.replaced++;
    } catch (e) { out.failed.push({ file: f.from, why: (e as Error).message }); }
  }
  return out;
}

async function keystoneRunning(): Promise<boolean> {
  try { await fetch("http://127.0.0.1:4317/api/status", { signal: AbortSignal.timeout(1500) }); return true; } catch { return false; }
}

export async function moveToDrive(given?: string) {
  const cfg = loadConfig();
  console.log("Moving Keystone's job folders and data into Google Drive.\n");
  if (await keystoneRunning()) throw new Error("Keystone is open. Close its black window first, then run Move data to Google Drive again.");

  let base = given?.trim() || "";
  if (!base) {
    const found = driveFolders();
    if (!found.length) {
      console.log("Google Drive for desktop isn't on this PC yet (no \"My Drive\" folder found).");
      console.log("1. Install it from https://www.google.com/drive/download/ and sign in with your WORK account");
      console.log("   (hunter@forefrontteam.com): customer files belong in Forefront's Drive.");
      console.log("2. Wait until it shows a Google Drive folder in File Explorer, then run Move data to Google Drive again.");
      return;
    }
    console.log("Google Drive folders on this PC (File Explorer shows which Google account each letter is):");
    found.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
    const pick = found.length === 1 ? "1" : await ask(`\nWhich one is your work account's Drive? Type the number and press Enter: `);
    base = found[Number(pick) - 1] ?? "";
    if (!base) throw new Error("No folder picked; nothing was changed.");
  }
  const root = path.join(base, "Keystone");
  const jobs = path.join(root, "Jobs"), data = path.join(root, "Data");
  const already = !isEmpty(jobs) || !isEmpty(data);
  console.log(`\nKeystone will keep:\n  job folders in   ${jobs}\n  its own data in  ${data}`);
  console.log("Your keys and logins (.env, auth) and this PC's tools stay on this computer, as now.");
  if (already) console.log("\nThat Google Drive folder already has Keystone data (from another PC?). Files there are kept; only files it doesn't have are added from this PC.");
  if (!/^y/i.test(await ask("\nGo ahead? Type Y and press Enter: "))) return console.log("Nothing was changed.");

  const fromJobs = cfg.jobsRoot, fromData = cfg.stateDir;
  const sameJobs = path.resolve(fromJobs) === path.resolve(jobs), sameData = path.resolve(fromData) === path.resolve(data);
  console.log("\nCopying (Google Drive uploads in the background; big job folders can take a while to finish uploading)...");
  const none: CopyReport = { copied: 0, newer: [], renamed: [], failed: [] };
  const rJobs = sameJobs ? none : copyInto(fromJobs, jobs);
  const rData = sameData ? none : copyInto(fromData, data, LOCAL_ONLY);
  const renamed = [...rJobs.renamed, ...rData.renamed], failed = [...rJobs.failed, ...rData.failed];
  if (renamed.length) {
    console.log(`\n${renamed.length} name${renamed.length === 1 ? "" : "s"} Google Drive won't take ${renamed.length === 1 ? "was" : "were"} changed slightly in the Drive copy:`);
    for (const x of renamed.slice(0, 15)) console.log(`  ${path.basename(x.from)}  ->  ${x.to}`);
    if (renamed.length > 15) console.log(`  ...and ${renamed.length - 15} more`);
  }
  if (failed.length) {
    console.log(`\n${failed.length} file${failed.length === 1 ? "" : "s"} couldn't be copied (still safe in the old folder):`);
    for (const x of failed.slice(0, 15)) console.log(`  ${x.file}\n    ${x.why}`);
    if (failed.length > 15) console.log(`  ...and ${failed.length - 15} more`);
    // A few odd files don't hold the move up; many failing means something's wrong with Drive, so don't switch.
    if (failed.length > 20) {
      console.log("\nThat's too many to switch over safely. Nothing was changed in Keystone's settings: it still uses the old folders.");
      console.log("Check that Google Drive for desktop is running and has space, then run Move data to Google Drive again (it picks up where it stopped).");
      return;
    }
  }
  // A move done again after more work here: the Drive copies from the first try can be older than this PC's files.
  const newer = [...rJobs.newer, ...rData.newer];
  if (newer.length) {
    const one = newer.length === 1;
    console.log(`\n${newer.length} file${one ? " is" : "s are"} newer on this PC than the cop${one ? "y" : "ies"} already in Google Drive:`);
    for (const x of newer.slice(0, 15)) console.log(`  ${x.from}`);
    if (newer.length > 15) console.log(`  ...and ${newer.length - 15} more`);
    const a = await ask("\nUse this PC's newer files? (The Drive copies are kept beside them.) Type Y to use this PC's, N to keep Drive's, or just press Enter to stop: ");
    if (/^y/i.test(a)) {
      const u = useNewer(newer);
      if (u.failed.length) {
        console.log(`\n${u.failed.length} couldn't be replaced:`);
        for (const x of u.failed.slice(0, 15)) console.log(`  ${x.file}\n    ${x.why}`);
        console.log("\nKeystone's settings weren't changed: it still uses the old folders. Run Move data to Google Drive again in a few minutes.");
        return;
      }
    } else if (!/^n/i.test(a)) {
      console.log("Stopped. Keystone's settings weren't changed: it still uses the old folders.");
      return;
    }
  }
  setEnv({ JOBS_ROOT: jobs, HUB_DATA_DIR: data });
  console.log(`\nDone: ${rJobs.copied} job files and ${rData.copied} data files copied. Keystone now uses the Google Drive folders.`);
  console.log(`The old copies are still in ${fromJobs} and ${fromData} as a backup; delete them yourself once you're happy.`);
  console.log("Open Keystone as usual. Only run Keystone on one PC at a time: two at once would both write the same files.");
  console.log(`(This PC: ${hostname()}.)`);
}
