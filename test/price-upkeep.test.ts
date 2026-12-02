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

  it("doesn't try to rebuild the price history on a PC without the estimate library", async () => {
    const { hub } = testHub();
    hub.cfg.estimatorDir = path.join(hub.cfg.localDir, "no-estimator");
    expect(await refreshPriceHistory(hub)).toBeNull();
  });
});
