import { describe, expect, it } from "vitest";
import { asPicked, pickedText } from "../src/core/pickedScope.js";
import { withoutPrices } from "../src/workflows/subReport.js";

const EST = {
  sections: [
    { name: "Kitchen", items: [{ description: "Paint walls" }, { description: "Haul debris", owner_can_do: "Hauling" }] },
    { name: "Pantry", option: "Pantry Repairs", items: [{ description: "Pantry shelf" }] },
    { name: "Den", option: "New Den Floor", items: [{ description: "Den laminate" }] },
  ],
  trades: [{ trade: "Flooring", option: "New Den Floor", bullets: ["Den laminate"] }],
  rooms: [{ name: "Kitchen" }, { name: "Pantry" }, { name: "Den" }],
  scopes: [{ option: "New Den Floor" }], intro: "Two options",
};

describe("the scope the customer picked", () => {
  it("leaves out what was turned down and what the owner does", () => {
    const s = JSON.stringify(asPicked({ ...EST, accepted_options: ["pantry  repairs"], owner_doing: ["Hauling"] }).sections);
    expect(s).toContain("Paint walls");
    expect(s).toContain("Pantry shelf");
    expect(s).not.toContain("Den laminate");
    expect(s).not.toContain("Haul debris");
    expect(asPicked({ ...EST, accepted_options: [] }).rooms.map((r) => r.name)).toEqual(["Kitchen"]);
  });
  it("changes nothing until a package is picked, or when the text isn't an estimate", () => {
    expect(asPicked(EST)).toBe(EST);
    expect(pickedText("not json")).toBe("not json");
  });
  it("takes out the O&P printed on a converted Xactimate line", () => {
    const s = JSON.stringify(withoutPrices({ items: [{ description: "Drywall", printed: { op: 46.59, op_pct: 20 }, op: 3.21 }] }));
    expect(s).toContain("Drywall");
    expect(s).not.toMatch(/46\.59|3\.21|op_pct/);
  });
});
