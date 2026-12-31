import { describe, expect, it } from "vitest";
import { MockTexts } from "../src/connectors/texts/index.js";
import { codesIn, offerTextCodes } from "../src/workflows/textCodes.js";
import { testHub } from "./helpers.js";

const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
const shown = (t: string, asked = "") => codesIn(t, asked).codes.map((c) => c.shown);

describe("codes in a text", () => {
  it("finds lockbox, door, garage and alarm codes however they're written", () => {
    expect(shown("The garage code is 4417 and the front door lock box is 0912.")).toEqual(["Garage 4417", "Lockbox 0912"]);
    expect(shown("front door:20404\n102 - 3131 lockbox red sticker in the entry")).toEqual(["Front door 20404", "Lockbox 3131"]);
    expect(shown("Entry codes:\n57123 front door\n45002 unit 450")).toEqual(["Front door 57123", "Unit 450 45002"]);
    expect(shown("Use hashtag 7788 on the house keyboard then come up to 1502")).toEqual(["Door #7788"]);
    expect(shown("Alarm code 9090, side door")).toEqual(["Alarm 9090"]);
    expect(codesIn("I think it's 2727 lol", "Can I get the garage door code?")).toMatchObject({ unsure: true, codes: [{ shown: "Garage 2727" }] });
    expect(codesIn("The key is under the mat by the back door").codes[0].kind).toBe("key");
  });
  it("leaves everything else alone", () => {
    for (const t of ["Your verification code is 482913", "Loved “The garage code is 4417”", "The WUI code 1450 requires 100%", "Garage door is $1450", "I'll be at the garage at 1130", "Meet me at 1336 Oak St by the garage", "Call Pat at (303) 555-0100 for the code", "2400 sf garage", "Is there a lockbox?", "2727"]) expect(shown(t), t).toEqual([]);
  });
});

describe("offering them for Homebase", () => {
  const setup = (texts: { handle: string; text: string; fromMe?: boolean; h: number }[]) => {
    const t = testHub();
    t.hub.texts = new MockTexts(texts.map((x, i) => ({ id: String(i), handle: x.handle, fromMe: !!x.fromMe, at: ago(x.h), text: x.text })));
    return t;
  };
  const phoneOf = (t: ReturnType<typeof testHub>, n: number, phone: string) => t.hub.jobs.upsert(n, { name: "Sample", stage: "Estimating", address: "123 Main St, Denver, CO 80211", customer: { name: "Jane Sample", email: "", phone, company: "", attention: "" } });

  it("asks once on one card, saves the code with the text as its source, and never asks again", async () => {
    const t = setup([{ handle: "+13035550100", text: "What's the garage code?", fromMe: true, h: 3 }, { handle: "+13035550100", text: "I think it's 2727", h: 2 }]);
    phoneOf(t, 9001, "(303) 555-0100");
    expect(await offerTextCodes(t.hub)).toEqual([9001]);
    expect(t.approver.asked).toHaveLength(1);
    expect(t.approver.asked[0].details[0]).toContain("Garage 2727 (not confirmed)");
    const w = t.homebase.writes.filter((x) => x.op === "updateFields");
    expect(w).toHaveLength(1);
    expect(w[0].args).toMatchObject({ gateCode: "Garage 2727 (not confirmed)", accessNotes: expect.stringMatching(/text from Jane Sample: "I think it's 2727"/) });
    expect(t.hub.jobs.get(9001).access.gateCode).toContain("2727");
    expect(await offerTextCodes(t.hub)).toEqual([]);
    expect(t.approver.asked).toHaveLength(1);
  });

  it("a changed lockbox code replaces the old one, which stays in the notes", async () => {
    const t = setup([{ handle: "+13035550100", text: "New lockbox code is 5151", h: 2 }]);
    phoneOf(t, 9001, "(303) 555-0100");
    await t.homebase.updateFields(9001, { lockboxCode: "4471", accessNotes: "Dog in the yard" });
    await offerTextCodes(t.hub);
    expect(t.homebase.writes.at(-1)!.args).toMatchObject({ lockboxCode: "5151", accessNotes: expect.stringMatching(/^Dog in the yard\n.*Before that: lockbox 4471\.$/) });
  });

  it("says nothing about a code already on the job, a No sticks, and a text with no job only gets a notice", async () => {
    const t = setup([{ handle: "+13035550100", text: "Lockbox is 4471", h: 2 }, { handle: "+17205550123", text: "Gate code 8080", h: 1 }]);
    phoneOf(t, 9001, "(303) 555-0100");
    await t.homebase.updateFields(9001, { lockboxCode: "4471" });
    expect(await offerTextCodes(t.hub)).toEqual([]);
    expect(t.approver.asked).toEqual([]);
    expect(t.said.join(" ")).toContain("Gate code 8080");
    const n = setup([{ handle: "+13035550100", text: "Lockbox is 6161", h: 2 }]);
    phoneOf(n, 9001, "(303) 555-0100");
    (n.approver as any).answer = false;
    await offerTextCodes(n.hub); await offerTextCodes(n.hub);
    expect(n.approver.asked).toHaveLength(1);
    expect(n.homebase.writes).toEqual([]);
  });

  it("a code passed on by someone else goes to the job the text names", async () => {
    const t = setup([{ handle: "+17205550123", text: "For 123 Main St: lockbox 6161", h: 2 }]);
    phoneOf(t, 9001, "(303) 555-0100");
    expect(await offerTextCodes(t.hub)).toEqual([9001]);
  });
});
