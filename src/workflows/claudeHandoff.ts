import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isForInsurance, isSupplementRequest, latestSupplement } from "../core/estimateNames.js";
import type { Hub } from "../hub.js";
import { jobDossier, sketchFiles, type JobDossier } from "./dossier.js";
import { itelLine } from "./itel.js";
import { jobWalks } from "./walks.js";

/** The folder Keystone fills with everything to attach in the Claude app, so it's one drag. */
export const HANDOFF_DIR = "for-claude";

/**
 * Estimates written in the Claude app (Hunter's own subscription and his installed forefront-estimate skill)
 * instead of inside Keystone: Keystone writes the request with everything it knows about the job, Hunter pastes it
 * into Claude with the job's files attached, and drops the PDFs Claude makes back onto the Estimator tab.
 */
export const HANDOFF_ACTIONS = {
  estimate: { label: "New estimate", ask: "Write a new reconstruction estimate for this job. Everything Keystone has on it is attached: read \"Job brief.md\" first (the emails, texts and calls boiled down to dated points, a line about every photo, my notes and the team's), then DocuSketch's floor plans (they carry the measurements), my scope walk notes, and the photo contact sheets. Use the CompanyCam connector only if you need a photo full size. Tell me what you went through and what's missing." },
  convert: { label: "Convert Xactimate PDF", ask: "Convert the attached Xactimate estimate PDF into our Reconstruction Estimate, Reconstruction Agreement and Xactimate documents." },
  agreement: { label: "Agreement + selections", ask: "Build the Reconstruction Agreement with material selections. Ask me what the homeowner picked, and set allowances for anything they still need to choose." },
  selections: { label: "Selections sign-off", ask: "Make the Material Selection Approval sheet for the homeowner to sign." },
  photos: { label: "Photo report", ask: "Make the photo report for the adjuster from the CompanyCam photos: pick the photos that show the damage and the scope, with a one-line caption each." },
  revise: { label: "Revise", ask: "Revise the estimate. The change:" },
  add: { label: "Add to the estimate", ask: "The customer wants more added to the estimate: keep every room, line and price on it as it is, and scope only what's new (the new DocuSketch files and anything else listed as new), as new rooms or lines. Then render all the documents again with both. What's being added:" },
  supplement: { label: "Supplement: compare with the carrier's estimate", ask: "Compare the carrier's estimate with ours, following the skill's supplement steps. Show me the table of what we'd ask for, what we'd let go and your questions, and stop there. Once I've answered, make the Supplement Request and its photo report. Don't change our estimate unless I say so." },
} as const;
export type HandoffAction = keyof typeof HANDOFF_ACTIONS;

