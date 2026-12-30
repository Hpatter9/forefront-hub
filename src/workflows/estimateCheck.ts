import { asPicked } from "../core/pickedScope.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { complete } from "../agent/llm.js";
import type { Hub } from "../hub.js";
import { jobConversation } from "./conversation.js";
import { EstimateSkill, type SkillCheck } from "../connectors/skill/index.js";
import { savedNotes } from "./pull.js";
import { withoutPrices } from "./subReport.js";

/**
 * A free second look at an estimate after it's written, so mistakes are caught without paying Claude to re-read
 * its own work. Two parts:
 *  1. Facts: the skill's own check_estimate.py (prices, quantities, rooms, wording, labor minimums), plus what only
 *     Keystone knows (the job's ITEL reports) and the same line twice. Without Python, or with an older skill, plain
 *     code here checks the prices, quantities and slips against the skill's own files instead. Never both.
 *  2. A read-through by the everyday AI (Gemini): the estimate's scope (prices removed) against what was actually
 *     said in the walk transcripts, notes, emails and texts: work that was asked for and isn't there, work nobody
 *     mentioned, measurements that disagree.
 * It only reports. Nothing in the estimate is changed, and no pricing or scoping rule lives here: prices are looked
 * up, not decided.
 */
export interface Finding {
  level: "wrong" | "look";
  where: string;
  what: string;
}
export interface EstimateCheck {
  at: string;
  lines: number;
  /** Lines whose price matched the price list or price book exactly. */
  pricesOk: number;
  findings: Finding[];
  /** The skill found something that has to be fixed first: render.py makes no documents until it is. */
  blocked?: boolean;
  /** The read-through against the walk, notes, emails and texts ("" when it couldn't be done, with why in `reviewNote`). */
  review: Finding[];
  reviewNote: string;
}

// ------------------------------------------------------------------ the skill's price files, read once
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const key = (desc: string, unit: string) => `${desc.trim().toLowerCase().replace(/\s+/g, " ")}|${unit.trim().toUpperCase()}`;
// (The same wording can be in the files more than once, at different prices: any of them is a match.)
let prices: { dir: string; stamp: number; list: Map<string, Map<string, number[]>>; book: Map<string, number[]> } | null = null;
const push = (m: Map<string, number[]>, k: string, v: number) => void (m.get(k) ?? m.set(k, []).get(k)!).push(v);
function priceFiles(skillDir: string) {
  const a = path.join(skillDir, "references", "xactimate_prices.csv"), b = path.join(skillDir, "references", "price_book.csv"), u = path.join(skillDir, "references", "price_updates.csv");
  const stamp = (existsSync(a) ? statSync(a).mtimeMs : 0) + (existsSync(b) ? statSync(b).mtimeMs : 0) + (existsSync(u) ? statSync(u).mtimeMs : 0);
  if (prices?.dir === skillDir && prices.stamp === stamp) return prices;
  const list = new Map<string, Map<string, number[]>>(), book = new Map<string, number[]>();
  if (existsSync(a)) {
    const [head, ...rows] = parseCsv(readFileSync(a, "utf8"));
    const c = (n: string) => head.indexOf(n);
    for (const r of rows) {
      const pl = r[c("price_list")] ?? "", price = Number(r[c("price")]);
      if (!r[c("description")] || !Number.isFinite(price)) continue;
      push(list.get(pl) ?? list.set(pl, new Map()).get(pl)!, key(r[c("description")], r[c("unit")] ?? ""), price);
    }
  }
  if (existsSync(b)) {
    const [head, ...rows] = parseCsv(readFileSync(b, "utf8"));
    const c = (n: string) => head.indexOf(n);
    // Today's price ("now": recent, or raised by Forefront's yearly increase) and the all-time median both count.
    for (const r of rows) {
      if (!r[c("description")]) continue;
      for (const col of ["now_price", "median_price"]) {
        const v = c(col) >= 0 ? r[c(col)] : "";
        if (v !== "" && v !== undefined && Number.isFinite(Number(v))) push(book, key(r[c("description")], r[c("unit")] ?? ""), Number(v));
      }
    }
  }
  // Prices off newer estimates (price_updates.csv) count as that city's list too, once they're newer than the list.
  if (existsSync(u)) {
    const [head, ...rows] = parseCsv(readFileSync(u, "utf8"));
    const c = (n: string) => head.indexOf(n);
    for (const r of rows) for (const [name, items] of list)
      if (r[c("price_list")]?.split("_")[0] === name.split("_")[0] && listMonth(r[c("price_list")]) > listMonth(name) && Number(r[c("price")]) > 0) push(items, key(r[c("description")], r[c("unit")] ?? ""), Number(r[c("price")]));
  }
  prices = { dir: skillDir, stamp, list, book };
  return prices;
}

