import path from "node:path";

/**
 * The estimating skill's scripts an AI may run through Keystone, and where each one writes. What they decide is the
 * skill's business; this only keeps what they write inside the job folder and off the files that matter.
 * (read_esx.py is left out: DocuSketch's .ESX is encrypted.)
 */
export const SCRIPTS = [
  "read_scan.py", "read_xactimate.py", "price_lookup.py", "check_estimate.py", "labor_minimums.py", "render.py", "entry_sheet.py",
  "photo_sheets.py", "photo_report.py", "highlight_room.py", "compare_versions.py", "compare_estimates.py", "supplement_pdf.py",
];

export const inside = (file: string, dir: string) => {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export interface Output { file: string; kind: "folder" | "file" }

/** "--out=x" as "--out", "x", and argparse's shortened flags ("--ou") spelled out, so nothing slips past the checks. */
export function plainArgs(args: string[]): string[] {
  const long = ["--out", "--json"];
  return args.flatMap((a) => {
    const m = a.match(/^(--[a-z-]+)(?:=([\s\S]*))?$/i);
    if (!m) return [a];
    const flag = m[1].length > 2 ? long.find((f) => f.startsWith(m[1])) ?? m[1] : m[1];
    return m[2] === undefined ? [flag] : [flag, m[2]];
  });
}

/** Where a script is about to write (args from `plainArgs`). */
export function outputs(script: string, args: string[]): Output[] {
  const after = (flag: string) => args.flatMap((a, i) => (a === flag && args[i + 1] !== undefined ? [args[i + 1]] : []));
  const out: Output[] = after("--out").map((file) => ({ file, kind: script === "compare_estimates.py" ? "file" : "folder" }));
  // (For the other scripts --json is a switch: print as JSON.)
  if (script === "read_scan.py" || script === "read_xactimate.py") out.push(...after("--json").map((file) => ({ file, kind: "file" as const })));
  if (script === "highlight_room.py" && args[2] !== undefined) out.push({ file: args[2], kind: "file" });
  return out;
}

/** Why a script may not write there, in plain words; null when it's fine. */
export function outputProblem(script: string, args: string[], cwd: string, jobDir: string): string | null {
  for (const o of outputs(script, args)) {
    const full = path.resolve(cwd, o.file), name = path.basename(full);
    if (!inside(full, jobDir)) return `Files can only be written inside this job's folder, not ${o.file}.`;
    if (o.kind === "folder") continue;
    if (/^(estimate|supplement|job)\.json$/i.test(name) || (script !== "highlight_room.py" && !/\.json$/i.test(name))) return `${script} can't write over ${name}. Give it another name, like notes/${script.replace(/\.py$/, "")}.json.`;
    if (args.filter((a) => !a.startsWith("-") && path.resolve(cwd, a) === full).length > 1) return `${script} would write over the file it reads (${o.file}). Give the result another name.`;
  }
  return null;
}

/** How an AI has to read what these scripts say, the same for every writer. */
export const SCRIPT_RULES = `- "Exit code 1" from a script means it did not do its job. render.py checks the estimate first: when it prints WRONG lines it made nothing, and any PDFs in the folder are still the old ones. Fix those lines in estimate.json and render again. If you can't settle one, stop and give Hunter the WRONG lines word for word; never say the estimate is done, and never quote totals from old PDFs.
- read_xactimate.py ending with exit code 1 means its totals don't match the printed ones: don't use that JSON (read the PDF itself and say so). supplement_pdf.py ending with "FIX FIRST" or "ASK HUNTER" wrote nothing: ask Hunter those questions. Only his own answer counts as his yes.
- Ask Hunter the skill's questions that change the price before you write or render anything, and wait for his answers.`;
