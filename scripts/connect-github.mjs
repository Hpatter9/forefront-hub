#!/usr/bin/env node
/**
 * "Connect GitHub": signs this PC in to GitHub once, so Keystone can keep downloading the estimating skill now that
 * its repo (Hpatter9/estimator) is private. Git for Windows' own sign-in window opens (a browser page); the login is
 * kept by Windows' Credential Manager, never by Keystone.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = (k) => {
  if (process.env[k]) return process.env[k];
  try { const m = readFileSync(path.join(root, ".env"), "utf8").match(new RegExp(`^\\s*${k}\\s*=\\s*(.*)$`, "m")); return m ? m[1].trim().replace(/^["']|["']$/g, "") : ""; } catch { return ""; }
};
const dir = env("ESTIMATOR_DIR") || (process.platform === "win32" ? "C:\\Games\\Estimator" : path.join(root, "..", "estimator"));
if (!existsSync(path.join(dir, ".git"))) {
  console.log(`The estimating skill folder (${dir}) isn't set up for updates yet. Start Keystone once, then run this again.`);
  process.exit(1);
}
console.log("Connecting this PC to GitHub so Keystone can keep the estimating skill up to date.");
console.log("A GitHub sign-in window will open: sign in with the GitHub account that owns Hpatter9/estimator.\n");
const r = spawnSync("git", ["-C", dir, "-c", "credential.interactive=always", "fetch", "origin"], { stdio: "inherit" });
if (r.status === 0) console.log("\nDone: this PC can download skill updates. Start Keystone as usual.");
else console.log("\nThat didn't work. Make sure you signed in with the GitHub account that owns the estimator, then run Connect GitHub again.");
process.exit(r.status ?? 1);