const money = (n: number) => `$${n.toFixed(2)}`;
const near = (a: number, b: number[]) => b.some((x) => Math.abs(a - x) < 0.011);
/** How far the skill has raised a list's prices by now: 0.2% for each month since the list came out, 12 at most. */
export function raisedBy(list: string, now = new Date()): number {
  const at = listMonth(list);
  return at < 0 ? 1 : 1.002 ** Math.min(12, Math.max(0, now.getFullYear() * 12 + now.getMonth() - at));
}
/** The month a price list is for, counted in months ("CODE8X_OCT26"); -1 when its name has none. */
function listMonth(list: string): number {
  const m = list.match(/_(?:\d\d)?([A-Z]{3})(\d{2})$/), at = m ? ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(m[1]) : -1;
  return m && at >= 0 ? (2000 + Number(m[2])) * 12 + at : -1;
}
// A price is the list's when it is at the printed one, at today's, or between (priced some day since the list came out).
const nearList = (a: number, b: number[], list: string) => b.length > 0 && a > Math.min(...b) - 0.011 && a < Math.max(...b) * raisedBy(list) + 0.011;
const says = (b: number[]) => [...new Set(b)].map(money).join(" or ");

interface Item { checked?: string; description?: string; note?: string; quantity?: number; unit?: string; unit_price?: number; price_source?: string; trade?: string }
interface Estimate { price_list?: string; rooms?: { name?: string; floor_sf?: number; wall_sf?: number; ceiling_sf?: number; floor_perimeter_lf?: number }[]; sections?: { name?: string; option?: string; items?: Item[] }[] }

/** An ITEL report as the check needs it; `unread` when Keystone hasn't summarised it, so its price isn't known. */
export interface ItelFact { material: string; unitPrice: number | null; unit: string; file: string; includesInstall?: "yes" | "no" | "unknown"; unread?: boolean }

const LABOR_MIN = /\blabor minimum\s*$/i;
/**
 * A labor minimum below the list's: the skill's rule charges the minimum less the labor already in the category, with
 * the math in the note ("Labor minimum $322.48 less $53.02 ..."). This only checks that the sum adds up.
 */
