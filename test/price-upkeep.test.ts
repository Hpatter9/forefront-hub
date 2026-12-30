import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { correctFromNewerEstimates, newRateSheets, offerRateSheets, refreshPriceHistory } from "../src/workflows/priceUpkeep.js";
import { testHub } from "./helpers.js";

describe("keeping prices current", () => {
  it("finds a new Xactimate rate sheet in Downloads with its components PDF, and asks before loading it", async () => {
    const { hub } = testHub(false); // Hunter says no
    const dl = path.join(hub.cfg.localDir, "dl");
    mkdirSync(dl, { recursive: true });
    hub.cfg.docusketch.downloadsDir = dl;
    writeFileSync(path.join(dl, "PRICELIST_DENVER_FINAL_DRAFT_CON.pdf"), "%PDF");
    writeFileSync(path.join(dl, "PRICELIST_DENVER_COMPONENTS_CON.pdf"), "%PDF");
    writeFileSync(path.join(dl, "Smith - Reconstruction Estimate.pdf"), "%PDF");
    writeFileSync(path.join(dl, "PRICELIST_DENVER_TRADE_SUMMARY.pdf"), "%PDF");
    const found = newRateSheets(hub);
    expect(found.map((x) => [path.basename(x.items), path.basename(x.components ?? ""), path.basename(x.trade ?? "")])).toEqual([["PRICELIST_DENVER_FINAL_DRAFT_CON.pdf", "PRICELIST_DENVER_COMPONENTS_CON.pdf", "PRICELIST_DENVER_TRADE_SUMMARY.pdf"]]);
    // Nothing loaded, and it isn't asked again.
    expect(await offerRateSheets(hub)).toBe(0);
    expect(newRateSheets(hub)).toEqual([]);
  });

  it("rebuilds early, once, when a skill update took the current prices out of the price book", async () => {
    const { hub } = testHub();
    hub.cfg.estimatorDir = path.join(hub.cfg.localDir, "estimator");
    hub.cfg.skillDir = path.join(hub.cfg.estimatorDir, "skill");
    // A pretend Estimator whose refresh works but adds no column, so a second early rebuild would show up as a loop.
    mkdirSync(path.join(hub.cfg.estimatorDir, "data"), { recursive: true });
    mkdirSync(path.join(hub.cfg.estimatorDir, "estimator"), { recursive: true });
    mkdirSync(path.join(hub.cfg.skillDir, "references"), { recursive: true });
    writeFileSync(path.join(hub.cfg.estimatorDir, "data", "library.db"), "");
    writeFileSync(path.join(hub.cfg.estimatorDir, "estimator", "__main__.py"), "print('rebuilt')\n");
    const book = path.join(hub.cfg.skillDir, "references", "price_book.csv");
    writeFileSync(book, "description,median_price,now_price\n");
    const now = Date.parse("2026-12-21T12:00:00Z"), day = 864e5;
    expect(await refreshPriceHistory(hub, { now })).toMatch(/rebuilt/);
    expect(await refreshPriceHistory(hub, { now: now + day })).toBeNull();
    writeFileSync(book, "description,median_price\n");
    expect(await refreshPriceHistory(hub, { now: now + 2 * day })).toMatch(/rebuilt/);
    expect(await refreshPriceHistory(hub, { now: now + 3 * day })).toBeNull();
  });

  it("reads the job folders for newer Xactimate prices once a week, and the next day when it didn't finish", async () => {
    const { hub } = testHub();
    hub.cfg.estimatorDir = path.join(hub.cfg.localDir, "estimator");
    hub.cfg.skillDir = path.join(hub.cfg.estimatorDir, "skill");
    mkdirSync(hub.cfg.jobsRoot, { recursive: true });
    mkdirSync(path.join(hub.cfg.estimatorDir, "estimator"), { recursive: true });
    mkdirSync(path.join(hub.cfg.skillDir, "references"), { recursive: true });
    const main = path.join(hub.cfg.estimatorDir, "estimator", "__main__.py");
    writeFileSync(main, "import sys\nprint(' '.join(sys.argv[1:]))\n");
    const now = Date.parse("2026-12-21T12:00:00Z"), day = 864e5;
    expect(await correctFromNewerEstimates(hub, { now })).toBeNull(); // no price list loaded here
    writeFileSync(path.join(hub.cfg.skillDir, "references", "xactimate_prices.csv"), "description,unit,price,price_list\n");
    expect(await correctFromNewerEstimates(hub, { now })).toBe(`newer-prices ${hub.cfg.jobsRoot}`);
    expect(await correctFromNewerEstimates(hub, { now: now + 6 * day })).toBeNull();
    writeFileSync(main, "raise SystemExit('stopped')\n");
    expect(await correctFromNewerEstimates(hub, { now: now + 8 * day })).toMatch(/Couldn't read/);
    expect(await correctFromNewerEstimates(hub, { now: now + 8.5 * day })).toBeNull();
    writeFileSync(main, "print('ok')\n");
    expect(await correctFromNewerEstimates(hub, { now: now + 9.1 * day })).toBe("ok");
  });

  it("doesn't try to rebuild the price history on a PC without the estimate library", async () => {
    const { hub } = testHub();
    hub.cfg.estimatorDir = path.join(hub.cfg.localDir, "no-estimator");
    expect(await refreshPriceHistory(hub)).toBeNull();
  });
});

describe("a rate sheet that's a problem", () => {
  function downloads(answer = true) {
    const t = testHub(answer);
    const dl = path.join(t.hub.cfg.localDir, "dl");
    mkdirSync(dl, { recursive: true });
    t.hub.cfg.docusketch.downloadsDir = dl;
    const put = (name: string, daysAgo = 0) => { const f = path.join(dl, name); writeFileSync(f, "%PDF"); const at = new Date(Date.now() - daysAgo * 864e5); utimesSync(f, at, at); };
    return { ...t, put };
  }
  const names = (x: { items: string; components?: string; trade?: string }) => [x.items, x.components, x.trade].map((f) => (f ? path.basename(f) : ""));

  it("that wouldn't load is said on screen and offered again the next day, not forgotten", async () => {
    const { hub, put } = downloads();
    hub.cfg.python = process.execPath; // "node -m estimator ..." fails
    hub.cfg.estimatorDir = hub.cfg.localDir;
    const notices: string[] = [];
    hub.notice = (m) => void notices.push(m);
    put("PRICELIST_DENVER_DEC26.pdf");
    expect(await offerRateSheets(hub)).toBe(0);
    expect(notices.join(" ")).toMatch(/PRICELIST_DENVER_DEC26\.pdf didn't load/);
    expect(newRateSheets(hub)).toEqual([]); // not at every sync
    expect(newRateSheets(hub, Date.now() + 25 * 3600e3)).toHaveLength(1);
  });

  it("is only the newest month, with that month's own components", () => {
    const { hub, put } = downloads();
    put("PRICELIST_DENVER_NOV26.pdf", 30); put("PRICELIST_DENVER_COMPONENTS_NOV26.pdf", 30);
    put("PRICELIST_DENVER_DEC26.pdf"); put("PRICELIST_DENVER_COMPONENTS_DEC26.pdf");
    put("PRICELIST_BOULDER_DEC26.pdf"); put("PRICELIST_BOULDER_COMPONENTS_NOV26.pdf", 30);
    expect(newRateSheets(hub).map(names).sort()).toEqual([
      ["PRICELIST_BOULDER_DEC26.pdf", "", ""], // last month's components aren't its own
      ["PRICELIST_DENVER_DEC26.pdf", "PRICELIST_DENVER_COMPONENTS_DEC26.pdf", ""],
    ]);
  });

  it("whose card nobody answered is offered again", async () => {
    const { hub, put } = downloads();
    put("PRICELIST_DENVER_DEC26.pdf");
    hub.approver = { confirm: async () => false, confirmOrReply: async () => ({ yes: false, expired: true }) as { yes: boolean } };
    expect(await offerRateSheets(hub)).toBe(0);
    expect(newRateSheets(hub)).toHaveLength(1);
  });

  it("a typed answer that isn't yes or no doesn't load it or turn it down for good", async () => {
    const { hub, put } = downloads();
    put("PRICELIST_DENVER_DEC26.pdf");
    hub.approver = { confirm: async () => false, confirmOrReply: async () => ({ yes: false, reply: "is this the new one?" }) };
    const shown: string[] = [];
    hub.notice = (m) => shown.push(m);
    expect(await offerRateSheets(hub)).toBe(0);
    expect(shown.join()).toMatch(/only takes yes or no/);
    expect(newRateSheets(hub)).toEqual([]);
    expect(newRateSheets(hub, Date.now() + 25 * 3600e3)).toHaveLength(1);
  });
});
