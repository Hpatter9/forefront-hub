#!/usr/bin/env node
/**
 * Keystone's updater. Runs before Keystone starts (it's the first step of `npm run app`, so it runs however
 * Keystone is launched) and brings this folder up to the latest version on GitHub. Then it does the same for the
 * Estimator folder (ESTIMATOR_DIR, C:\Games\Estimator by default), because that's where the estimating skill lives
 * and Keystone reads it from there: a skill change on GitHub reaches the PC at the next Keystone start.
 *
 * It never stops Keystone from starting: offline, no git, anything odd, it says so and carries on with the version
 * that's here. And it never throws work away: if files here were edited by hand (or by another tool) it keeps
 * those edits where they don't clash with the update; where they do clash, the edits are set aside in git's stash
 * and named in the window. Commits made here that GitHub doesn't have are kept on a branch called local-backup-*.
 *
 * The libraries Keystone needs (npm install) are checked at every start, online or not, against a stamp of the last
 * install that worked (.hub/libraries.json), so an install that was cut off is done again. If the new version needs
 * libraries that won't download, Keystone goes back to the last version that had all of its own, so it still opens.
 *
 *   node scripts/update.mjs           update, then report
 *   node scripts/update.mjs --check   only look (Keystone only): exit code 10 when a newer version is waiting
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.KEYSTONE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const say = (m) => console.log(`[update] ${m}`);
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");

// On Hunter's PC only (or when asked): a developer's working copy is never touched.
if (process.env.KEYSTONE_NO_UPDATE === "1" || (process.platform !== "win32" && process.env.KEYSTONE_UPDATE !== "1")) process.exit(0);

function gitIn(dir) {
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 }).trim();
  const tryGit = (args) => { try { return { ok: true, out: git(args) }; } catch (e) { return { ok: false, out: String(e.stderr || e.message || "").trim() }; } };
  return { git, tryGit };
}
// "6c56f42, Dec 1 9:05 AM: what changed". Git on Windows has no "%-d" (no leading zero), so the zeros come off here;
// if the log can't be read, it says so rather than showing git's error as the version.
const about = (tryGit, rev) => {
  const r = tryGit(["log", "-1", "--format=%h, %cd: %s", "--date=format:%b %d %I:%M %p", rev]);
  if (r.ok && r.out) return r.out.replace(/^(\w+, \w{3}) 0?(\d+) 0?(\d+:)/, "$1 $2 $3");
  const plain = tryGit(["log", "-1", "--format=%h: %s", rev]);
  return plain.ok ? plain.out : String(rev).slice(0, 7);
};

/**
 * Brings `dir` up to `branch` on GitHub. If the copy is on another branch it is moved onto `branch` (its own
 * commits kept on a backup branch). Returns { ok, updated, changes, version, notes, from, to } or { ok:false, note }.
 */
function updateRepo(dir, branch, name) {
  const { git, tryGit } = gitIn(dir);
  const fetched = tryGit(["fetch", "--quiet", "origin", branch]);
  if (!fetched.ok) return { ok: false, note: `Couldn't reach GitHub (${fetched.out.split("\n")[0].slice(0, 120) || "no connection"}).` };
  const local = git(["rev-parse", "HEAD"]);
  const remote = git(["rev-parse", "FETCH_HEAD"]);
  const notes = [];
  const current = tryGit(["symbolic-ref", "--quiet", "--short", "HEAD"]).out;
  if (current !== branch) {
    // On another branch (or none): keep where it was, then carry on from the same commit under the right name.
    if (current) notes.push(`${name} was on the branch "${current}"; it now follows "${branch}" (the old branch is still there).`);
    else { git(["branch", "-f", `local-backup-${stamp}`, local]); notes.push(`${name} wasn't on a branch; where it was is kept on local-backup-${stamp}.`); }
    git(["checkout", "-q", "-B", branch, local]);
  }
  const behind = Number(tryGit(["rev-list", "--count", `${local}..${remote}`]).out || 0);
  if (!behind) return { ok: true, updated: false, version: about(tryGit, local), notes };
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
  const ahead = !tryGit(["merge-base", "--is-ancestor", local, remote]).ok;
  let stashed = false; // hand edits put away and not back yet
  try {
    if (ahead) {
      // Commits here that GitHub doesn't have: keep them on a branch, then take GitHub's version.
      git(["branch", "-f", `local-backup-${stamp}`, local]);
      if (dirty) { git(["stash", "push", "-m", `keystone-auto ${stamp}`]); stashed = true; }
      git(["reset", "--hard", remote]);
      stashed = false;
      notes.push(`This copy had its own commits; they're kept on the branch local-backup-${stamp}.`);
      if (dirty) notes.push(`Hand edits were set aside (git stash, "keystone-auto ${stamp}").`);
    } else {
      // The usual case. Works as-is when hand edits don't touch the files the update changes.
      let ff = tryGit(["merge", "--ff-only", "--quiet", remote]);
      if (!ff.ok && dirty) {
        git(["stash", "push", "-m", `keystone-auto ${stamp}`]);
        stashed = true;
        ff = tryGit(["merge", "--ff-only", "--quiet", remote]);
        if (!ff.ok) throw new Error(ff.out);
        stashed = false;
        // Put the edits back on top of the new version; where they clash, the new version wins and the edits stay in the stash.
        const pop = tryGit(["stash", "pop"]);
        if (!pop.ok) {
          git(["reset", "--hard", "--quiet", "HEAD"]); // back to the clean new version; the edits are still in the stash
          notes.push(`Some files here had been edited and clashed with the update: ${dirty.split("\n").map((l) => l.trim().replace(/^\S+\s+/, "")).slice(0, 6).join(", ")}. The update was used; the edits are set aside (git stash, "keystone-auto ${stamp}").`);
        }
      } else if (!ff.ok) throw new Error(ff.out);
    }
  } catch (e) {
    if (stashed) tryGit(["stash", "pop"]); // no new version after all: the edits go back where they were
    return { ok: false, note: `The update didn't go in: ${String(e.message).split("\n")[0].slice(0, 200)}.` };
  }
  return { ok: true, updated: true, changes: behind, version: about(tryGit, remote), notes, from: local, to: remote };
}

