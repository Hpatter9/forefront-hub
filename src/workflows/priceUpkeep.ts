import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readJson, writeJson } from "../core/jsonFile.js";
import path from "node:path";
import { asLater } from "../core/approval.js";
import type { Hub } from "../hub.js";
import { askCard } from "./askCard.js";

/**
 * Keeping the estimator's prices current, using the Estimator's own commands (no pricing rules here):
 *  - Once a month `python -m estimator refresh-prices` rebuilds the skill's price book from the estimate library on this
 *    PC (recent prices, when each item was last used, Forefront's own yearly price increase).
 *  - Once a week `python -m estimator newer-prices <jobs folder>` reads the Xactimate estimates in the job folders that
 *    are on a newer month than the loaded list and corrects the items that moved (price_updates.csv in the skill).
 *  - A new Xactimate rate sheet saved to Downloads ("PRICELIST_DENVER....pdf", with its "..._COMPONENTS_...pdf") is
 *    offered on a card and, on Yes, loaded with `python -m estimator import-pricelist`.
 */
const stateFile = (hub: Hub) => path.join(hub.cfg.localDir, "price-upkeep.json");
interface State { refreshedAt?: string; /** When the job folders were last read for newer Xactimate prices. */ newerAt?: string; /** When it was last rebuilt early because the price book had lost its current prices. */ healedAt?: string; imported: Record<string, string>; /** Sheets that wouldn't load, and when: offered again a day later. */ failed?: Record<string, string> }
function load(hub: Hub): State {
  return { imported: {}, ...readJson(stateFile(hub), {}) };
}
function save(hub: Hub, s: State) {
  writeJson(stateFile(hub), s, 1);
}

/** Runs one of the Estimator's commands in its folder; resolves with what it printed. */
function estimator(hub: Hub, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const [cmd, ...pre] = hub.cfg.python.split(" ");
    const child = spawn(cmd, [...pre, "-m", "estimator", ...args], { cwd: hub.cfg.estimatorDir, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    const t = setTimeout(() => child.kill(), 10 * 60_000);
    child.on("error", (e) => { clearTimeout(t); resolve({ ok: false, out: e.message }); });
    child.on("close", (code) => { clearTimeout(t); resolve({ ok: code === 0, out: out.trim() }); });
  });
}

/** Whether the skill's price book has the current prices the monthly rebuild adds (true when there's no price book). */
function hasCurrentPrices(hub: Hub): boolean {
  try { return readFileSync(path.join(hub.cfg.skillDir, "references", "price_book.csv"), "utf8").split("\n", 1)[0].includes("now_price"); } catch { return true; }
}

/** The monthly price-history rebuild (only on a PC that has the Estimator's estimate library). */
export async function refreshPriceHistory(hub: Hub, o: { force?: boolean; now?: number } = {}): Promise<string | null> {
  if (!existsSync(path.join(hub.cfg.estimatorDir, "data", "library.db"))) return null;
  const s = load(hub), now = o.now ?? Date.now();
  const age = (iso?: string) => (iso ? now - Date.parse(iso) : Infinity);
  // A skill update can put GitHub's older price book back (no now_price column): rebuild it now rather than next month.
  // Once a month at most, and not while waiting out a failed rebuild (those are dated 29 days back).
  const lost = age(s.refreshedAt) < 28 * 864e5 && age(s.healedAt) > 30 * 864e5 && !hasCurrentPrices(hub);
  if (lost) s.healedAt = new Date(now).toISOString();
  if (!o.force && !lost && age(s.refreshedAt) < 30 * 864e5) return null;
  const r = await estimator(hub, ["refresh-prices"]);
  if (!r.ok) {
    // Tried again tomorrow, not every sync (an Estimator without refresh-prices yet just waits for its update).
    s.refreshedAt = new Date(now - 29 * 864e5).toISOString();
    save(hub, s);
    return /invalid choice|refresh-prices/i.test(r.out) ? null : `Couldn't update the price history: ${r.out.split("\n").slice(-2).join(" ")}`;
  }
  s.refreshedAt = new Date(now).toISOString();
  save(hub, s);
  return r.out;
}

/**
 * Weekly: single prices off newer Xactimate estimates in the job folders, on a PC with a price list loaded. Reads only.
 * Not awaited by the sync: the first read of a Google Drive folder can take minutes (it picks up where it stopped).
 */
let reading = false;
export async function correctFromNewerEstimates(hub: Hub, o: { force?: boolean; now?: number } = {}): Promise<string | null> {
  if (reading || !existsSync(path.join(hub.cfg.skillDir, "references", "xactimate_prices.csv")) || !existsSync(path.join(hub.cfg.estimatorDir, "estimator")) || !existsSync(hub.cfg.jobsRoot)) return null;
  const now = o.now ?? Date.now(), last = load(hub).newerAt;
  if (!o.force && last && now - Date.parse(last) < 7 * 864e5) return null;
  reading = true;
  try {
    const r = await estimator(hub, ["newer-prices", hub.cfg.jobsRoot]);
    const s = load(hub);
    s.newerAt = new Date(r.ok ? now : now - 6 * 864e5).toISOString(); // didn't finish: tomorrow
    save(hub, s);
    if (!r.ok) return /invalid choice/i.test(r.out) ? null : `Couldn't read newer Xactimate prices: ${r.out.trim().split("\n").at(-1) || "it ran out of time and carries on from there tomorrow"}`;
    return r.out;
  } finally { reading = false; }
}

