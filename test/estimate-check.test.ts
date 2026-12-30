import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MockGemini } from "../src/connectors/gemini/index.js";
import { Studio } from "../src/agent/studio.js";
import { checkEstimate, checkFacts, raisedBy, checkText } from "../src/workflows/estimateCheck.js";
import { ESTIMATOR_DIR, testHub } from "./helpers.js";

const SKILL = path.join(ESTIMATOR_DIR, "skill", "forefront-estimate");
/** A real row from the skill's price list, so the test follows the price file as it changes. */
function listRow() {
  const [head, ...rows] = readFileSync(path.join(SKILL, "references", "xactimate_prices.csv"), "utf8").split("\n").map((l) => l.split(","));
  const c = (n: string) => head.indexOf(n);
  const r = rows.find((x) => x.length === head.length && x[c("unit")] === "SF" && Number(x[c("price")]) > 0 && !x[c("description")].includes('"'))!;
  return { description: r[c("description")], unit: r[c("unit")], price: Number(r[c("price")]), list: r[c("price_list")] };
}
function setup() {
  const t = testHub();
  t.hub.cfg.skillDir = SKILL;
  t.hub.cfg.ai = { provider: "gemini", geminiKey: "k", geminiModel: "main", geminiFastModel: "fast" };
  t.hub.jobs.upsert(6700, { name: "Sample", address: "123 Main St, Denver, CO" });
  const put = (rel: string, text: string) => { const f = path.join(t.hub.jobs.folder(6700), rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); };
  return { ...t, put };
}
const estimate = (items: object[], row = listRow()) => ({ price_list: row.list, rooms: [{ name: "Hall Bath", floor_sf: 40, wall_sf: 208, ceiling_sf: 40, floor_perimeter_lf: 26 }], sections: [{ name: "Hall Bath", items }] });

