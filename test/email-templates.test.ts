import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { templateDraft, templateMenu } from "../src/workflows/emailTemplates.js";
import { testHub } from "./helpers.js";

describe("the job page's everyday emails", () => {
  const job = () => {
    const { hub } = testHub();
    hub.jobs.upsert(7401, { name: "Williams", stage: "Proposal Submitted", address: "20021 E 48th Place, Denver, CO 80249", claimNumber: "71-00015355", carrier: "Liberty Mutual",
      customer: { name: "Blake Williams", email: "blake@example.com", phone: "", company: "", attention: "" },
      adjuster: { name: "Kim Lee", email: "klee@example.com", phone: "" } });
    return hub;
  };

  it("fills in the names, address and claim number, addressed to the right person", () => {
    const hub = job();
    const f = templateDraft(hub, 7401, "adjusterFollowup");
    expect(f.to).toEqual(["Kim Lee <klee@example.com>"]);
    expect(f.subject).toBe("Claim 71-00015355 – 20021 E 48th Place");
    expect(f.body).toMatch(/^Hi Kim,\n\nI wanted to check in on the estimate I sent over for 20021 E 48th Place, Denver \(claim 71-00015355\)/);
    expect(f.body).not.toMatch(/\{\w+\}/);
    const h = templateDraft(hub, 7401, "homeownerFollowup");
    expect(h.to).toEqual(["Blake Williams <blake@example.com>"]);
    expect(h.body.startsWith("Hi Blake,")).toBe(true);
  });

  it("attaches the agreement when it's in the folder, and says so when it isn't", () => {
    const hub = job();
    expect(templateDraft(hub, 7401, "agreement")).toMatchObject({ attach: [], note: expect.stringContaining("the agreement") });
    const dir = hub.jobs.path(7401, "estimate");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "Williams - Reconstruction Agreement.pdf"), "%PDF");
    expect(templateDraft(hub, 7401, "agreement").attach).toEqual(["Williams - Reconstruction Agreement.pdf"]);
  });

  it("the hand-off copies the PM, and the menu puts the ones for this stage first", () => {
    const hub = job();
    const d = templateDraft(hub, 7401, "handoff");
    expect(d.subject).toBe("Project Handoff");
    expect(d.cc.length).toBe(1);
    const menu = templateMenu(hub.jobs.get(7401));
    expect(menu[0].fits).toBe(true);
    expect(menu.filter((x) => x.fits).map((x) => x.id)).toEqual(expect.arrayContaining(["homeownerFollowup", "adjusterFollowup"]));
  });
});

describe("emails to file show what they say", () => {
  it("keeps what the person wrote, without the quoted email or signature", async () => {
    const { emailSnippet } = await import("../src/workflows/inbox.js");
    const body = "Hi Hunter,\n\nThe tile for the hall bath came in. Can you swing by Thursday?\n\nThanks,\nDana\n--\nDana Forbes\n\nOn Mon, Nov 30, 2026 at 9:00 AM Hunter wrote:\n> old stuff";
    expect(emailSnippet(body)).toBe("Hi Hunter, The tile for the hall bath came in. Can you swing by Thursday? Thanks, Dana");
    expect(emailSnippet("x ".repeat(400), 50).endsWith("…")).toBe(true);
  });
});