/** "PRICELIST_DENVER_DEC26.pdf" -> 2026*12+11; null when the name has no month. */
function monthIn(f: string): number | null {
  const m = f.match(/(?:^|[^A-Z])(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[ _-]?(?:20)?(\d{2})(?!\d)/i);
  return m ? (2000 + Number(m[2])) * 12 + ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(m[1].toUpperCase()) : null;
}

/**
 * The newest Xactimate rate sheet of each market in Downloads, when it isn't loaded yet, with its components and trade
 * summary PDFs. An older month is never offered: loading it would replace the newer one.
 */
export function newRateSheets(hub: Hub, now = Date.now()): { items: string; components?: string; trade?: string; key: string }[] {
  const dir = hub.cfg.docusketch.downloadsDir;
  if (!existsSync(dir)) return [];
  const s = load(hub);
  const pdfs = readdirSync(dir).filter((f) => /^PRICELIST.*\.pdf$/i.test(f));
  const market = (f: string) => f.replace(/^PRICELIST[_ -]*/i, "").split(/[_ .-]/)[0].toUpperCase();
  const saved = (f: string) => statSync(path.join(dir, f)).mtimeMs;
  // The one that belongs with a price list: the same month in its name, else (no month in the names) the one saved
  // closest to it. One named for another month isn't paired.
  const partner = (f: string, rx: RegExp) => {
    const month = monthIn(f);
    const all = pdfs.filter((x) => rx.test(x) && market(x) === market(f));
    const same = month === null ? [] : all.filter((x) => monthIn(x) === month);
    const pool = same.length ? same : month === null ? all : all.filter((x) => monthIn(x) === null);
    const best = pool.sort((a, b) => Math.abs(saved(a) - saved(f)) - Math.abs(saved(b) - saved(f)))[0];
    return best ? path.join(dir, best) : undefined;
  };
  const out: { items: string; components?: string; trade?: string; key: string }[] = [];
  // (The components and the trade summary go with their market's price list, not on their own.)
  const lists = pdfs.filter((x) => !/COMPONENT|TRADE|SUMMARY/i.test(x));
  const newer = (a: string, b: string) => { const x = monthIn(a), y = monthIn(b); return x !== null && y !== null && x !== y ? x - y : saved(a) - saved(b); };
  for (const m of new Set(lists.map(market))) {
    const f = lists.filter((x) => market(x) === m).sort(newer).at(-1)!;
    const key = `${f}|${Math.round(saved(f))}`;
    if (s.imported[key]) continue;
    if (s.failed?.[key] && now - Date.parse(s.failed[key]) < 864e5) continue; // it wouldn't load: tomorrow
    out.push({ items: path.join(dir, f), components: partner(f, /COMPONENT/i), trade: partner(f, /TRADE|SUMMARY/i), key });
  }
  return out;
}

/** Offers each new rate sheet on a card (To review) and loads the ones Hunter says yes to. */
const offering = new Set<string>();
export async function offerRateSheets(hub: Hub): Promise<number> {
  let loaded = 0;
  for (const sheet of newRateSheets(hub)) {
    if (offering.has(sheet.key)) continue; // its card is still waiting
    offering.add(sheet.key);
    const { answer, typed } = await asLater(() => askCard(hub, "Load this Xactimate price list into the estimator?", [
      `Found in Downloads: ${path.basename(sheet.items)}`,
      sheet.components ? `With its components: ${path.basename(sheet.components)}` : "No components PDF beside it",
      sheet.trade ? `With its trade summary: ${path.basename(sheet.trade)}` : "No trade summary beside it",
      "The estimator prices from it from now on; the same market's older month is removed.",
    ])).finally(() => offering.delete(sheet.key));
    if (answer === "expired") continue; // nobody answered: offered again
    if (typed) { // not a yes or a no: nothing is loaded, and it's asked again tomorrow
      const s = load(hub);
      s.failed = { ...(s.failed ?? {}), [sheet.key]: new Date().toISOString() };
      save(hub, s);
      hub.notice?.(`The price list wasn't loaded: that card only takes yes or no. Keystone asks again tomorrow.`);
      continue;
    }
    if (answer === "no") {
      const s = load(hub);
      s.imported[sheet.key] = "skipped";
      save(hub, s);
      continue;
    }
    offering.add(sheet.key); // (not offered again while it loads)
    const r = await estimator(hub, ["import-pricelist", sheet.items, ...(sheet.components ? ["--components", sheet.components] : []), ...(sheet.trade ? ["--trade-summary", sheet.trade] : [])]);
    offering.delete(sheet.key);
    const s = load(hub);
    if (r.ok) { s.imported[sheet.key] = new Date().toISOString(); delete s.failed?.[sheet.key]; loaded++; } else s.failed = { ...(s.failed ?? {}), [sheet.key]: new Date().toISOString() };
    save(hub, s);
    hub.say(r.ok ? `Price list loaded: ${r.out.split("\n")[0]}` : `Couldn't load ${path.basename(sheet.items)}: ${r.out.split("\n").slice(-2).join(" ")}`);
    if (!r.ok) hub.notice?.(`The new price list ${path.basename(sheet.items)} didn't load, so estimates still use the last one. Keystone offers it again tomorrow; if it fails again, tell Claude.`);
  }
  return loaded;
}