// ---- 1. Keystone itself ----
const librariesFile = path.join(root, ".hub", "libraries.json");
/** What Keystone's libraries should be, boiled down to one value ("" when this folder has no list of them). */
function librariesHash() {
  const files = ["package.json", "package-lock.json"].map((f) => path.join(root, f)).filter((f) => existsSync(f));
  if (!files.length) return "";
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(f));
  return h.digest("hex");
}
function lastInstall() { try { return JSON.parse(readFileSync(librariesFile, "utf8")) ?? {}; } catch { return {}; } }
function saveInstall(o) { try { mkdirSync(path.dirname(librariesFile), { recursive: true }); writeFileSync(librariesFile, JSON.stringify(o, null, 1)); } catch { /* checked again next start */ } }
const librariesDiffer = (tryGit, a, b) => { const d = tryGit(["diff", "--name-only", a, b, "--", "package.json", "package-lock.json"]); return d.ok && !!d.out; };

/** Puts this folder back on `commit`, hand edits kept. Returns what to add to the message, or null when it couldn't. */
function goBack(tryGit, commit) {
  // --keep leaves hand edits alone, and refuses (changing nothing) when a file it must change was edited: often just
  // package-lock.json, which npm itself rewrites. Then the edits step aside and go back on top.
  if (tryGit(["reset", "--keep", commit]).ok) return "";
  if (!tryGit(["stash", "push", "-m", `keystone-auto ${stamp} (going back)`]).ok) return null;
  if (!tryGit(["reset", "--hard", "--quiet", commit]).ok) { tryGit(["stash", "pop"]); return null; }
  if (tryGit(["stash", "pop"]).ok) return "";
  tryGit(["reset", "--hard", "--quiet", "HEAD"]);
  return ` Hand edits that didn't fit it were set aside (git stash, "keystone-auto ${stamp} (going back)").`;
}

/**
 * Makes sure the libraries this version needs are installed: does nothing when the last install that worked was for
 * the same list. `from` is the version before this start's update. Returns "" or what to tell Hunter. If they won't
 * install and an earlier version had all of its own, the folder goes back to that version (tried again next start).
 */