/** What works on an estimate that's already there. */
const NEEDS_ESTIMATE = new Set<HandoffAction>(["revise", "add", "agreement", "selections", "supplement"]);
/** What prices or builds an estimate: the price-changing questions come first. */
const BUILDS = new Set<HandoffAction>(["estimate", "convert", "agreement", "revise", "add"]);
const ESTIMATE_KINDS = [/ - Reconstruction Estimate\.pdf$/i, / - Reconstruction Agreement\.pdf$/i, / - Itemized Estimate\.pdf$/i, / - Xactimate Estimate\.pdf$/i];
const ESTIMATE_PDF = /(estimate|agreement)[^/]*\.pdf$/i;
/** The newest of each estimate document on the job (the Itemized one stands in for the older Xactimate one). */
function currentPdfs(hub: Hub, n: number): string[] {
  const all = hub.jobs.files(n, "estimate", /\.pdf$/i).filter((f) => !isForInsurance(f) && !isSupplementRequest(f)); // newest first
  const kinds = ESTIMATE_KINDS.map((rx) => all.find((f) => rx.test(f)));
  if (kinds[2]) kinds[3] = undefined;
  const found = kinds.filter((f): f is string => !!f);
  return found.length ? found : all.filter((f) => ESTIMATE_PDF.test(f)).slice(0, 2);
}
/** The Xactimate PDFs to convert: the ones named like it in files/ and email/ (Xactimate's own exports are "SMITH-DENVER-RC.pdf"), else whatever PDFs are in files/. */
function xactimatePdfs(hub: Hub, n: number, keep: (name: string) => boolean = () => true, /** Which PDFs in files/ will do when none is named like one. */ will: (name: string) => boolean = () => true): string[] {
  const files = hub.jobs.files(n, "files", /\.pdf$/i);
  const named = [...files, ...hub.jobs.files(n, "email", /\.pdf$/i), ...hub.jobs.files(n, "sketch", /\.pdf$/i)].filter((f) => /xactimate|estimate|esx|carrier|insur|[-_ ]RC\b/i.test(path.basename(f)) && !/ - (Reconstruction|Itemized) [^/\\]*$/i.test(f) && !isSupplementRequest(f) && !isForInsurance(f) && !/entry sheet/i.test(path.basename(f)) && keep(path.basename(f))); // (not our own documents)
  return (named.length ? named : files.filter((f) => keep(path.basename(f)) && will(path.basename(f)))).slice(0, 3);
}
/** The carrier's estimate to compare ours with: any of those but our own Xactimate layout, and never just "whatever PDF is there". */
function carrierPdfs(hub: Hub, n: number): string[] {
  const own = / - Xactimate Estimate\b/i, other = /itel|invoice|photo|agreement|contract|moisture|drying|\breport\b|w-?9/i;
  return xactimatePdfs(hub, n, (f) => !own.test(f), (f) => !other.test(f));
}
/** Whether the job has what an action works on (the page asks before sending without it). */
export const handoffHas = (hub: Hub, n: number) => ({ estimate: hub.jobs.files(n, "estimate", /^estimate\.json$/i).length > 0 || currentPdfs(hub, n).length > 0, xactimate: xactimatePdfs(hub, n).length > 0, carrier: carrierPdfs(hub, n).length > 0 });
const theirs = (hub: Hub, n: number, action: HandoffAction) => (action === "supplement" ? carrierPdfs(hub, n) : xactimatePdfs(hub, n));