function laborMinimum(tag: string, price: number, onList: number[], note: string, list: string): Omit<Finding, "where"> | null {
  if (price > Math.max(...onList) * raisedBy(list) + 0.011) return { level: "wrong", what: `${tag} is priced ${money(price)}; the ${list} list's minimum is ${says(onList)}.` };
  const m = note.match(/\$\s?([\d,]+(?:\.\d+)?)\s+(?:less|minus)\s+\$\s?([\d,]+(?:\.\d+)?)/i);
  if (!m) return nearList(price, onList, list) ? null : { level: "look", what: `${tag} is ${money(price)}, under the list's ${says(onList)}, and its note doesn't show the labor taken off. Check the math.` };
  const [min, off] = [m[1], m[2]].map((x) => Number(x.replace(/,/g, "")));
  if (!nearList(min, onList, list)) return { level: "wrong", what: `${tag}: its note starts from ${money(min)}, but the ${list} list's minimum is ${says(onList)}.` };
  if (Math.abs(min - off - price) >= 0.011) return { level: "wrong", what: `${tag}: its note says ${money(min)} less ${money(off)}, which is ${money(min - off)}, but the line is priced ${money(price)}.` };
  return null;
}
/** The price list's labor minimum for the same work as one worded the price book's way ("Electrical labor minimum"). */
function listMinimumFor(desc: string, list: Map<string, number[]>): { name: string; price: number[] } | null {
  const cat = (x: string) => x.toLowerCase().replace(LABOR_MIN, "").replace(/[\s-]+$/, "").trim();
  const all = [...list].map(([k, price]) => ({ name: k.split("|")[0], price })).filter((x) => LABOR_MIN.test(x.name));
  const same = all.filter((x) => cat(x.name) === cat(desc));
  const hits = same.length ? same : all.filter((x) => cat(x.name).split(/\W+/)[0] === cat(desc).split(/\W+/)[0]);
  return hits.length === 1 ? hits[0] : null;
}

/** The list's labor-only wording for a material a lab priced ("Carpet - per specs from independent carpet analysis"). */
const LAB = /\bspecs from ind/i;
const words = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3);
/**
 * The unit prices an ITEL line can have, per the line's own unit: the report's price, or (unless the report's price
 * already includes installation) that plus the list's install-only item for the same material, from the list's printed
 * price ([0]) to today's ([1]). Looked up, not decided.
 */
function itelPrices(line: string, unit: string, r: ItelFact, list: Map<string, number[]>, raise: number): [number, number][] {
  if (r.unitPrice == null) return [];
  const per = (u: string) => (/^(sy|sq\.? ?y|square y)/i.test(u.trim()) ? "SY" : /^(sf|sq\.? ?f|square f)/i.test(u.trim()) ? "SF" : u.trim().toUpperCase());
  const from = per(r.unit), to = per(unit);
  const report = from === "SY" && to === "SF" ? r.unitPrice / 9 : from === "SF" && to === "SY" ? r.unitPrice * 9 : r.unitPrice;
  if (r.includesInstall === "yes") return [[report, report]];
  const both = /^r&r\b/i.test(line.trim()), about = new Set([...words(r.material), ...words(line)]);
  const install = [...list].flatMap(([k, v]) => {
    const [name, u] = k.split("|");
    const what = name.split(/[- ]*per specs/)[0];
    if (!LAB.test(name) || /^remove\b/.test(name) || (!both && /^r&r\b/.test(name)) || !words(what).some((w) => about.has(w))) return [];
    return per(u) === to ? v : per(u) === "SF" && to === "SY" ? v.map((x) => x * 9) : [];
  });
  // (The skill rounds the raised price per SF before it is made a price per SY, so up to 5 cents either way there.)
  return [[report, report], ...install.map((x): [number, number] => [report + x, report + x * raise + (raise > 1 && to === "SY" ? 0.045 : 0)])];
}

/**
 * The facts: prices against the skill's price files, quantities against the room's own measurements, plain slips.
 * `bySkill`: the skill's own check has already covered those, so only the ITEL reports, repeated lines and the count
 * of matching prices are left to do.
 */