function installLibraries({ tryGit, from = "", offline = false } = {}) {
  const want = librariesHash();
  if (!want) return "";
  const head = tryGit ? tryGit(["rev-parse", "HEAD"]) : { ok: false, out: "" };
  const commit = head.ok ? head.out : "";
  const had = lastInstall();
  if (had.hash === want) { if (commit && had.commit !== commit) saveInstall({ hash: want, commit }); return ""; }
  if (!had.commit && from && commit && librariesDiffer(tryGit, from, commit)) had.commit = from;
  // From here until it works the libraries may be half changed (the window closed partway), so the stamp says "not
  // known to be right" and keeps only the version to go back to.
  saveInstall({ hash: "", commit: had.commit });
  say("Installing what this version needs (a minute or so)...");
  // A connection that hangs is given up on after a minute, not npm's five (Keystone is waiting to start).
  const install = (quick) => spawnSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", "--fetch-timeout=60000", ...(quick ? ["--prefer-offline", "--fetch-retries=0"] : ["--fetch-retries=1"])], { cwd: root, stdio: "inherit", shell: true }).status === 0;
  if (install(offline)) { saveInstall({ hash: librariesHash(), commit }); return ""; }
  if (had.commit && commit && had.commit !== commit && librariesDiffer(tryGit, had.commit, commit)) {
    const back = goBack(tryGit, had.commit);
    if (back !== null) {
      // An earlier install was cut off, so the old version's own libraries may be short too: put them right if it can.
      if (!had.hash && install(true)) saveInstall({ hash: librariesHash(), commit: had.commit });
      return `The new version needs parts that didn't download, so Keystone went back to the version it had. It tries again at the next start.${back}`;
    }
  }
  return "Some of Keystone's parts didn't install. It tries again at the next start; if Keystone doesn't open, run Setup Forefront Hub.";
}

function updateKeystone() {
  const record = (o) => { try { mkdirSync(path.join(root, ".hub"), { recursive: true }); writeFileSync(path.join(root, ".hub", "update.json"), JSON.stringify({ at: new Date().toISOString(), ...o }, null, 1)); } catch { /* not important */ } };
  const installOnly = () => { if (check) return; const note = installLibraries(); if (note) { say(note); record({ ok: false, note }); } };
  if (!existsSync(path.join(root, ".git"))) { if (!check) say("This folder isn't a git copy, so it can't update itself."); return installOnly(); }
  const { tryGit } = gitIn(root);
  if (!tryGit(["--version"]).ok) { if (!check) say("Git isn't installed, so Keystone can't update itself. Run Setup Forefront Hub once."); return installOnly(); }
  const branch = process.env.KEYSTONE_BRANCH || "main";
  if (check) {
    if (!tryGit(["fetch", "--quiet", "origin", branch]).ok) return;
    const behind = Number(tryGit(["rev-list", "--count", `HEAD..FETCH_HEAD`]).out || 0);
    if (behind) process.exit(10);
    return;
  }
  const r = updateRepo(root, branch, "Keystone");
  const parts = installLibraries({ tryGit, from: r.from, offline: !r.ok });
  if (!r.ok) { say(`${r.note} Starting the version that's here.`); if (parts) say(parts); record({ ok: false, note: [r.note, parts].filter(Boolean).join(" ") }); return; }
  if (parts) { for (const n of r.notes) say(n); say(parts); record({ ok: false, note: parts, version: about(tryGit, "HEAD"), notes: r.notes }); return; }
  if (!r.updated) { say(`Keystone is up to date (${r.version}).`); record({ ok: true, updated: false, version: r.version }); return; }
  say(`Updated: ${r.changes} change${r.changes === 1 ? "" : "s"}. Now at ${r.version}.`);
  for (const n of r.notes) say(n);
  record({ ok: true, updated: true, changes: r.changes, version: r.version, notes: r.notes });
}

