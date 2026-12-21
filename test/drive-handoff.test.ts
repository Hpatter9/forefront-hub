import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MockDrive } from "../src/connectors/drive/index.js";
import type { FixedApprover } from "../src/core/approval.js";
import { DRIVE_ROOT, pullFromDrive, sendToDrive } from "../src/workflows/driveHandoff.js";
import { testHub } from "./helpers.js";

// The background check waits until the AI has stopped saving files (5 minutes): this is "a while later".
const LATER = () => ({ now: Date.now() + 6 * 60_000 });

function setup(answer = true) {
  const t = testHub(answer);
  const root = path.join(t.hub.cfg.stateDir, "drive");
  const drive = new MockDrive(root);
  t.hub.drive = drive;
  mkdirSync(path.join(root, DRIVE_ROOT), { recursive: true }); // the folder Claude made and shared
  t.hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211" });
  const put = (rel: string, text: string) => { const f = path.join(t.hub.jobs.folder(9001), rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); };
  const claude = (name: string, text: string) => { const f = path.join(root, DRIVE_ROOT, "9001 Sample", "from-claude", name); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); };
  return { ...t, root, drive, put, claude };
}

describe("writing estimates in a Claude chat through Google Drive", () => {
  it("puts the job's package and the request in Drive, mirroring the package each time", async () => {
    const { hub, root, put } = setup();
    put("notes/notes.txt", "Lockbox on the side gate.");
    put("sketch/Sample.ESX", "esx");
    put("photos/Tour_1/measurements_1st floor.jpg", "jpg"); put("photos/Tour_1/measurements_1st floor.png", "png"); put("photos/Tour_1/image_wall_measurements_B1.png", "png");
    const r = await sendToDrive(hub, 9001, "estimate", "Don't forget the washer and dryer reset");
    // DocuSketch's measured floor plans always go (one copy each), and the request names what was asked.
    expect(r.files).toEqual(expect.arrayContaining(["Sketch measurements_1st floor.jpg", "Sketch image_wall_measurements_B1.png"]));
    expect(r.files).not.toContain("Sketch measurements_1st floor.png");
    expect(r.folder).toBe(`${DRIVE_ROOT}/9001 Sample`);
    expect(r.files).toEqual(expect.arrayContaining(["Job brief.md", "Request.md"]));
    expect(r.files).not.toContain("Sample.ESX"); // encrypted: never sent
    const dir = path.join(root, DRIVE_ROOT, "9001 Sample", "for-claude");
    expect(readFileSync(path.join(dir, "Request.md"), "utf8")).toMatch(/job #9001 Sample[\s\S]*What Hunter wants:\*\* New estimate[\s\S]*washer and dryer reset[\s\S]*from-claude/);
    expect(readFileSync(path.join(dir, "Job brief.md"), "utf8")).toContain("Lockbox on the side gate.");
    expect(existsSync(path.join(root, DRIVE_ROOT, "9001 Sample", "from-claude"))).toBe(true);
    // A stale file from an earlier send is cleared out.
    writeFileSync(path.join(dir, "old.pdf"), "x");
    await sendToDrive(hub, 9001);
    expect(existsSync(path.join(dir, "old.pdf"))).toBe(false);
  });

  it("brings Claude's files into the estimate folder once, and asks before replacing an estimate", async () => {
    const { hub, claude, put } = setup(true);
    await sendToDrive(hub, 9001);
    expect(await pullFromDrive(hub)).toEqual([]); // nothing yet
    claude("estimate.json", '{"v":1}');
    claude("Sample - Xactimate Estimate.pdf", "%PDF one");
    claude("notes.exe", "nope"); // only documents come in
    expect(await pullFromDrive(hub, undefined, LATER())).toEqual([{ jobNumber: 9001, files: ["Sample - Xactimate Estimate.pdf", "estimate.json"] }]);
    const est = (f: string) => path.join(hub.jobs.folder(9001), "estimate", f);
    expect(readFileSync(est("estimate.json"), "utf8")).toBe('{"v":1}');
    expect(existsSync(est("notes.exe"))).toBe(false);
    expect((hub.approver as FixedApprover).asked).toHaveLength(0); // nothing was there to replace
    expect(await pullFromDrive(hub, undefined, LATER())).toEqual([]); // not twice
    // A revision: asks, keeps the old one.
    await new Promise((r) => setTimeout(r, 20));
    claude("estimate.json", '{"v":2}');
    void put;
    expect((await pullFromDrive(hub, undefined, LATER()))[0].files).toEqual(["estimate.json"]);
    expect((hub.approver as FixedApprover).asked.at(-1)!.action).toMatch(/Claude finished #9001 Sample\. Bring it into the job\?/);
    expect(readFileSync(est("estimate.json"), "utf8")).toBe('{"v":2}');
    expect(readFileSync(path.join(hub.jobs.folder(9001), "estimate", "revisions", "v1", "estimate.json"), "utf8")).toBe('{"v":1}');
  });

  it("leaves the files in Drive when Hunter says no, and asks again only when he presses the button", async () => {
    const { hub, claude, put } = setup(false);
    put("estimate/estimate.json", '{"mine":true}');
    await sendToDrive(hub, 9001);
    claude("estimate.json", '{"v":9}');
    expect(await pullFromDrive(hub, undefined, LATER())).toEqual([]);
    const asked = (hub.approver as FixedApprover).asked.length;
    expect(await pullFromDrive(hub, undefined, LATER())).toEqual([]); // the 2-minute check doesn't nag
    expect((hub.approver as FixedApprover).asked.length).toBe(asked);
    await pullFromDrive(hub, 9001); // the button asks again
    expect((hub.approver as FixedApprover).asked.length).toBe(asked + 1);
    expect(readFileSync(path.join(hub.jobs.folder(9001), "estimate", "estimate.json"), "utf8")).toBe('{"mine":true}');
  });

  it("says what to do when Drive isn't allowed yet or the folder isn't shared", async () => {
    const { hub, drive, root } = setup();
    drive.on = false;
    await expect(sendToDrive(hub, 9001)).rejects.toThrow(/Connect Gmail.*allow Google Drive/);
    drive.on = true;
    const { rmSync } = await import("node:fs");
    rmSync(path.join(root, DRIVE_ROOT), { recursive: true });
    await expect(sendToDrive(hub, 9001)).rejects.toThrow(/can't see the "Keystone hand-off" folder.*shared with/);
  });
});

describe("hand-off when the job folders are already in Google Drive", () => {
  it("uses the job folder itself: the package in for-claude, Claude's files picked up from from-claude", async () => {
    const { mkdirSync, writeFileSync, existsSync, readFileSync } = await import("node:fs");
    const { testHub } = await import("./helpers.js");
    const { pullJob } = await import("../src/workflows/pull.js");
    const { sendToDrive, pullFromDrive, jobsInDrive, driveLabel } = await import("../src/workflows/driveHandoff.js");
    const { hub } = testHub();
    process.env.JOBS_IN_DRIVE = "on";
    try {
      await pullJob(hub, 9001);
      expect(jobsInDrive(hub)).toBe(true);
      const r = await sendToDrive(hub, 9001, "estimate", "check the vanity");
      expect(r.files).toContain("Request.md");
      const req = readFileSync(hub.jobs.path(9001, "for-claude", "Request.md"), "utf8");
      expect(req).toMatch(/from-claude/);
      expect(req).toMatch(/check the vanity/);
      // Claude saves its work in from-claude (it syncs down to the PC).
      writeFileSync(hub.jobs.path(9001, "from-claude", "Sample - Reconstruction Estimate.pdf"), "pdf");
      writeFileSync(hub.jobs.path(9001, "from-claude", "estimate.json"), "{}");
      const got = await pullFromDrive(hub, undefined, LATER());
      expect(got).toEqual([{ jobNumber: 9001, files: expect.arrayContaining(["estimate.json", "Sample - Reconstruction Estimate.pdf"]) }]);
      expect(existsSync(hub.jobs.path(9001, "estimate", "estimate.json"))).toBe(true);
      expect(await pullFromDrive(hub, undefined, LATER())).toEqual([]); // nothing new the second time
      expect(driveLabel("G:\\My Drive\\Keystone\\Jobs\\3212 Gorrell\\for-claude")).toBe("Keystone/Jobs/3212 Gorrell/for-claude");
    } finally {
      delete process.env.JOBS_IN_DRIVE;
    }
  });
});

describe("adding to an estimate that's already there", () => {
  it("sends only the new DocuSketch files (plus the estimate as it stands) and lists what went before", async () => {
    const { writeFileSync, readFileSync, readdirSync } = await import("node:fs");
    const { testHub } = await import("./helpers.js");
    const { pullJob } = await import("../src/workflows/pull.js");
    const { sendToDrive } = await import("../src/workflows/driveHandoff.js");
    const { hub } = testHub();
    process.env.JOBS_IN_DRIVE = "on";
    try {
      await pullJob(hub, 9001);
      writeFileSync(hub.jobs.path(9001, "sketch", "Main floor DocuSketch.pdf"), "%PDF old");
      await sendToDrive(hub, 9001, "estimate");
      expect(readdirSync(hub.jobs.path(9001, "for-claude"))).toContain("Main floor DocuSketch.pdf");
      writeFileSync(hub.jobs.path(9001, "estimate", "estimate.json"), "{}"); // the estimate came back
      writeFileSync(hub.jobs.path(9001, "sketch", "Basement DocuSketch.pdf"), "%PDF new");
      const r = await sendToDrive(hub, 9001, "add", "basement bedroom too");
      expect(r.files).toEqual(expect.arrayContaining(["Basement DocuSketch.pdf", "estimate.json", "Job brief.md", "Request.md"]));
      expect(r.files).not.toContain("Main floor DocuSketch.pdf");
      const req = readFileSync(hub.jobs.path(9001, "for-claude", "Request.md"), "utf8");
      expect(req).toMatch(/Sent before, not repeated[\s\S]*sketch\/Main floor DocuSketch\.pdf/);
      expect(req).toMatch(/keep every room, line and price/);
      expect(req).toMatch(/basement bedroom too/);
      expect(readFileSync(hub.jobs.path(9001, "for-claude", "Job brief.md"), "utf8")).toMatch(/Only what's new since the last hand-off/);
      // A new estimate still sends everything.
      expect((await sendToDrive(hub, 9001, "estimate")).files).toContain("Main floor DocuSketch.pdf");
    } finally {
      delete process.env.JOBS_IN_DRIVE;
    }
  });
});

describe("a hand-off when the job folders are in Google Drive", () => {
  /** Runs with the jobs "in Drive" and gives back handy ways to act as Hunter and as the AI. */
  async function inDrive(fn: (t: ReturnType<typeof testHub> & { put: (n: number, rel: string, text: string) => void; read: (n: number, rel: string) => string }) => Promise<void>, answer = true) {
    const t = testHub(answer);
    process.env.JOBS_IN_DRIVE = "on";
    try {
      t.hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211" });
      t.hub.jobs.upsert(9002, { name: "Example", address: "45 Pine Ave, Boulder, CO 80302" });
      const at = (n: number, rel: string) => path.join(t.hub.jobs.folder(n), rel);
      await fn({ ...t, put: (n, rel, text) => { mkdirSync(path.dirname(at(n, rel)), { recursive: true }); writeFileSync(at(n, rel), text); }, read: (n, rel) => readFileSync(at(n, rel), "utf8") });
    } finally { delete process.env.JOBS_IN_DRIVE; }
  }
  /** A card that waits until the test answers it. */
  function waitingCard(hub: ReturnType<typeof testHub>["hub"]) {
    const asked: string[] = [];
    let answer!: (r: { yes: boolean; expired?: boolean }) => void;
    hub.approver = { confirm: async () => false, confirmOrReply: (a: string) => { asked.push(a); return new Promise((r) => { answer = r; }); } };
    return { asked, answer: (r: { yes: boolean; expired?: boolean }) => answer(r) };
  }
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true); };

  it("keeps sending what's new until an estimate comes back, and only then calls it part of the estimate", async () => {
    await inDrive(async ({ hub, put, read }) => {
      put(9001, "sketch/Main floor plan.pdf", "%PDF main");
      await sendToDrive(hub, 9001, "estimate");
      put(9001, "estimate/estimate.json", '{"v":1}');
      put(9001, "sketch/Basement floor plan.pdf", "%PDF basement");
      expect((await sendToDrive(hub, 9001, "add", "the basement")).files).toContain("Basement floor plan.pdf");
      // Pressed again before anything came back: the basement plan still goes, and isn't said to be priced.
      expect((await sendToDrive(hub, 9001, "add", "the basement, LVP")).files).toContain("Basement floor plan.pdf");
      expect(read(9001, "for-claude/Request.md")).not.toMatch(/- sketch\/Basement floor plan/);
      expect(read(9001, "for-claude/Request.md")).toMatch(/Sent before[\s\S]*sketch\/Main floor plan/);
      // The estimate changed (here by hand): now it has the basement.
      put(9001, "estimate/estimate.json", '{"v":2}');
      expect((await sendToDrive(hub, 9001, "revise", "carpet instead")).files).not.toContain("Basement floor plan.pdf");
      expect(read(9001, "for-claude/Request.md")).toMatch(/- sketch\/Basement floor plan/);
    });
  });

  it("still works with the record an older version wrote", async () => {
    await inDrive(async ({ hub, put }) => {
      const { createHash } = await import("node:crypto");
      const print = (x: string) => createHash("sha1").update(x).digest("hex").slice(0, 16);
      put(9001, "sketch/Main floor plan.pdf", "%PDF main");
      put(9001, "estimate/estimate.json", "{}");
      const old = (sentAt: string) => writeFileSync(path.join(hub.cfg.stateDir, "drive-handoff.json"), JSON.stringify({ jobs: { 9001: { name: "Sample", mode: "local", folderId: "", forId: "", fromId: "", sentAt, pulled: {}, declined: {}, sent: { "sketch/Main floor plan.pdf": print("%PDF main") } } } }));
      mkdirSync(hub.cfg.stateDir, { recursive: true });
      old(new Date(Date.now() - 3600e3).toISOString()); // the estimate came back after it
      expect((await sendToDrive(hub, 9001, "add")).files).not.toContain("Main floor plan.pdf");
      old(new Date(Date.now() + 3600e3).toISOString()); // nothing came back since
      expect((await sendToDrive(hub, 9001, "add")).files).toContain("Main floor plan.pdf");
    });
  });

  it("a waiting card holds up no other job, and answering it forgets nothing sent meanwhile", async () => {
    await inDrive(async ({ hub, put, read }) => {
      put(9001, "estimate/estimate.json", '{"v":1}');
      await sendToDrive(hub, 9001, "revise", "x");
      put(9001, "from-claude/estimate.json", '{"v":2}');
      const card = waitingCard(hub);
      const came: number[] = [];
      const first = pullFromDrive(hub, undefined, { ...LATER(), onIn: (r) => void came.push(r.jobNumber) });
      await until(() => card.asked.length === 1);
      // Meanwhile another job is sent and finished, and the next look brings it in without asking about the first again.
      await sendToDrive(hub, 9002, "estimate");
      put(9002, "from-claude/estimate.json", '{"b":1}');
      expect(await pullFromDrive(hub, undefined, LATER())).toEqual([{ jobNumber: 9002, files: ["estimate.json"] }]);
      expect(await pullFromDrive(hub, 9001)).toEqual([]); // the button doesn't raise a second card
      expect(card.asked).toHaveLength(1);
      put(9002, "from-claude/Example - Reconstruction Agreement.pdf", "%PDF");
      card.answer({ yes: true });
      await first;
      expect(came).toEqual([9001]);
      expect(read(9001, "estimate/estimate.json")).toBe('{"v":2}');
      const jobs = JSON.parse(readFileSync(path.join(hub.cfg.stateDir, "drive-handoff.json"), "utf8")).jobs;
      expect(jobs[9002].sentAt).toBeTruthy();
      expect(jobs[9002].pulled["estimate.json"]).toBeTruthy();
    });
  });

  it("a card nobody answered isn't a no: it's asked again", async () => {
    await inDrive(async ({ hub, put }) => {
      put(9001, "estimate/estimate.json", '{"v":1}');
      await sendToDrive(hub, 9001, "revise", "x");
      put(9001, "from-claude/estimate.json", '{"v":2}');
      for (const _ of [1, 2]) {
        const card = waitingCard(hub);
        const p = pullFromDrive(hub, undefined, LATER());
        await until(() => card.asked.length === 1);
        card.answer({ yes: false, expired: true });
        expect(await p).toEqual([]);
      }
    });
  });

  it("waits until the AI has stopped saving, says when the PDFs are missing, and takes what arrived while the card waited", async () => {
    await inDrive(async ({ hub, put, read }) => {
      put(9001, "estimate/estimate.json", '{"v":1}');
      put(9001, "estimate/Sample - Reconstruction Estimate.pdf", "old");
      await sendToDrive(hub, 9001, "revise", "x");
      put(9001, "from-claude/estimate.json", '{"v":2}');
      let details: string[] = [];
      let answer!: (r: { yes: boolean }) => void;
      hub.approver = { confirm: async () => false, confirmOrReply: (_a, d) => { details = d; return new Promise((r) => { answer = r; }); } };
      expect(await pullFromDrive(hub)).toEqual([]); // saved a moment ago
      expect(details).toEqual([]);
      const p = pullFromDrive(hub, undefined, LATER());
      await until(() => details.length > 0);
      expect(details.join(" ")).toMatch(/came without its PDFs/);
      put(9001, "from-claude/Sample - Reconstruction Estimate.pdf", "new");
      answer({ yes: true });
      expect((await p)[0].files.sort()).toEqual(["Sample - Reconstruction Estimate.pdf", "estimate.json"]);
      expect(read(9001, "estimate/Sample - Reconstruction Estimate.pdf")).toBe("new");
      expect(read(9001, "estimate/revisions/v1/Sample - Reconstruction Estimate.pdf")).toBe("old");
      expect(existsSync(hub.jobs.path(9001, "estimate", "revisions", "v2"))).toBe(false);
    });
  });

  it("finds an estimate on a job never sent from Keystone, without asking about old leftovers", async () => {
    await inDrive(async ({ hub, put, read }) => {
      put(9002, "from-claude/estimate.json", '{"old":1}'); // there before Keystone started watching every job
      expect(await pullFromDrive(hub, undefined, LATER())).toEqual([]);
      put(9001, "from-claude/estimate.json", '{"field":1}');
      expect(await pullFromDrive(hub, undefined, LATER())).toEqual([{ jobNumber: 9001, files: ["estimate.json"] }]);
      expect(await pullFromDrive(hub, 9002)).toEqual([{ jobNumber: 9002, files: ["estimate.json"] }]); // the button still brings it in
      expect(read(9002, "estimate/estimate.json")).toBe('{"old":1}');
    });
  });

  it("takes a plain typed yes, and says on screen when a typed answer wasn't used", async () => {
    await inDrive(async ({ hub, put }) => {
      put(9001, "estimate/estimate.json", '{"v":1}');
      put(9001, "from-claude/estimate.json", '{"v":2}');
      const shown: string[] = [];
      hub.notice = (m) => shown.push(m);
      (hub.approver as FixedApprover).reply = "yes but change the tile";
      expect(await pullFromDrive(hub, 9001)).toEqual([]);
      expect(shown.join()).toMatch(/yes but change the tile.*wasn't a yes/);
      (hub.approver as FixedApprover).reply = "Yes please, bring it in.";
      expect(await pullFromDrive(hub, 9001)).toHaveLength(1);
    });
  });
});