export function checkFacts(hub: Hub, est: Estimate, reports: ItelFact[] = [], bySkill = false): Pick<EstimateCheck, "lines" | "pricesOk" | "findings"> {
  const p = priceFiles(hub.cfg.skillDir);
  const list = p.list.get(est.price_list ?? "") ?? new Map<string, number[]>();
  const raise = raisedBy(est.price_list ?? ""), within = (a: number, b: [number, number][]) => b.some(([lo, hi]) => a > lo - 0.011 && a < hi + 0.011);
  const all: (Finding & { extra?: boolean })[] = [];
  // A line the estimator has looked at and explained ("checked") is worth a look, not wrong: the skill's own rule.
  let checked = false;
  const findings = { push: (f: Finding) => void all.push(checked && f.level === "wrong" ? { ...f, level: "look" } : f) };
  const itel = reports.filter((x) => !x.unread), unread = reports.filter((x) => x.unread).map((x) => x.file.split("/").pop());
  let lines = 0, pricesOk = 0;
  const rooms = new Map((est.rooms ?? []).map((r) => [String(r.name ?? "").trim().toLowerCase(), r]));
  const noList = !!est.price_list && !p.list.has(est.price_list);
  if (noList) findings.push({ level: "look", where: "Price list", what: `The estimate uses price list ${est.price_list}, which isn't in the skill's price file, so list prices couldn't be checked.` });
  for (const s of est.sections ?? []) {
    const where = String(s.name ?? "Section");
    const room = rooms.get(where.trim().toLowerCase());
    const seen = new Map<string, number>();
    for (const it of s.items ?? []) {
      lines++;
      checked = !!String(it.checked ?? "").trim();
      const d = String(it.description ?? "").trim(), u = String(it.unit ?? "").trim(), q = Number(it.quantity), price = Number(it.unit_price);
      const tag = `${where}: ${d || "(no description)"}`;
      if (!d) findings.push({ level: "wrong", where, what: "A line has no description." });
      if (!u) findings.push({ level: "wrong", where, what: `${tag} has no unit.` });
      if (!(q > 0)) findings.push({ level: "wrong", where, what: `${tag} has a quantity of ${Number.isFinite(q) ? q : "nothing"}.` });
      if (!(price > 0)) findings.push({ level: "wrong", where, what: `${tag} has no unit price.` });
      const k = key(d, u);
      seen.set(k, (seen.get(k) ?? 0) + 1);
      // Price: the job's list when the item is on it, else the price book's median; "estimated" is Hunter's to confirm.
      const onList = list.get(k), inBook = p.book.get(k);
      // Kept from the carrier's Xactimate (a conversion): not Forefront's prices to check.
      if (it.price_source === "xactimate") { pricesOk++; }
      else if (it.price_source === "itel") {
        const prices = itel.map((r) => r.unitPrice).filter((x): x is number => x != null);
        const fits = itel.flatMap((r) => itelPrices(d, u, r, list, raise));
        if (!reports.length) all.push({ extra: true, level: checked ? "look" : "wrong", where, what: `${tag} says it's priced from an ITEL report, but there's no ITEL report on the job.` });
        else if (within(price, fits)) pricesOk++;
        else if (unread.length) all.push({ extra: true, level: "look", where, what: `${tag} is priced from an ITEL report (${money(price)}), and Keystone hasn't read ${unread.join(", ")} yet. Check the price against the PDF.` });
        else if (prices.length) all.push({ extra: true, level: "look", where, what: `${tag} is priced ${money(price)} "per ITEL", but the job's ITEL report${prices.length === 1 ? " says" : "s say"} ${says(prices)}${fits.length > prices.length ? ", and that plus the list's installation doesn't come to it either" : ""}. Check the unit (per SY vs per SF) and whether it includes installation.` });
        else pricesOk++;
      }
      else if (LAB.test(`${d} ${it.note ?? ""}`)) { if (onList !== undefined && nearList(price, onList, est.price_list ?? "")) pricesOk++; } // the list has only the labor for these; the report has the material
      else if (it.price_source === "estimated") findings.push({ level: "look", where, what: `${tag} is priced by estimate (${money(price)}), not from the price list or price book. Confirm the number.` });
      else if (onList !== undefined && LABOR_MIN.test(d) && price > 0) {
        const f = laborMinimum(tag, price, onList, String(it.note ?? ""), est.price_list ?? "");
        if (f) findings.push({ ...f, where }); else pricesOk++;
      } else if (onList === undefined && LABOR_MIN.test(d) && listMinimumFor(d, list)) {
        const x = listMinimumFor(d, list)!;
        findings.push({ level: "look", where, what: `${tag} (${money(price)}) uses the price book's old labor minimum. The ${est.price_list} list has "${x.name}" at ${says(x.price)}, less the labor already there.` });
      } else if (onList !== undefined) {
        if (nearList(price, onList, est.price_list ?? "")) pricesOk++;
        else if (it.price_source === "price_book" && inBook !== undefined && near(price, inBook)) findings.push({ level: "look", where, what: `${tag} uses the price book's ${money(price)}, but it's on the ${est.price_list} list at ${says(onList)}.` });
        else findings.push({ level: "wrong", where, what: `${tag} is priced ${money(price)}; the ${est.price_list} list says ${says(onList)} per ${u}.` });
      } else if (inBook !== undefined) {
        if (near(price, inBook)) pricesOk++;
        else findings.push({ level: "wrong", where, what: `${tag} is priced ${money(price)}; the price book's usual price is ${says(inBook)} per ${u}.` });
      } else if (d && price > 0 && !(noList && it.price_source === "price_list")) findings.push({ level: "look", where, what: `${tag} isn't in the price list or the price book (wording or unit differs?), so its ${money(price)} couldn't be checked.` });
      // Quantity against the room it's in, when the section is a measured room.
      if (room && q > 0) {
        const lower = d.toLowerCase(), U = u.toUpperCase();
        const floor = Number(room.floor_sf) || 0, walls = Number(room.wall_sf) || 0, ceil = Number(room.ceiling_sf) || floor, // (left out, it's the same as the floor)
          perim = Number(room.floor_perimeter_lf) || 0;
        const over = (limit: number, what: string) => { if (limit > 0 && q > limit * 1.15 + 1) findings.push({ level: "look", where, what: `${tag}: ${q} ${u} is more than the room's ${what} (${Math.round(limit * 10) / 10} ${u}).` }); };
        if (U === "SF" && /floor|vinyl|carpet|pad\b|underlayment|laminate|hardwood|tile floor|lvp|lvt/.test(lower) && !/wall|ceiling/.test(lower)) over(floor, "floor");
        else if (U === "SF" && /ceiling/.test(lower) && !/wall/.test(lower)) over(ceil, "ceiling");
        else if (U === "SF" && /wall|drywall|paint|seal|prime|texture|insulation/.test(lower)) over(walls + ceil, "walls and ceiling together");
        else if (U === "LF" && /baseboard|base shoe|quarter round|cove base/.test(lower)) over(perim, "perimeter");
      }
    }
    checked = false;
    // A material an ITEL report covers, priced some other way.
    for (const it of s.items ?? []) {
      if (it.price_source === "itel" || it.price_source === "xactimate" || it.checked || itel.some((r) => within(Number(it.unit_price), itelPrices(String(it.description ?? ""), String(it.unit ?? ""), r, list, raise))) || /^remove|^r&r? |detach/i.test(String(it.description ?? ""))) continue;
      const d = String(it.description ?? "").toLowerCase();
      const r = itel.find((x) => { const words = x.material.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4); return words.length > 0 && words.every((w) => d.includes(w)); });
      if (r) all.push({ extra: true, level: "look", where, what: `${where}: ${it.description} isn't priced from the ITEL report for ${r.material} (${r.file.split("/").pop()}). If the report covers this room, the skill's ITEL rule applies.` });
    }
    for (const [k, n] of seen) if (n > 1) all.push({ extra: true, level: "look", where, what: `"${k.split("|")[0]}" is on the list ${n} times in this section.` });
    if (!(s.items ?? []).length) findings.push({ level: "look", where, what: "This section has no line items." });
  }
  if (!lines) findings.push({ level: "wrong", where: "Estimate", what: "The estimate has no line items." });
  return { lines, pricesOk, findings: all.filter((f) => !bySkill || f.extra).map(({ extra: _, ...f }) => f) };
}

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          level: { type: "string", enum: ["wrong", "look"], description: "wrong = the sources plainly say something different; look = worth Hunter's eye" },
          where: { type: "string", description: "the room or section" },
          what: { type: "string", description: "one sentence: what the estimate has, what the source says, and which source (walk, notes, email from whom, text)" },
        },
        required: ["level", "where", "what"],
      },
    },
  },
  required: ["findings"],
};

