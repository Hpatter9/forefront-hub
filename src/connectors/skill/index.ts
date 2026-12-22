import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The forefront-estimate skill (in the estimator repo) does all the estimating. The agent runs it through the Skill
 * tool; Keystone's own code only calls its standalone scripts for deterministic steps (totals, the photo report).
 * Nothing here prices or scopes anything.
 */
export interface ScriptResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** "WRONG: Bathroom, ...: 640 SF ..." -> the lines themselves, from wherever the script printed them. */
export const wrongLines = (r: { stdout: string; stderr: string }) => [...`${r.stdout}\n${r.stderr}`.matchAll(/^WRONG:\s*(.+?)\s*$/gm)].map((m) => m[1]);

/** The skill refused the estimate: it lists what has to be fixed, and it made no documents. */
export class EstimateWrong extends Error {
  constructor(readonly wrong: string[]) {
    super(`The estimate has ${wrong.length === 1 ? "something" : `${wrong.length} things`} to fix before its documents can be made (nothing was rendered):\n${wrong.map((w) => `    - ${w}`).join("\n")}`);
  }
}

/** What check_estimate.py found: `wrong` has to be fixed, `look` is worth a look. */
export interface SkillCheck { wrong: string[]; look: string[] }

export interface ScopeTotal {
  title: string; // "Base Scope", "Optional — Pantry Repairs", or on a bid split by unit the unit ("Unit 101")
  customerTotal: number; // with markup: what the Reconstruction Estimate shows
  xactimateTotal: number; // no markup: what the Xactimate Estimate shows
}

export interface JobTotal { customerTotal: number; xactimateTotal: number; /** The no-markup total with every option in it. */ xactimateWithOptions: number }

export function addUp(scopes: ScopeTotal[], units: boolean): JobTotal | undefined {
  const sum = (list: ScopeTotal[], k: "customerTotal" | "xactimateTotal") => Math.round(list.reduce((t, s) => t + s[k], 0) * 100) / 100;
  const base = scopes.find((s) => s.title === "Base Scope");
  const counted = base ? [base] : units ? scopes.filter((s) => !s.title.startsWith("Optional — ")) : [];
  if (!counted.length || !(sum(counted, "customerTotal") > 0)) return undefined;
  return { customerTotal: sum(counted, "customerTotal"), xactimateTotal: sum(counted, "xactimateTotal"), xactimateWithOptions: sum(scopes, "xactimateTotal") };
}

export class EstimateSkill {
  constructor(readonly skillDir: string, private python: string) {}

  get scripts() {
    return path.join(this.skillDir, "scripts");
  }

  check(): string | null {
    if (!existsSync(path.join(this.skillDir, "SKILL.md"))) return `forefront-estimate skill not found at ${this.skillDir} (set ESTIMATOR_DIR in .env)`;
    if (!existsSync(path.join(this.scripts, "photo_report.py"))) return "The skill has no scripts/photo_report.py. Pull the latest estimator repo.";
    return null;
  }

  run(script: string, args: string[], cwd?: string): Promise<ScriptResult> {
    const [cmd, ...pre] = this.python.split(/\s+/);
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, [...pre, path.join(this.scripts, script), ...args], { cwd, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("error", reject);
      p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }

  /**
   * The skill's own check of an estimate (check_estimate.py). Null when it couldn't be run or didn't answer as it
   * should: no Python on this PC, an older copy of the skill, a crash.
   */
  async checkEstimate(estimateJson: string): Promise<SkillCheck | null> {
    if (!existsSync(path.join(this.scripts, "check_estimate.py"))) return null;
    const r = await this.run("check_estimate.py", [estimateJson]).catch(() => null);
    if (!r) return null;
    const wrong = wrongLines({ stdout: r.stdout, stderr: "" }), look = [...r.stdout.matchAll(/^LOOK:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    // It exits 1 only with something WRONG to show, and says so when there's nothing at all.
    const answered = r.code === 0 ? look.length > 0 || /Nothing wrong found/i.test(r.stdout) : r.code === 1 && wrong.length > 0;
    return answered ? { wrong, look } : null;
  }

  /** The totals render.py prints for estimate.json (rendered to a temp folder, so the job's PDFs aren't touched). */
  async totals(estimateJson: string): Promise<ScopeTotal[]> {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "hub-totals-"));
    try {
      const r = await this.run("render.py", [estimateJson, "--out", tmp, "--only", "estimate"]);
      if (r.code !== 0) {
        const wrong = wrongLines(r);
        throw wrong.length ? new EstimateWrong(wrong) : new Error(`render.py failed: ${r.stderr || r.stdout}`);
      }
      return parseTotals(r.stdout);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /**
   * What the job comes to: the base scope, or on one bid split by unit ("units": true) all the units together, as the
   * skill counts them. `withOptions` adds the optional scopes. Undefined when the printout can't be added up.
   */
  async jobTotal(estimateJson: string): Promise<JobTotal | undefined> {
    const scopes = await this.totals(estimateJson);
    return addUp(scopes, !!JSON.parse(readFileSync(estimateJson, "utf8")).units);
  }

  async photoReport(o: { picks: string; photosDir: string; estimateJson?: string; outDir: string; perPage?: number }): Promise<string> {
    const args = [o.picks, "--photos", o.photosDir, "--out", o.outDir];
    if (o.estimateJson && existsSync(o.estimateJson)) args.push("--estimate", o.estimateJson);
    if (o.perPage) args.push("--per-page", String(o.perPage));
    const r = await this.run("photo_report.py", args);
    const out = r.stdout.match(/^-> (.+)$/m)?.[1]?.trim();
    if (r.code !== 0 || !out) throw new Error(`photo_report.py failed: ${r.stderr || r.stdout}`);
    return out;
  }

  /**
   * Makes the skill visible to the agent: <hub>/.claude/skills/forefront-estimate -> the estimator repo's copy
   * (a junction on Windows, so no admin rights are needed). Pulling the estimator repo updates Keystone at once.
   */
  link(hubRoot: string): string {
    const dest = path.join(hubRoot, ".claude", "skills", "forefront-estimate");
    mkdirSync(path.dirname(dest), { recursive: true });
    if (existsSync(dest) || isLink(dest)) {
      if (isLink(dest) && path.resolve(readlinkSync(dest)) === path.resolve(this.skillDir)) return dest;
      rmSync(dest, { recursive: !isLink(dest), force: true });
    }
    symlinkSync(this.skillDir, dest, process.platform === "win32" ? "junction" : "dir");
    return dest;
  }
}

function isLink(p: string) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function parseTotals(stdout: string): ScopeTotal[] {
  const out: ScopeTotal[] = [];
  const re = /^(\S.*?): \$([\d,]+\.\d{2})\s+\(Xactimate-style, no markup: \$([\d,]+\.\d{2})\)/gm;
  for (const m of stdout.matchAll(re)) {
    out.push({ title: m[1], customerTotal: Number(m[2].replace(/,/g, "")), xactimateTotal: Number(m[3].replace(/,/g, "")) });
  }
  return out;
}