export function handoffPrompt(hub: Hub, n: number, action: HandoffAction, note = "", /** The files just put together for this very request (handoffPackage), when they were. */ justPacked?: string[]): { prompt: string; attach: string[] } {
  const j = hub.jobs.exists(n) ? hub.jobs.get(n) : null;
  const rel = (f: string) => path.relative(hub.jobs.folder(n), f).split(path.sep).join("/");
  const ready = path.join(hub.jobs.folder(n), HANDOFF_DIR);
  // When Keystone has put the files together (handoffPackage), that folder is what gets attached.
  const packed = justPacked ? justPacked.filter((f) => f !== "Request.md").map((f) => `${HANDOFF_DIR}/${f}`) : existsSync(ready) ? readdirSync(ready).sort().map((f) => `${HANDOFF_DIR}/${f}`) : [];
  const attach = packed.length && (justPacked || action === "estimate" || action === "revise" || action === "add")
    ? packed
    : j
    ? [
        ...hub.jobs.files(n, "sketch", /\.(pdf|jpe?g|png)$/i).slice(0, 4),
        ...(action === "convert" || action === "supplement" ? theirs(hub, n, action) : []),
        ...(action === "revise" || action === "add" || action === "agreement" || action === "selections" || action === "supplement" ? hub.jobs.files(n, "estimate", /^estimate\.json$/i).slice(0, 1) : []),
        ...(NEEDS_ESTIMATE.has(action) ? currentPdfs(hub, n) : []),
      ].map(rel)
    : [];
  // Walk recordings' notes: site notes for a new estimate or a revision.
  const walkFiles = j && !packed.length && (action === "estimate" || action === "revise" || action === "add") ? jobWalks(hub, n).slice(0, 3).map((w) => w.file) : [];
  attach.push(...walkFiles);
  // What's really attached, not what usually is.
  const names = attach.map((a) => path.basename(a));
  const json = names.includes("estimate.json"), pdfs = names.filter((f) => ESTIMATE_PDF.test(f));
  const stands = !NEEDS_ESTIMATE.has(action) ? "" : json ? `estimate.json is the estimate as it stands${pdfs.length ? ` (its PDFs are attached too)` : ""}.` : pdfs.length ? `The estimate as it stands is in the attached PDF${pdfs.length === 1 ? "" : "s"} (${pdfs.join(", ")}); there's no estimate.json for it.` : "There's no estimate on this job in Keystone: ask me for it before you start.";
  const nothingToConvert = (action === "convert" || action === "supplement") && j && !theirs(hub, n, action).length ? `Keystone found no ${action === "convert" ? "Xactimate PDF" : "estimate from the carrier"} on this job: ask me for it before you start.` : "";
  const lines = [
    "Use the forefront-estimate skill.",
    "",
    `Job #${n}${j?.name ? ` ${j.name}` : ""}${j?.address ? `, ${j.address}` : ""}`,
    j?.stage ? `Stage: ${j.stage}` : "",
    j?.customer.company
      ? `Customer: ${j.customer.company} (property management company; it is the customer on every document and email${j.customer.attention ? `, attention ${j.customer.attention}` : ""}): ${[j.customer.email, j.customer.phone].filter(Boolean).join(", ")}${j.occupant?.name ? `. On site: ${j.occupant.name} (owner/tenant, for access only; not the customer)` : ""}`
      : j?.customer.name ? `Customer: ${[j.customer.name, j.customer.email, j.customer.phone].filter(Boolean).join(", ")}` : "",
    j?.insurance === "oop" ? "Out of pocket (no insurance claim)." : "",
    j && (j.carrier || j.claimNumber) ? `Insurance: ${[j.carrier, j.claimNumber && `claim ${j.claimNumber}`, j.dateOfLoss && `date of loss ${j.dateOfLoss}`].filter(Boolean).join(", ")}` : "",
    j?.adjuster.name || j?.adjuster.email ? `Adjuster: ${[j.adjuster.name, j.adjuster.email, j.adjuster.phone].filter(Boolean).join(", ")}` : "",
    j?.market ? `Price list market: ${j.market}` : "",
    j?.companycamProjectId ? `CompanyCam project: ${j.companycamProjectId} (https://app.companycam.com/projects/${j.companycamProjectId}); use the CompanyCam connector for the photos.` : "",
    j?.docusketchProjectId ? `DocuSketch project: ${j.docusketchProjectId}` : "",
    attach.length ? `Attached: ${attach.map((a) => path.basename(a)).join(", ")}` : "",
    "",
    [stands, nothingToConvert].filter(Boolean).join(" "),
    HANDOFF_ACTIONS[action].ask + (note.trim() ? ` ${note.trim()}` : ""),
    "",
    walkFiles.length || packed.some((f) => /walk/i.test(f)) ? "I'm attaching my scope walk notes (a transcript of what I said and discussed on site): use them as my site notes for the scope." : "",
    BUILDS.has(action) ? "Before you write or build anything, ask me the skill's questions that change the price, all in one short list, and wait for my answers. If the skill's check says something is WRONG, fix it or give me its words exactly: don't hand back documents that don't match the estimate." : "",
    action === "supplement"
      ? "When you're done, give me the Supplement Request PDF, supplement.json and the photo report (and estimate.json with its PDFs only if I had you change our estimate), so I can drop them into Keystone."
      : "When you're done, give me the PDFs (named with the customer's last name, as the skill says) and the estimate.json, so I can drop them into Keystone.",
  ];
  return { prompt: lines.filter((l, i, a) => l !== "" || (a[i - 1] ?? "") !== "").join("\n").trim(), attach };
}


/** Every email, text and call on the job in full, for telling what's new since the last hand-off. */
export type Originals = NonNullable<JobDossier["originals"]>;
type SaidKind = "email" | "text" | "call" | "note" | "walk";
/** One message, note or walk as a short fingerprint (its own time and words, not the sender's name, which can be filled in later). */
export function saidPrint(kind: SaidKind, x: { at: string; subject?: string; text?: string; body?: string; file?: string; summary?: string }): string {
  const words = kind === "email" ? x.subject : kind === "walk" ? `${x.file} ${x.summary}` : x.text ?? x.body;
  return createHash("sha1").update(`${kind}|${kind === "walk" ? "" : x.at}|${words ?? ""}`).digest("hex").slice(0, 12);
}