describe("Keystone's free check of an estimate", () => {
  it("passes a line priced exactly from the job's price list", () => {
    const { hub } = setup();
    const row = listRow();
    const r = checkFacts(hub, estimate([{ description: row.description, quantity: 10, unit: row.unit, unit_price: row.price, price_source: "price_list" }]));
    expect(r).toMatchObject({ lines: 1, pricesOk: 1 });
    expect(r.findings.filter((f) => f.level === "wrong")).toEqual([]);
  });

  it("catches a wrong price, a zero quantity, a missing unit, a doubled line and more floor than the room has", () => {
    const { hub } = setup();
    const row = listRow();
    const r = checkFacts(hub, estimate([
      { description: row.description, quantity: 10, unit: row.unit, unit_price: row.price + 1, price_source: "price_list" },
      { description: row.description, quantity: 0, unit: row.unit, unit_price: row.price, price_source: "price_list" },
      { description: "Made-up floor covering nobody sells", quantity: 400, unit: "SF", unit_price: 3, price_source: "price_list" },
      { description: "Something with no unit", quantity: 1, unit: "", unit_price: 5, price_source: "estimated" },
    ]));
    const all = r.findings.map((f) => `${f.level}: ${f.what}`).join("\n");
    expect(all).toMatch(new RegExp(`wrong: .*is priced \\$${(row.price + 1).toFixed(2)}; the ${row.list} list says \\$${row.price.toFixed(2)}`));
    expect(all).toMatch(/wrong: .*has a quantity of 0/);
    expect(all).toMatch(/wrong: .*has no unit/);
    expect(all).toMatch(/look: .*400 SF is more than the room's floor \(40 SF\)/);
    expect(all).toMatch(/look: .*isn't in the price list or the price book/);
    expect(all).toMatch(/look: .*is on the list 2 times/);
    expect(all).toMatch(/look: .*priced by estimate/);
    expect(checkText({ at: "", ...r, review: [], reviewNote: "" })).toMatch(/\*\*Looks wrong \(\d\)\*\*/);
  });

  it("has Gemini compare the scope with what was said, never seeing a price", async () => {
    const { hub, put } = setup();
    const row = listRow();
    put("estimate/estimate.json", JSON.stringify(estimate([{ description: row.description, quantity: 10, unit: row.unit, unit_price: row.price, price_source: "price_list" }])));
    put("notes/notes.txt", "Homeowner also wants the hallway closet repainted.");
    hub.gemini = new MockGemini(() => JSON.stringify({ findings: [{ level: "wrong", where: "Hallway closet", what: "The notes say to repaint the hallway closet; the estimate has no closet." }] }));
    const c = (await checkEstimate(hub, 6700))!;
    expect(c.review).toEqual([{ level: "wrong", where: "Hallway closet", what: "The notes say to repaint the hallway closet; the estimate has no closet." }]);
    const sent = JSON.stringify((hub.gemini as MockGemini).requests[0]);
    expect(sent).toContain("hallway closet repainted");
    expect(sent).not.toContain("unit_price");
    expect(checkText(c)).toContain("**Hallway closet:** The notes say to repaint");
  });

  it("runs by itself after the estimator writes an estimate, and shows up in the conversation", async () => {
    const { hub } = setup();
    const row = listRow();
    const json = JSON.stringify(estimate([{ description: row.description, quantity: 10, unit: row.unit, unit_price: row.price + 2, price_source: "price_list" }]));
    const script = [{ calls: [{ name: "write_file", args: { path: "estimate/estimate.json", content: json } }] }, { text: "Estimate written." }, JSON.stringify({ findings: [] })];
    hub.gemini = new MockGemini((_r, n) => script[n] as never);
    const studio = new Studio(hub, () => {});
    await studio.send(6700, "New estimate", "gemini");
    const check = studio.view(6700).turns.find((t) => t.role === "check");
    expect(check?.text).toMatch(/Keystone's check \(free, no Claude used\)/);
    expect(check?.text).toMatch(/Looks wrong \(1\)/);
    // A message that doesn't touch the estimate doesn't trigger another check.
    hub.gemini = new MockGemini(() => "Nothing to change.");
    await studio.send(6700, "Thanks", "gemini");
    expect(studio.view(6700).turns.filter((t) => t.role === "check")).toHaveLength(1);
  });
});

describe("the check knows the skill's own rules", () => {
  /** "Electrical - Labor Minimum" on the first price list that has it. */
  function minimum() {
    const l = readFileSync(path.join(SKILL, "references", "xactimate_prices.csv"), "utf8").split("\n").find((x) => x.includes("Electrical - Labor Minimum,EA"))!;
    const list = l.match(/[A-Z0-9]+_[A-Z]{3}\d{2}/)![0], price = Number(l.match(/Electrical - Labor Minimum,EA,([\d.]+)/)![1]);
    return { list, price };
  }
  const check = (item: object, itel: Parameters<typeof checkFacts>[2] = [], room: object = {}) => {
    const { hub } = setup();
    const { list } = minimum();
    return checkFacts(hub, { price_list: list, rooms: [{ name: "Kitchen", floor_sf: 153.36, wall_sf: 362.91, ...room }], sections: [{ name: "Kitchen", items: [item] }] }, itel);
  };
  const line = (o: object) => ({ description: "Electrical - Labor Minimum", quantity: 1, unit: "EA", price_source: "price_list", ...o });

  it("a labor minimum less the labor already there is right when its note adds up", () => {
    const { price } = minimum();
    const less = Math.round((price - 53.02) * 100) / 100;
    expect(check(line({ unit_price: less, note: `Labor minimum $${price} less $53.02 electrical labor in the line items above` }))).toMatchObject({ pricesOk: 1, findings: [] });
    expect(check(line({ unit_price: price }))).toMatchObject({ pricesOk: 1, findings: [] });
    expect(check(line({ unit_price: less })).findings).toEqual([expect.objectContaining({ level: "look", what: expect.stringMatching(/note doesn't show the labor taken off/) })]);
    expect(check(line({ unit_price: less - 20, note: `Labor minimum $${price} less $53.02` })).findings).toEqual([expect.objectContaining({ level: "wrong", what: expect.stringMatching(/less \$53\.02, which is/) })]);
    expect(check(line({ unit_price: price * 1.05 })).findings[0].level).toBe("wrong");
  });

  it("takes a list price the skill has brought up to today, and nothing above that", () => {
    const { list, price } = minimum();
    expect(raisedBy("CODE8X_OCT26", new Date(2026, 9, 20))).toBe(1);
    expect(raisedBy("CODE8X_02MAY26", new Date(2026, 7, 20))).toBeCloseTo(1.006, 4);
    expect(raisedBy("CODE8X_OCT26", new Date(2030, 0, 1))).toBeCloseTo(1.0243, 4);
    const today = Math.round(price * raisedBy(list) * 100) / 100;
    expect(check(line({ unit_price: today }))).toMatchObject({ pricesOk: 1, findings: [] });
  });

  it("takes an ITEL price with the list's installation at today's price", () => {
    const { list } = minimum(), up = raisedBy(list);
    const install = readFileSync(path.join(SKILL, "references", "xactimate_prices.csv"), "utf8").split("\n").find((l) => /^R&R Carpet - per specs from independent carpet analysis,/i.test(l) && l.includes(list))!.split(",");
    const itel = [{ material: "Carpet", unitPrice: 30, unit: install[1], file: "files/ITEL/x.pdf", includesInstall: "no" as const }];
    const priced = (p: number) => check({ description: install[0], quantity: 10, unit: install[1], unit_price: Math.round(p * 100) / 100, price_source: "itel" }, itel);
    const labor = Number(install[2]);
    expect(priced(30 + labor * up).pricesOk).toBe(1);
    expect(priced(30 + labor).pricesOk).toBe(1);
    expect(priced(30 + labor * up + 5).pricesOk).toBe(0);
  });

  it("points out the price book's old labor minimum when the list has one", () => {
    const f = check(line({ description: "Electrical labor minimum", unit_price: 163.13, price_source: "price_book" })).findings;
    expect(f).toEqual([expect.objectContaining({ level: "look", what: expect.stringMatching(/old labor minimum.*electrical - labor minimum/) })]);
  });

  it("an ITEL report that hasn't been read yet isn't called missing", async () => {
    const itel = { description: "Carpet", quantity: 10, unit: "SF", unit_price: 4, price_source: "itel" };
    expect(check(itel).findings[0]).toMatchObject({ level: "wrong", what: expect.stringMatching(/no ITEL report/) });
    const { hub, put } = setup();
    put("files/ITEL/ITEL report.pdf", "%PDF");
    put("estimate/estimate.json", JSON.stringify(estimate([itel])));
    const c = (await checkEstimate(hub, 6700, { review: false }))!;
    expect(c.findings.map((x) => `${x.level} ${x.what}`).join()).toMatch(/look .*hasn't read ITEL report\.pdf yet/);
    expect(c.findings.some((x) => /no ITEL report/.test(x.what))).toBe(false);
  });

  it("takes a room's ceiling as its floor when the ceiling isn't given", () => {
    const paint = (quantity: number) => ({ description: "Paint the walls and ceiling - two coats", quantity, unit: "SF", unit_price: 1, price_source: "estimated" });
    const over = (r: ReturnType<typeof check>) => r.findings.some((x) => /more than the room's/.test(x.what));
    expect(over(check(paint(516.27)))).toBe(false);
    expect(over(check(paint(700)))).toBe(true);
  });
});