// ---- 2. The Estimator folder (the estimating skill) ----
function envValue(key) {
  if (process.env[key]) return process.env[key];
  try {
    const m = readFileSync(path.join(root, ".env"), "utf8").match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch { return ""; }
}
function updateEstimator() {
  const dir = envValue("ESTIMATOR_DIR") || (process.platform === "win32" ? "C:\\Games\\Estimator" : path.join(root, "..", "estimator"));
  if (!existsSync(dir)) return;
  const { git, tryGit } = gitIn(dir);
  const url = process.env.ESTIMATOR_REPO_URL || "https://github.com/Hpatter9/estimator.git";
  if (!existsSync(path.join(dir, ".git"))) {
    // A downloaded copy: make it a git copy of GitHub's, so it can update from now on. Files that differ from
    // GitHub's are set aside in git's stash first; the app's own data, settings and Python setup are left alone.
    try {
      git(["init", "-q"]);
      git(["remote", "add", "origin", url]);
    } catch (e) { say(`The skill folder (${dir}) couldn't be set up to update: ${String(e.message).split("\n")[0].slice(0, 160)}`); return; }
  }
  // GitHub's default branch is the one that counts.
  const head = tryGit(["ls-remote", "--symref", "origin", "HEAD"]);
  if (!head.ok) {
    // A private repo this PC hasn't signed in to looks like "not found" / "authentication failed".
    const locked = /not found|authentication|could not read username|403|terminal prompts disabled/i.test(head.out);
    say(locked
      ? "Estimating skill: GitHub needs this PC signed in to download updates (the skill's repo is private). Double-click Connect GitHub once. Using the copy that's here."
      : "Couldn't reach GitHub for the estimating skill. Using the copy that's here.");
    return;
  }
  const branch = process.env.ESTIMATOR_BRANCH || (head.out.match(/ref: refs\/heads\/(\S+)\s+HEAD/) || [])[1] || "main";
  if (!tryGit(["rev-parse", "--verify", "--quiet", "HEAD"]).ok) {
    // Freshly made git copy with no history yet: line it up with GitHub's version.
    const f = tryGit(["fetch", "--quiet", "origin", branch]);
    if (!f.ok) { say(`Couldn't reach GitHub for the estimating skill. Using the copy that's here.`); return; }
    git(["reset", "-q", "FETCH_HEAD"]);
    git(["checkout", "-q", "-B", branch]);
    const differs = git(["status", "--porcelain", "--untracked-files=no"]);
    if (differs) { git(["stash", "push", "-q", "-m", `keystone-auto ${stamp} (before the first update)`]); }
    say(`Estimating skill: the folder is now kept up to date from GitHub (${about(tryGit, "HEAD")}).${differs ? ` Files that were different here are set aside (git stash, "keystone-auto ${stamp}").` : ""}`);
    return;
  }
  // Xactimate's price files live only on this PC (loaded from Downloads, never on GitHub): kept safe across the update,
  // so an update that stops tracking them (or sets aside local changes) never takes this PC's prices away.
  const refs = path.join(dir, "skill", "forefront-estimate", "references");
  const keep = ["xactimate_prices.csv", "component_costs.csv", "trade_summary.csv"].map((f) => path.join(refs, f)).filter((f) => existsSync(f)).map((f) => [f, readFileSync(f)]);
  const r = updateRepo(dir, branch, "The skill folder");
  for (const [f, data] of keep) { try { if (!existsSync(f) || !readFileSync(f).equals(data)) writeFileSync(f, data); } catch { /* next start */ } }
  if (!r.ok) { say(`Estimating skill: ${r.note} Using the copy that's here.`); return; }
  for (const n of r.notes) say(n);
  if (!r.updated) { say(`Estimating skill is up to date (${r.version}).`); return; }
  say(`Estimating skill updated: ${r.changes} change${r.changes === 1 ? "" : "s"}. Now at ${r.version}.`);
  const changed = tryGit(["diff", "--name-only", r.from, r.to]).out.split("\n");
  const py = path.join(dir, ".venv", process.platform === "win32" ? "Scripts\\python.exe" : "bin/python");
  if (changed.includes("requirements.txt") && existsSync(py)) spawnSync(py, ["-m", "pip", "install", "-r", "requirements.txt", "--quiet", "--disable-pip-version-check"], { cwd: dir, stdio: "inherit" });
}

/**
 * The skill's price history as Keystone last rebuilt it from this PC's own estimates (src/workflows/priceUpkeep.ts).
 * When an update puts GitHub's copy of any of it back, the "rebuilt on" date is cleared, so it's rebuilt after the next
 * sync instead of up to a month later.
 */
function priceHistory() {
  const refs = path.join(envValue("ESTIMATOR_DIR") || (process.platform === "win32" ? "C:\\Games\\Estimator" : path.join(root, "..", "estimator")), "skill", "forefront-estimate", "references");
  return ["price_book.csv", "common_items.md", "price_book_info.json"].map((f) => { try { return readFileSync(path.join(refs, f), "utf8"); } catch { return ""; } });
}
function rebuildPricesIfChanged(before) {
  const after = priceHistory();
  if (before.every((t, i) => t === after[i])) return;
  const f = path.join(root, ".hub", "price-upkeep.json");
  try {
    const s = JSON.parse(readFileSync(f, "utf8"));
    if (!s.refreshedAt) return;
    delete s.refreshedAt;
    writeFileSync(f, JSON.stringify(s, null, 1));
    say("The update changed the skill's price book. Keystone rebuilds it from your estimates after its next sync.");
  } catch { /* never rebuilt here: the first sync does it */ }
}

// Whatever goes wrong here, Keystone still starts.
try { updateKeystone(); }
catch (e) { say(`Keystone couldn't update (${String(e.message).split("\n")[0].slice(0, 160)}). Starting the version that's here.`); }
if (!check && gitIn(root).tryGit(["--version"]).ok) {
  const prices = priceHistory();
  try { updateEstimator(); }
  catch (e) { say(`Estimating skill: couldn't update (${String(e.message).split("\n")[0].slice(0, 160)}). Using the copy that's here.`); }
  rebuildPricesIfChanged(prices);
}
process.exit(0);
