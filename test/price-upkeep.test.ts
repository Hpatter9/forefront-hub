import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { newRateSheets, offerRateSheets, refreshPriceHistory } from "../src/workflows/priceUpkeep.js";
import { testHub } from "./helpers.js";

describe("keeping prices current", () => {
  it("finds a new Xactimate rate sheet in Downloads with its components PDF, and asks before loading it", async () => {
    const { hub } = testHub();
    const dl = path.join(hub.cfg.localDir, "dl");
    mkdirSync(dl, { recursive: true });
    hub.cfg.docusketch.downloadsDir = dl;
    writeFileSync(path.join(dl, "PRICELIST_DENVER_FINAL_DRAFT_CON.pdf"), "%PDF");
    writeFileSync(path.join(dl, "PRICELIST_DENVER_COMPONENTS_CON.pdf"), "%PDF");
    writeFileSync(path.join(dl, "Smith - Reconstruction Estimate.pdf"), "%PDF");
    writeFileSync(path.join(dl, "PRICELIST_DENVER_TRADE_SUMMARY.pdf"), "%PDF");
    const found = newRateSheets(hub);
    expect(found.map((x) => [path.basename(x.items), path.basename(x.components ?? ""), path.basename(x.trade ?? "")])).toEqual([["PRICELIST_DENVER_FINAL_DRAFT_CON.pdf", "PRICELIST_DENVER_COMPONENTS_CON.pdf", "PRICELIST_DENVER_TRADE_SUMMARY.pdf"]]);
    hub.approver.confirm = async () => false; // Hunter says no: nothing loaded, and it isn't asked again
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

  it("doesn't try to rebuild the price history on a PC without the estimate library", async () => {
    const { hub } = testHub();
    hub.cfg.estimatorDir = path.join(hub.cfg.localDir, "no-estimator");
    expect(await refreshPriceHistory(hub)).toBeNull();
  });
});