const when = (iso: string) => (iso ? iso.slice(0, 10) : "");
/** Everything Keystone knows about the job as one readable file for Claude (made without any paid AI). */
export function briefMarkdown(d: JobDossier, o: { since?: string; sheets?: string[]; /** What went before and is in the estimate (fingerprints, `saidPrint`): anything else is new, whatever its date. */ seen?: string[]; /** The messages in full, for telling what's new. */ originals?: Originals; /** Files that aren't attached, and why. */ skipped?: string[]; /** Other documents on the job that weren't sent. */ others?: string[] } = {}): string {
  const since = o.since ? o.since.slice(0, 10) : "";
  const bySeen = !!since && !!o.seen && !!o.originals;
  // Only what's new since the last hand-off (an addition or a revision): dated items on or after that day.
  const fresh = <T,>(xs: T[], at: (x: T) => string) => (since ? xs.filter((x) => { const a = String(at(x) ?? ""); return !/^\d{4}-\d{2}-\d{2}/.test(a) || a.slice(0, 10) >= since; }) : xs);
  const seen = new Set(o.seen ?? []);
  const isNew = <T,>(kind: SaidKind, xs: T[]) => xs.filter((x) => !seen.has(saidPrint(kind, x as never)));
  if (bySeen) {
    // New messages go in the sender's own words (a digest covers the old ones too). They can be older than the last
    // hand-off: a text reaches Keystone only with the next iPhone backup, a recording days after the walk.
    d = { ...d, emails: isNew("email", o.originals!.emails) as JobDossier["emails"], texts: isNew("text", o.originals!.texts), calls: isNew("call", o.originals!.calls), conversation: undefined,
      notes: { ...d.notes, teamNotes: isNew("note", d.notes.teamNotes), walks: isNew("walk", d.notes.walks) },
      photos: o.sheets ? { ...d.photos, sheets: (d.photos.sheets ?? []).filter((x) => o.sheets!.includes(x)), notes: d.photos.notes?.filter((p) => o.sheets!.includes(p.sheet)) } : d.photos };
  } else d = { ...d, emails: fresh(d.emails, (e) => e.at), texts: fresh(d.texts, (t) => t.at), calls: fresh(d.calls, (c) => c.at),
    notes: { ...d.notes, teamNotes: fresh(d.notes.teamNotes, (x) => x.at), walks: fresh(d.notes.walks, (w) => w.at) },
    conversation: d.conversation && since ? { ...d.conversation, summary: "", points: fresh(d.conversation.points, (p) => (p as { when: string }).when) } : d.conversation,
    photos: o.sheets ? { ...d.photos, sheets: (d.photos.sheets ?? []).filter((x) => o.sheets!.includes(x)), notes: d.photos.notes?.filter((p) => o.sheets!.includes(p.sheet)) } : d.photos };
  const j = d.job as Record<string, any>;
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- (none)");
  const out: string[] = [`# Job brief: #${j.jobNumber} ${j.name}`, "", `Put together by Keystone on ${new Date().toLocaleDateString("en-US", { timeZone: "America/Denver", month: "long", day: "numeric", year: "numeric" })}. Summaries marked "digest" were written by a free assistant from the originals: where a point decides scope, quantity or price and looks off, ask Hunter.`, ""];
  if (since) out.push(`**Only what's new since the last hand-off (${since}).** Everything ${bySeen ? "else" : "older"} was sent then and is already in the estimate; the job folder (job-card.md, notes/, email/) has it if you need to look something up.`, "");
  out.push("## The job", list([`Address: ${j.address}`, `Stage: ${j.stage}`, j.customer?.name ? `Customer: ${[j.customer.company || j.customer.name, j.customer.attention && `attention ${j.customer.attention}`, j.customer.email, j.customer.phone].filter(Boolean).join(", ")}` : "", j.adjuster?.name ? `Adjuster: ${[j.adjuster.name, j.adjuster.email, j.adjuster.phone].filter(Boolean).join(", ")}` : "", j.carrier || j.claimNumber ? `Insurance: ${[j.carrier, j.claimNumber && `claim ${j.claimNumber}`].filter(Boolean).join(", ")}` : "", j.insurance === "oop" ? "Out of pocket (no claim)" : "", j.market ? `Price list market: ${j.market}` : ""].filter(Boolean)), "");
  if (d.missing.length) out.push("## Not checked or missing", list(d.missing), "");
  if (o.skipped?.length) out.push("## Left out of this folder (they're in the job's own folder; ask Hunter for one you need and can't open)", list(o.skipped), "");
  if (d.conversation) {
    out.push("## What was said: emails, texts and calls (digest)", d.conversation.summary, "", ...d.conversation.points.map((p) => `- ${p.when} · ${p.who} · ${p.kind.replace("_", " ")}: ${p.text} _(${p.source})_`), "");
  } else {
    if (d.emails.length) out.push("## Emails", ...d.emails.map((e) => `### ${when(e.at)} · ${e.who} · ${e.subject}\n${(e.body ?? "").slice(0, 1500)}`), "");
    if (d.calls.length) out.push("## Calls", list(d.calls.map((c) => `${when(c.at)} · ${c.who}: ${c.body}`)), "");
  }
  if (d.texts.length) out.push(`## Texts${d.conversation ? " (the latest; earlier ones are in the digest)" : ""}`, list(d.texts.map((t) => `${when(t.at)} · ${t.who}: ${t.text}`)), "");
  if (d.notes.jobNotes.trim()) out.push("## Hunter's job notes", d.notes.jobNotes.trim(), "");
  if (d.notes.teamNotes.length) out.push("## Team notes from Homebase", list(d.notes.teamNotes.map((x) => `${when(x.at)} · ${x.author}: ${x.body}`)), "");
  if (d.notes.walks.length) out.push("## Scope walks", list(d.notes.walks.map((w) => `${when(w.at)}: ${w.summary} (full transcript attached)`)), "");
  if (d.photos.notes?.length) {
    out.push(d.photos.described === false ? "## Photos (on the attached numbered contact sheets; the free assistant couldn't describe them this time, so look at every sheet)" : "## Photos (digest: one line each; the numbered contact sheets are attached)");
    for (const sheet of d.photos.sheets ?? []) out.push(`### ${path.basename(sheet)}`, ...d.photos.notes.filter((p) => p.sheet === sheet).map((p) => `- #${p.number} ${p.room}: ${p.shows || "(not described)"}`));
    out.push("");
  } else out.push("## Photos", `${d.photos.inFolder} in the job folder${d.photos.companycam.total ? `, ${d.photos.companycam.total} in CompanyCam` : ""}. ${d.photos.companycam.project ? `CompanyCam project ${d.photos.companycam.project}.` : ""}`, "");
  if (d.docusketch.length) out.push("## DocuSketch files on the job", list(d.docusketch), "");
  if (d.itel.length) out.push("## ITEL reports (attached; follow the skill's ITEL pricing rule: each applies only to the material and rooms it covers)", list(d.itel.map(itelLine)), "");
  if (o.others?.length) out.push("## Other documents on the job (not attached; they're in the job's own folder, ask Hunter for one you need and can't open)", list(o.others), "");
  if (d.shopStock.length) out.push("## Shop overstock that might fit (a reminder for Hunter, not part of the estimate)", list(d.shopStock), "");
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * Gets a job ready for the Claude app in one folder (<job>/for-claude): the brief, the DocuSketch files, the walk
 * transcripts, the photo contact sheets, and the current estimate for a revision. Uses only free work (Gemini for
 * the digest, when it's connected). Returns the folder and what's in it.
 */
export async function handoffPackage(hub: Hub, n: number, o: { /** What the current estimate already reflects (path -> fingerprint): only new or changed files go again. */ sent?: Record<string, string>; since?: string; seen?: string[]; /** What's being asked for: it decides which documents have to be there. */ action?: HandoffAction } = {}): Promise<{ folder: string; files: string[]; skipped: string[]; /** Every file this hand-off covers (sent now or before), path -> fingerprint. */ sources: Record<string, string>; /** Files left out because they went last time, unchanged. */ alreadySent: string[]; /** Every message, note and walk on the job now (`saidPrint`). */ seen: string[]; /** What the request needs that isn't on the job, in plain words. */ missing: string[] }> {
  const { originals: found, ...d } = await jobDossier(hub, n, { originals: true });
  const originals: Originals = found ?? { emails: [], texts: [], calls: [] };
  const root = hub.jobs.folder(n), dir = path.join(root, HANDOFF_DIR);
  const action = o.action ?? "estimate";
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const skipped: string[] = [], alreadySent: string[] = [], sources: Record<string, string> = {}, missing: string[] = [];
  const prev = o.sent;
  const print = (from: string) => createHash("sha1").update(readFileSync(from)).digest("hex").slice(0, 16);
  // The base of an addition or revision always goes: the estimate as it stands and the sketch pages it prints.
  const pictures = new Set<string>();
  const always = (rel: string) => pictures.has(rel) || /(^|\/)estimate\/(estimate\.json|[^/]*\.pdf)$/i.test(rel) || /^Estimate sketch /.test(rel);
  /** Puts one file in the folder (once). True when it was copied in. */
  const add = (rel: string, as?: string): boolean => {
    const from = path.join(root, rel), key = rel.split(path.sep).join("/");
    if (!existsSync(from) || (sources[key] && !always(as ?? ""))) return false;
    if (statSync(from).size > 28 * 1024 * 1024) { const s = `${path.basename(rel)} (too big to attach)`; if (!skipped.includes(s)) skipped.push(s); return false; }
    const fp = print(from);
    sources[key] = fp;
    if (prev && prev[key] === fp && !always(key) && !always(as ?? "")) { alreadySent.push(key); return false; }
    let name = as ?? path.basename(rel);
    for (let i = 2; existsSync(path.join(dir, name)); i++) name = `${path.basename(as ?? rel, path.extname(rel))} (${i})${path.extname(rel)}`;
    copyFileSync(from, path.join(dir, name));
    return true;
  };
  /** The first `max` of a list that still have to go; the rest are named as left out, never dropped quietly. */
  const addUpTo = (list: string[], max: number, why: string, as?: (f: string) => string) => {
    for (const f of list) {
      const sentBefore = !!prev && existsSync(path.join(root, f)) && prev[f.split(path.sep).join("/")] === print(path.join(root, f));
      if (sentBefore || max > 0) { if (add(f, as?.(f))) max--; }
      else skipped.push(`${path.basename(f)} (${why})`);
    }
  };
  if (action === "convert" || action === "supplement") {
    const pdfs = theirs(hub, n, action);
    for (const f of pdfs) add(path.relative(root, f));
    if (!pdfs.length) missing.push(action === "convert" ? "There's no Xactimate PDF on this job to convert: drop it on the Estimator tab and send again." : "There's no estimate from the carrier on this job to compare with: drop its PDF on the Estimator tab and send again.");
  }
  if (action === "supplement") {
    // An earlier supplement is where the next one starts.
    const last = latestSupplement(hub.jobs.files(n, "estimate", /\.pdf$/i));
    if (last) add(path.relative(root, last));
    add("estimate/supplement.json");
  }
  // Measurements: the newest iPhone scan and its scope walk document (each covers every room so far), then
  // DocuSketch's PDFs (its .ESX is encrypted, so it isn't sent), then older scans.
  const sketch = sketchFiles(hub, n);
  const byStamp = (rx: RegExp) => sketch.filter((x) => rx.test(x)).sort((a, b) => scanStamp(b).localeCompare(scanStamp(a)));
  const scans = byStamp(/(^|\/)room-scan-[^/]*\.json$/i), scanPics = byStamp(/(^|\/)room-scan-[^/]*\.png$/i), walkDocs = byStamp(/(^|\/)(scope-walk|photo-walkthrough)-[^/]*\.pdf$/i);
  // A house on several levels has a picture of each level beside the whole one, all with the scan's stamp.
  const newestPics = scanPics.filter((x) => scanStamp(x) === scanStamp(scanPics[0]!));
  const newest = [scans[0], ...newestPics, walkDocs[0]].filter((x): x is string => !!x);
  const ours = new Set([...scans, ...scanPics, ...walkDocs]);
  addUpTo([...newest, ...sketch.filter((x) => /\.pdf$/i.test(x) && !ours.has(x)), ...[...scans.slice(1), ...walkDocs.slice(1), ...scanPics.slice(newestPics.length)]], Math.max(10, newestPics.length + 7), "an older scan or one sketch file too many");
  // DocuSketch's floor plans with the measurements on them are what quantities come from:
  // always in (one copy of each; the .jpg when both a .jpg and a .png exist).
  const plans = sketch.filter((x) => /(^|[\\/])(image_wall_measurements|measurements|common)_[^/]*\.(jpe?g|png)$/i.test(x));
  const stem = (x: string) => path.basename(x).replace(/\.(jpe?g|png)$/i, "").toLowerCase();
  const onePlanEach = plans.filter((x) => /\.jpe?g$/i.test(x) || !plans.some((y) => y !== x && stem(y) === stem(x) && /\.jpe?g$/i.test(y)));
  addUpTo(onePlanEach, 12, "more than 12 measurement images", (f) => `Sketch ${path.basename(f)}`);
  // Its loose room images only when there are no contact sheets to show them.
  if (!d.photos.sheets?.length) addUpTo(sketch.filter((x) => /\.(jpe?g|png)$/i.test(x) && !ours.has(x) && !plans.includes(x)), 12, "more than 12 room images");
  // The sketch pages the current estimate prints (estimate.json "sketches"), so a revision can render them again.
  try {
    const est = JSON.parse(readFileSync(path.join(root, "estimate", "estimate.json"), "utf8"));
    for (const s of est.sketches ?? []) if (typeof s?.image === "string") add(existsSync(path.join(root, "estimate", s.image)) ? path.join("estimate", s.image) : s.image, `Estimate sketch ${path.basename(s.image)}`);
    // And the pictures on its selections, under their own names (that's how the skill finds them).
    for (const s of est.selections ?? []) {
      const pic = s?.picture ?? s?.image;
      if (typeof pic !== "string" || !pic || /^https?:/i.test(pic)) continue;
      const from = [path.join("estimate", pic), pic, path.join("estimate", path.basename(pic))].map((x) => path.normalize(x)).find((x) => !x.startsWith("..") && !path.isAbsolute(x) && existsSync(path.join(root, x)));
      if (from) { pictures.add(from.split(path.sep).join("/")); add(from); }
    }
  } catch { /* no estimate yet */ }
  addUpTo(d.notes.walks.map((w) => w.file), 4, "an older walk: its summary is in Job brief.md", (f) => `Walk ${path.basename(f)}`);
  for (const s of d.photos.sheets ?? []) add(s, `Photos ${path.basename(s)}`);
  for (const r of d.itel) add(r.file);
  add("estimate/estimate.json");
  // Only PDFs of the estimate (an older job, or files dropped in): they're the estimate as it stands.
  if (NEEDS_ESTIMATE.has(action) && !sources["estimate/estimate.json"]) {
    const pdfs = currentPdfs(hub, n);
    for (const f of pdfs) add(path.relative(root, f));
    if (!pdfs.length) missing.push("There's no estimate on this job yet for the AI to work from: drop the estimate PDFs or estimate.json on the Estimator tab and send again.");
  }
  const others = [...d.files.files.map((f) => `files/${f.path}`), ...d.files.email.map((f) => `email/${f.path}`)].filter((f) => /\.(pdf|docx?|xlsx?|csv)$/i.test(f) && !sources[f] && !sketch.includes(f));
  const newSheets = prev ? (d.photos.sheets ?? []).filter((x) => !alreadySent.includes(x.split(path.sep).join("/"))) : undefined;
  writeFileSync(path.join(dir, "Job brief.md"), briefMarkdown(d, { ...(prev ? { since: o.since, sheets: newSheets, seen: o.seen, originals } : {}), skipped, others }));
  hub.jobs.log(n, prev ? `Got the new files ready for the AI (${alreadySent.length} sent before left out)` : "Got the files ready for the AI");
  const seen = [...originals.emails.map((x) => saidPrint("email", x)), ...originals.texts.map((x) => saidPrint("text", x)), ...originals.calls.map((x) => saidPrint("call", x)), ...d.notes.teamNotes.map((x) => saidPrint("note", x)), ...d.notes.walks.map((x) => saidPrint("walk", x))];
  return { folder: dir, files: readdirSync(dir).sort(), skipped, sources, alreadySent, seen, missing };
}

/** "room-scan-9001-20261206-1410.json" -> "20261206-1410", so the newest scan sorts first. */
const scanStamp = (f: string) => /-(\d{8}-\d{4,6})(?=[-. ]|$)/.exec(path.basename(f))?.[1] ?? "";