/** The read-through: the estimate's scope against what was said on the job. Free (Gemini); quiet when there's nothing to compare. */
export async function reviewAgainstSources(hub: Hub, n: number, est: Estimate): Promise<{ review: Finding[]; note: string }> {
  const read = (f: string, max: number) => { try { return existsSync(f) ? readFileSync(f, "utf8").slice(0, max) : ""; } catch { return ""; } };
  const walksDir = hub.jobs.path(n, "notes", "walks");
  const walks = existsSync(walksDir) ? readdirSync(walksDir).filter((f) => f.endsWith(".md")).sort().map((f) => read(path.join(walksDir, f), 50_000)) : [];
  const notes = read(hub.jobs.path(n, "notes", "notes.txt"), 12_000);
  const team = savedNotes(hub, n).flatMap((x) => [x, ...x.replies]).map((x) => `${x.author}: ${x.body}`).slice(0, 40).join("\n").slice(0, 10_000);
  const conv = await jobConversation(hub, n).then((c) => c.items).catch(() => []);
  const said = conv.filter((x) => (x.kind === "email" && !x.draft) || x.kind === "text").slice(-60).map((x) => `[${x.kind} ${x.at.slice(0, 10)} ${x.fromMe ? "Hunter " : ""}${x.who}] ${x.subject ? `${x.subject}: ` : ""}${x.body.slice(0, 900)}`).join("\n");
  if (!walks.length && !notes.trim() && !team.trim() && !said.trim()) return { review: [], note: "There's no walk transcript, notes, emails or texts on the job to compare the estimate with." };
  try {
    const out = await complete<{ findings: Finding[] }>(hub, {
      system: `You double-check reconstruction estimates for Forefront Building + Restoration. You are given an estimate's scope (rooms, line items and quantities; prices removed) and everything that was said about the job. Find real disagreements only:
- work the customer, adjuster or Hunter asked for or agreed to that is NOT in the estimate;
- work in the estimate that the sources rule out, or that is in a room nobody mentioned;
- a measurement, count or material in the estimate that conflicts with one stated in the sources (say both numbers);
- a room named in the sources as damaged that has no section.
Do not comment on prices, wording, order, or things the sources are silent about. Do not suggest extra work. If everything agrees, return an empty list. Each finding is one sentence and names its source.`,
      prompt: `THE ESTIMATE (prices removed):\n${JSON.stringify(withoutPrices(asPicked(est))).slice(0, 120_000)}\n\nSCOPE WALK TRANSCRIPTS:\n${walks.join("\n---\n") || "(none)"}\n\nHUNTER'S NOTES:\n${notes || "(none)"}\n\nTEAM NOTES:\n${team || "(none)"}\n\nEMAILS AND TEXTS:\n${said || "(none)"}`,
      schema: REVIEW_SCHEMA,
    });
    return { review: (out?.findings ?? []).filter((f) => f?.what).slice(0, 25).map((f) => ({ level: f.level === "wrong" ? "wrong" : "look", where: String(f.where ?? ""), what: String(f.what) })), note: "" };
  } catch (e) {
    return { review: [], note: `The read-through against your notes couldn't be done right now (${(e as Error).message.slice(0, 120)}).` };
  }
}

