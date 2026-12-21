import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { asLater } from "../core/approval.js";
import type { Hub } from "../hub.js";

/**
 * Keeping the estimator's prices current, using the Estimator's own commands (no pricing rules here):
 *  - Once a month `python -m estimator refresh-prices` rebuilds the skill's price book from the estimate library on this
 *    PC (recent prices, when each item was last used, Forefront's own yearly price increase).
 *  - A new Xactimate rate sheet saved to Downloads ("PRICELIST_DENVER....pdf", with its "..._COMPONENTS_...pdf") is
 *    offered on a card and, on Yes, loaded with `python -m estimator import-pricelist`.
 */
const stateFile = (hub: Hub) => path.join(hub.cfg.localDir, "price-upkeep.json");
interface State { refreshedAt?: string; /** When it was last rebuilt early because the price book had lost its current prices. */ healedAt?: string; imported: Record<string, string> }
function load(hub: Hub): State {
  try { return { imported: {}, ...JSON.parse(readFileSync(stateFile(hub), "utf8")) }; } catch { return { imported: {} }; }
}
function save(hub: Hub, s: State) {
  mkdirSync(path.dirname(stateFile(hub)), { recursive: true });
  writeFileSync(stateFile(hub), JSON.stringify(s, null, 1));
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

/** Xactimate rate sheets in Downloads not loaded yet: each market's items PDF with its components PDF, if there is one. */
export function newRateSheets(hub: Hub): { items: string; components?: string; trade?: string; key: string }[] {
  const dir = hub.cfg.docusketch.downloadsDir;
  if (!existsSync(dir)) return [];
  const s = load(hub);
  const pdfs = readdirSync(dir).filter((f) => /^PRICELIST.*\.pdf$/i.test(f));
  const market = (f: string) => f.replace(/^PRICELIST[_ -]*/i, "").split(/[_ .-]/)[0].toUpperCase();
  const out: { items: string; components?: string; trade?: string; key: string }[] = [];
  // (The components and the trade summary go with their market's price list, not on their own.)
  for (const f of pdfs.filter((x) => !/COMPONENT|TRADE|SUMMARY/i.test(x))) {
    const file = path.join(dir, f);
    const key = `${f}|${Math.round(statSync(file).mtimeMs)}`;
    if (s.imported[key]) continue;
    const comp = pdfs.find((x) => /COMPONENT/i.test(x) && market(x) === market(f));
    const trade = pdfs.find((x) => /TRADE|SUMMARY/i.test(x) && market(x) === market(f));
    out.push({ items: file, components: comp ? path.join(dir, comp) : undefined, trade: trade ? path.join(dir, trade) : undefined, key });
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
    const yes = await asLater(() => hub.approver.confirm("Load this Xactimate price list into the estimator?", [
      `Found in Downloads: ${path.basename(sheet.items)}`,
      sheet.components ? `With its components: ${path.basename(sheet.components)}` : "No components PDF beside it",
      sheet.trade ? `With its trade summary: ${path.basename(sheet.trade)}` : "No trade summary beside it",
      "The estimator prices from it from now on; the same market's older month is removed.",
    ]));
    offering.delete(sheet.key);
    const s = load(hub);
    s.imported[sheet.key] = yes ? new Date().toISOString() : "skipped";
    save(hub, s);
    if (!yes) continue;
    const r = await estimator(hub, ["import-pricelist", sheet.items, ...(sheet.components ? ["--components", sheet.components] : []), ...(sheet.trade ? ["--trade-summary", sheet.trade] : [])]);
    hub.say(r.ok ? `Price list loaded: ${r.out.split("\n")[0]}` : `Couldn't load ${path.basename(sheet.items)}: ${r.out.split("\n").slice(-2).join(" ")}`);
    if (r.ok) loaded++;
  }
  return loaded;
}
