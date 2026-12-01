import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { syncAll } from "../src/workflows/background.js";
import { dismiss } from "../src/workflows/dismissed.js";
import { CARD_FILE, INDEX_FILE, PHONE_DIR, readPhoneInbox, writeJobCards } from "../src/workflows/jobCards.js";
import { testHub } from "./helpers.js";

describe("job cards in the (Drive) job folders", () => {
  it("writes every open job's card in one file for the phone, and a readable card per job, after a sync", async () => {
    const { hub } = testHub();
    await syncAll(hub);
    const index = JSON.parse(readFileSync(path.join(hub.jobs.root, INDEX_FILE), "utf8"));
    const c = index.jobs.find((x: any) => x.jobNumber === 9001);
    expect(c).toMatchObject({ name: "Sample", address: "123 Main St, Denver, CO 80211", access: { lockboxCode: "4471", gateCode: "#1234" }, team: { projectManager: "Shannon Hoag" } });
    expect(c.people.map((p: any) => p.name)).toEqual(expect.arrayContaining(["Jane Sample", "Alex Adjuster"]));
    expect(c.folder).toBe(path.basename(hub.jobs.folder(9001)));
    const md = readFileSync(path.join(hub.jobs.folder(9001), CARD_FILE), "utf8");
    expect(md).toContain("# Sample (job #9001)");
    expect(md).toContain("- Lockbox: 4471");
    expect(md).toContain("- Project manager: Shannon Hoag");
    expect(md).not.toMatch(/\n\n\n/);
    // Nothing changed: nothing is rewritten (Drive isn't asked to upload the same files again).
    expect(writeJobCards(hub)).toBe(0);
    // What he took off the dashboard with ✕, the calendar and the reply check ride along for the phone's My day.
    hub.jobs.upsert(9001, { calendar: { walkedAt: "2026-11-30T17:00:00.000Z", lastVisitAt: "", nextAt: "", nextTitle: "", checkedAt: "" }, replyCheck: { key: "2026-11-30T10:00:00Z|Re: Flooring", needsReply: false, why: "a thank-you" } });
    dismiss(hub, "walk:9001:Set up the scope walk");
    writeJobCards(hub);
    const c2 = JSON.parse(readFileSync(path.join(hub.jobs.root, INDEX_FILE), "utf8")).jobs.find((x: any) => x.jobNumber === 9001);
    expect(c2).toMatchObject({ calendar: { walkedAt: "2026-11-30T17:00:00.000Z" }, replyCheck: { subject: "Re: Flooring", needsReply: false }, dismissed: ["walk"] });
  });

  it("puts what the phone saved into the job's log, once", async () => {
    const { hub } = testHub();
    await syncAll(hub);
    const dir = path.join(hub.jobs.folder(9001), PHONE_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "2026-11-30 1405 note.json"), JSON.stringify({ kind: "note", at: "2026-11-30T14:05:00-07:00", text: "Homeowner picked the gray LVP." }));
    writeFileSync(path.join(dir, "2026-11-30 1410 call.json"), JSON.stringify({ kind: "call", at: "2026-11-30T14:10:00-07:00", who: "Jane Sample", direction: "Inbound", text: "Asked about start date." }));
    expect(readPhoneInbox(hub)).toBe(2);
    expect(readPhoneInbox(hub)).toBe(0);
    const log = hub.jobs.get(9001).log.map((l) => l.what);
    expect(log).toContain("From the phone (2026-11-30 14:05): Note: Homeowner picked the gray LVP.");
    expect(log).toContain("From the phone (2026-11-30 14:10): Call from Jane Sample: Asked about start date.");
    expect(existsSync(path.join(dir, "2026-11-30 1405 note.json"))).toBe(true); // the phone's files are never touched
  });
});