/** The skill's own lines as findings: "Bathroom, Paint the walls: ..." goes under its room. */
function skillFindings(est: Estimate, r: SkillCheck): Finding[] {
  const names = [...new Set([...(Array.isArray(est.sections) ? est.sections : []), ...(Array.isArray(est.rooms) ? est.rooms : [])].map((s) => String(s?.name ?? "").trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const one = (level: Finding["level"]) => (line: string): Finding => {
    const where = names.find((n) => line.toLowerCase().startsWith(n.toLowerCase()) && /^[,:]\s/.test(line.slice(n.length)));
    return where ? { level, where, what: line.slice(where.length).replace(/^[,:]\s+/, "") } : { level, where: "", what: line };
  };
  return [...r.wrong.map(one("wrong")), ...r.look.map(one("look"))];
}

/** Each thing said once, by the skill's check when it could run, else by the plain check here. */
async function facts(hub: Hub, file: string, est: Estimate, itel: ItelFact[]): Promise<Pick<EstimateCheck, "lines" | "pricesOk" | "findings" | "blocked">> {
  const skill = await new EstimateSkill(hub.cfg.skillDir, hub.cfg.python).checkEstimate(file);
  if (!skill) return checkFacts(hub, est, itel);
  const own = ((): ReturnType<typeof checkFacts> => {
    // (An estimate in the wrong shape: the skill has said what's wrong with it.)
    try { return checkFacts(hub, est, itel, true); } catch { return { lines: 0, pricesOk: 0, findings: [] }; }
  })();
  return { ...own, findings: [...skillFindings(est, skill), ...own.findings], blocked: skill.wrong.length > 0 };
}

export async function checkEstimate(hub: Hub, n: number, o: { review?: boolean } = {}): Promise<EstimateCheck | null> {
  const f = hub.jobs.path(n, "estimate", "estimate.json");
  if (!existsSync(f)) return null;
  let est: Estimate;
  try { est = JSON.parse(readFileSync(f, "utf8")); } catch (e) { return { at: new Date().toISOString(), lines: 0, pricesOk: 0, findings: [{ level: "wrong", where: "Estimate", what: `estimate.json can't be read: ${(e as Error).message}` }], review: [], reviewNote: "" }; }
  const { itelReports } = await import("./itel.js");
  const itel = (await itelReports(hub, n, { cachedOnly: true }).catch(() => [])).map((r): ItelFact => (r.summary ? { material: r.summary.material, unitPrice: r.summary.unitPrice, unit: r.summary.unit, includesInstall: r.summary.includesInstall, file: r.file } : { material: "", unitPrice: null, unit: "", file: r.file, unread: true }));
  const found = await facts(hub, f, est, itel);
  const r = o.review === false ? { review: [], note: "" } : await reviewAgainstSources(hub, n, est);
  return { at: new Date().toISOString(), ...found, review: r.review, reviewNote: r.note };
}

/** The check as a short message for the Estimator's chat. */
export function checkText(c: EstimateCheck): string {
  const all = [...c.findings, ...c.review];
  const wrong = all.filter((x) => x.level === "wrong"), look = all.filter((x) => x.level === "look");
  const line = (x: Finding) => `- ${x.where ? `**${x.where}:** ` : ""}${x.what.replace(new RegExp(`^${x.where.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*`), "")}`;
  return [
    `**Keystone's check (free, no Claude used)**`,
    c.blocked ? "**The documents can't be made until what looks wrong below is fixed.** Any PDFs already on the job are from before." : "",
    `${c.pricesOk} of ${c.lines} line${c.lines === 1 ? "" : "s"} match the price list or price book exactly.${!all.length ? " Nothing else stood out." : ""}`,
    wrong.length ? `\n**Looks wrong (${wrong.length})**\n${wrong.map(line).join("\n")}` : "",
    look.length ? `\n**Worth a look (${look.length})**\n${look.map(line).join("\n")}` : "",
    c.reviewNote ? `\n${c.reviewNote}` : "",
  ].filter(Boolean).join("\n");
}
