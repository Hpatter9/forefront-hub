import { describe, expect, it } from "vitest";
import { signaturePhone } from "../src/workflows/adjusterFix.js";
import { guessAdjuster } from "../src/workflows/reminders.js";
import { testHub } from "./helpers.js";

describe("Fix it: the adjuster from the job's emails", () => {
  it("takes the phone the adjuster signs with, not one everybody's emails carry", () => {
    const theirs = ["Thanks,\nKim Lee\nField Adjuster\nC: 720-555-0188\nOffice (800) 555-0100", "Kim Lee | 720.555.0188"];
    const others = ["Hunter Patterson\nForefront\n(800) 555-0100"];
    expect(signaturePhone(theirs, others)).toBe("(720) 555-0188");
    expect(signaturePhone(["no number here"], [])).toBe("");
  });

  it("an adjuster writing from an insurer's or adjusting firm's address is found without the claim number", () => {
    const { hub } = testHub();
    hub.jobs.upsert(7301, { name: "Ortiz", carrier: "", claimNumber: "", insurance: "claim", customer: { name: "Ana Ortiz", email: "ana@gmail.com", phone: "", company: "", attention: "" } });
    const j = hub.jobs.get(7301);
    const people = [
      { addr: "Kim Lee <klee@crawco.com>", name: "Kim Lee", text: "Re: 12 Elm St estimate", at: "2026-11-20" },
      { addr: "ana@gmail.com", name: "Ana Ortiz", text: "Re: 12 Elm St estimate", at: "2026-11-20" },
      { addr: "Bob <bob@tileshop.com>", name: "Bob", text: "Tile order", at: "2026-11-21" },
    ];
    expect(guessAdjuster(j, people, "hunter@forefrontteam.com")).toMatchObject({ email: "klee@crawco.com" });
  });
});
