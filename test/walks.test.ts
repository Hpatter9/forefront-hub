import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MockGemini } from "../src/connectors/gemini/index.js";
import { timeline } from "../src/workflows/timeline.js";
import { fileWalk, jobWalks, matchWalk, offerWalkFollowups, recordedAt, scanWalks, transcribe, walks, type WalkNotes } from "../src/workflows/walks.js";
import { testHub } from "./helpers.js";

const notes = (o: Partial<WalkNotes> = {}): WalkNotes => ({ transcript: "Note: hall bath, ceiling drywall is down about four by six.\nCustomer: We'd like LVP in the hallway.\nHunter: I'll send the estimate by Friday.", summary: "Walked the hall bath and hallway. Ceiling drywall is down; customer wants LVP in the hall.", rooms: [{ room: "Hall bath", notes: "Ceiling drywall down approx 4x6; replace and texture." }], measurements: ["Ceiling opening about 4 ft x 6 ft"], customerWants: ["LVP in the hallway"], promises: [{ what: "Send the estimate", due: "Friday" }], ...o });

function setup() {
  const t = testHub();
  const dir = mkdtempSync(path.join(os.tmpdir(), "walkrec-"));
  t.hub.cfg.walks = { dir, since: "" };
  t.hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211", customer: { name: "Jamie Sample", email: "", phone: "", company: "", attention: "" } });
  t.hub.jobs.upsert(9002, { name: "Example", address: "45 Pine Ave, Boulder, CO 80302", customer: { name: "Sam Example", email: "", phone: "", company: "", attention: "" } });
  const rec = (name: string, at: Date) => {
    const f = path.join(dir, name);
    writeFileSync(f, Buffer.alloc(40_000, 1));
    utimesSync(f, at, at);
    return f;
  };
  return { ...t, dir, rec };
}

describe("walk recordings", () => {
  it("reads the time from Samsung's file names, else the file's own time", () => {
    const m = new Date(2026, 10, 10, 15, 0, 0);
    expect(recordedAt("Voice 261110_143005.m4a", m)).toEqual(new Date(2026, 10, 10, 14, 30, 5));
    expect(recordedAt("Voice 001.m4a", m)).toEqual(m);
  });

  it("files a recording to the job on the calendar at that time, with notes the Estimator and timeline can use", async () => {
    const t = setup();
    // The mock calendar has "Scope walk #9001 Sample" at 9:00 today.
    const at = new Date(); at.setHours(9, 20, 0, 0);
    t.rec("Voice 001.m4a", at);
    const fresh = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => notes() });
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ status: "filed", jobNumber: 9001, why: expect.stringContaining("calendar") });
    const md = readFileSync(path.join(t.hub.jobs.folder(9001), fresh[0].notesFile!), "utf8");
    expect(md).toContain("## By room\n- **Hall bath**: Ceiling drywall down approx 4x6");
    expect(md).toContain("- Send the estimate (by Friday)");
    expect(md).toContain("Customer: We'd like LVP in the hallway.");
    expect(existsSync(path.join(t.hub.jobs.folder(9001), fresh[0].notesFile!.replace(/\.md$/, ".m4a")))).toBe(true);
    expect(jobWalks(t.hub, 9001)[0].summary).toContain("customer wants LVP");
    expect((await timeline(t.hub, 9001)).find((i) => i.title === "Scope walk recording")?.body).toContain("LVP");
    // Not processed twice.
    expect(await scanWalks(t.hub, { now: new Date(at.getTime() + 7200e3), transcriber: async () => notes() })).toEqual([]);
  });

  it("uses the address said in the recording when the calendar doesn't settle it, and asks when nothing does", async () => {
    const t = setup();
    const night = new Date(); night.setHours(22, 0, 0, 0); night.setDate(night.getDate() - 2);
    expect(await matchWalk(t.hub, night, { transcript: "We're at 45 Pine Ave looking at the kitchen.", names: [] })).toMatchObject({ jobNumber: 9002 });
    expect(await matchWalk(t.hub, night, { transcript: "Talking with the homeowner.", names: ["Sam Example"] })).toMatchObject({ jobNumber: 9002 });
    t.rec("Voice 002.m4a", night);
    const [w] = await scanWalks(t.hub, { now: new Date(night.getTime() + 3600e3), transcriber: async () => notes({ transcript: "Just some notes about the kitchen." }) });
    expect(w.status).toBe("needs-job");
    const filed = fileWalk(t.hub, w.id, 9002);
    expect(filed).toMatchObject({ status: "filed", jobNumber: 9002 });
    expect(jobWalks(t.hub, 9002)).toHaveLength(1);
    expect(walks(t.hub).filter((x) => x.status !== "filed")).toEqual([]);
  });

  it("skips recordings from before it was set up, and ones still being written", async () => {
    const t = setup();
    t.hub.cfg.walks.since = new Date().toISOString();
    t.rec("old memo.m4a", new Date(Date.now() - 30 * 864e5));
    t.rec("recording now.m4a", new Date());
    expect(await scanWalks(t.hub, { transcriber: async () => notes() })).toEqual([]);
  });

  it("offers the Homebase note and tasks for what was promised, only with a yes", async () => {
    const t = setup();
    const at = new Date(); at.setHours(9, 20, 0, 0);
    t.rec("Voice 003.m4a", at);
    const [w] = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => notes() });
    await offerWalkFollowups(t.hub, w);
    expect(JSON.stringify(t.homebase.writes)).toContain("Scope walk");
    expect((await t.hub.tasks.tasks()).some((k) => k.title === "Sample - send the estimate (said: Friday)")).toBe(true);
  });

  it("sends the audio to Gemini and gets structured notes back", async () => {
    const t = setup();
    t.hub.cfg.ai = { provider: "gemini", geminiKey: "k", geminiModel: "m", geminiFastModel: "f" };
    t.hub.gemini = new MockGemini(() => JSON.stringify(notes()));
    const f = t.rec("Voice 004.m4a", new Date(Date.now() - 3600e3));
    const n = await transcribe(t.hub, f);
    expect(n.rooms[0].room).toBe("Hall bath");
    const g = t.hub.gemini as MockGemini;
    expect(g.uploads).toEqual([f]);
    expect(g.requests[0].contents[0].parts.some((p: any) => p.fileData?.mimeType === "audio/mp4")).toBe(true);
    expect(g.requests[0].stream).toBe(true); // the words first, streamed
    expect(g.requests[1].jsonSchema).toBeTruthy(); // then the notes from the words
  });

  it("a long recording is transcribed in 8-minute pieces, Spanish kept with its English, and cut-off or lighter-model pieces are flagged", async () => {
    const { spawnSync } = await import("node:child_process");
    if (spawnSync("ffmpeg", ["-version"]).status !== 0) return; // needs ffmpeg
    const t = setup();
    t.hub.cfg.ai = { provider: "gemini", geminiKey: "k", geminiModel: "m", geminiFastModel: "f" };
    t.hub.gemini = new MockGemini((req, i) => {
      if (req.jsonSchema) return JSON.stringify(notes());
      if (i === 1) return { text: "[Left out 1:00-2:30: radio, about 2 minutes]\nCustomer: Aquí se mojó la pared. [English: The wall got wet here.]", model: "gemini-flash-lite" };
      if (i === 2) return { text: "Hunter: last part", truncated: true };
      return "Hunter: kitchen ceiling is stained";
    });
    const f = t.rec("Voice 020.m4a", new Date(Date.now() - 3600e3));
    spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "1200", "-c:a", "aac", "-f", "mp4", f]);
    const n = await transcribe(t.hub, f);
    const g = t.hub.gemini as MockGemini;
    expect(g.uploads.length).toBe(3); // 20 minutes: three pieces
    expect(g.requests[1].contents[0].parts[0].text).toMatch(/part 2 of 3 .* starts 7:50 into the recording/);
    expect(g.requests[0].maxOutputTokens).toBe(65536);
    expect(n.transcript).toContain("[English: The wall got wet here.]");
    expect(n.cuts).toEqual([[530, 620]]); // part 2's 1:00-2:30, moved to the whole recording's 8:50-10:20
    expect(n.transcript).toMatch(/stops early/);
    expect(n.transcript).toMatch(/lighter Gemini model/);
    expect(existsSync(f)).toBe(true);
  });

  it("matches a calendar visit that names the job (\"Sanders walk\"), lists the folder with reasons, and can move a recording", async () => {
    const { refileWalk, walkFolder, walkNotesText } = await import("../src/workflows/walks.js");
    const t = setup();
    t.hub.jobs.upsert(7001, { name: "Sanders", address: "8 Birch Rd, Golden, CO", customer: { name: "Lee Sanders", email: "", phone: "", company: "", attention: "" } });
    const at = new Date(); at.setHours(13, 10, 0, 0); at.setDate(at.getDate() - 1);
    await t.hub.calendar.create({ title: "Sanders walk", start: new Date(at.getTime() - 10 * 60e3).toISOString(), end: new Date(at.getTime() + 50 * 60e3).toISOString() });
    expect(await matchWalk(t.hub, at, { transcript: "kitchen notes", names: [] })).toMatchObject({ jobNumber: 7001, why: "calendar: Sanders walk" });
    t.hub.cfg.walks.since = new Date().toISOString();
    t.rec("Voice 010.m4a", at);
    expect(walkFolder(t.hub)[0]).toMatchObject({ name: "Voice 010.m4a", waiting: expect.stringMatching(/before walk recordings were connected/) });
    const [w] = await scanWalks(t.hub, { only: "Voice 010.m4a", transcriber: async () => notes() });
    expect(w).toMatchObject({ status: "filed", jobNumber: 7001 });
    expect(walkNotesText(t.hub, w.id)).toContain("## Transcript");
    const moved = refileWalk(t.hub, w.id, 9002);
    expect(moved.jobNumber).toBe(9002);
    expect(jobWalks(t.hub, 7001)).toEqual([]);
    expect(jobWalks(t.hub, 9002)).toHaveLength(1);
  });
});

describe("only the walk is kept", () => {
  it("takes out the stretches the transcriber marked as not the walk, and lists what they were", async () => {
    const { splitLeftOut, walkMarkdown } = await import("../src/workflows/walks.js");
    const r = splitLeftOut("Hunter: Hall bath, vanity is swollen.\nCustomer: We want the same tile.\n[Left out: audiobook playing while driving, about 25 minutes]\n[Left out: phone call not about this job, about 6 minutes]");
    expect(r.transcript).toBe("Hunter: Hall bath, vanity is swollen.\nCustomer: We want the same tile.");
    expect(r.leftOut).toEqual(["audiobook playing while driving, about 25 minutes", "phone call not about this job, about 6 minutes"]);
    const md = walkMarkdown({ recordedAt: new Date().toISOString(), name: "Voice 1.m4a" }, { transcript: r.transcript, leftOut: r.leftOut, summary: "s", rooms: [], measurements: [], customerWants: [], promises: [] });
    expect(md).toContain("## Left out (not part of the walk)\n- audiobook playing while driving, about 25 minutes");
  });

  it("tells Gemini to transcribe only the walk, and a recording can be done over without losing its job", async () => {
    const t = setup();
    t.hub.cfg.ai = { provider: "gemini", geminiKey: "k", geminiModel: "m", geminiFastModel: "f" };
    t.hub.gemini = new MockGemini(() => JSON.stringify(notes()));
    const f = t.rec("Voice 020.m4a", new Date(Date.now() - 3600e3));
    await transcribe(t.hub, f);
    expect(JSON.stringify((t.hub.gemini as MockGemini).requests[0])).toMatch(/audiobook, podcast, radio/);
    const [first] = await scanWalks(t.hub, { only: "Voice 020.m4a", transcriber: async () => notes() });
    const [again] = await scanWalks(t.hub, { only: "Voice 020.m4a", redo: true, transcriber: async () => notes({ summary: "Done over." }) });
    expect(again).toMatchObject({ id: first.id, summary: "Done over.", jobNumber: first.jobNumber });
    expect(walks(t.hub).filter((w) => w.id === first.id)).toHaveLength(1);
  });
});

describe("after the initial scope walk", () => {
  it("offers to move a job from Lead or Scope Walk to Estimating, and leaves later stages alone", async () => {
    const { offerEstimatingStage } = await import("../src/workflows/walks.js");
    const t = setup();
    const at = new Date(); at.setHours(9, 20, 0, 0);
    t.rec("Voice 030.m4a", at);
    const [w] = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => notes() });
    const n = w.jobNumber!;
    const stage = async (s: string) => { (t.homebase as any).writes.length = 0; await t.hub.homebase.setStage(n, s); (t.homebase as any).writes.length = 0; };
    const moved = () => (t.homebase.writes as any[]).filter((x) => x.op === "setStage").map((x) => x.args?.stage ?? x.data?.stage ?? x.stage);
    await stage("Lead");
    expect(await offerEstimatingStage(t.hub, w)).toBe(true);
    expect(JSON.stringify(t.homebase.writes)).toContain("Estimating");
    expect(t.hub.jobs.get(n).stage).toBe("Estimating");
    expect((await t.hub.homebase.getJob(n)).stage).toBe("Estimating");
    await stage("Scope Walk");
    expect(await offerEstimatingStage(t.hub, w)).toBe(true);
    for (const later of ["Estimating", "Proposal Submitted", "Work In Progress"]) {
      await stage(later);
      expect(await offerEstimatingStage(t.hub, w)).toBe(false);
      expect(moved()).toEqual([]);
    }
  });

  it("changes nothing when the answer is no", async () => {
    const { offerEstimatingStage } = await import("../src/workflows/walks.js");
    const { FixedApprover } = await import("../src/core/approval.js");
    const t = setup();
    t.hub.approver = new FixedApprover(false);
    const at = new Date(); at.setHours(9, 20, 0, 0);
    t.rec("Voice 031.m4a", at);
    const [w] = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => notes() });
    await t.hub.homebase.setStage(w.jobNumber!, "Lead");
    expect(await offerEstimatingStage(t.hub, w)).toBe(false);
    expect((await t.hub.homebase.getJob(w.jobNumber!)).stage).toBe("Lead");
  });
});

describe("cutting and removing recordings", () => {
  it("reads where each left-out stretch is", async () => {
    const { splitLeftOut } = await import("../src/workflows/walks.js");
    const r = splitLeftOut("Hunter: Kitchen floor is cupped.\n[Left out 12:30-18:45: phone call not about this job, about 6 minutes]\n[Left out 1:02:00-1:10:30: radio while driving]\nHunter: Done.");
    expect(r.leftOut).toEqual(["phone call not about this job, about 6 minutes", "radio while driving"]);
    expect(r.cuts).toEqual([[750, 1125], [3720, 4230]]);
    expect(r.transcript).toBe("Hunter: Kitchen floor is cupped.\nHunter: Done.");
  });

  it("builds a filter that cuts the marked stretches and long silences", async () => {
    const { trimFilter } = await import("../src/workflows/walks.js");
    expect(trimFilter([[750, 1125]])).toMatch(/^aselect='not\(between\(t,750,1125\)\)',asetpts=N\/SR\/TB,silenceremove=.*stop_duration=4/);
    expect(trimFilter()).toMatch(/^silenceremove=/);
  });

  it("removes a filed recording from its job and doesn't pick it up again", async () => {
    const t = setup();
    const at = new Date(); at.setHours(9, 20, 0, 0);
    t.rec("Voice 009.m4a", at);
    const [w] = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => notes() });
    expect(jobWalks(t.hub, 9001)).toHaveLength(1);
    const { removeWalk } = await import("../src/workflows/walks.js");
    removeWalk(t.hub, w.id);
    expect(jobWalks(t.hub, 9001)).toHaveLength(0);
    expect(existsSync(t.hub.jobs.path(9001, "notes", "walks"))).toBe(true);
    expect(walks(t.hub).find((x) => x.id === w.id)).toMatchObject({ summary: "(removed)" });
    expect(walks(t.hub).find((x) => x.id === w.id)?.jobNumber).toBeUndefined();
    expect(await scanWalks(t.hub, { now: new Date(at.getTime() + 7200e3), transcriber: async () => notes() })).toEqual([]);
    // One never transcribed can be removed by name, so it's never picked up.
    t.rec("Voice 010.m4a", at);
    removeWalk(t.hub, "Voice 010.m4a");
    expect(await scanWalks(t.hub, { now: new Date(at.getTime() + 7200e3), transcriber: async () => notes() })).toEqual([]);
  });

  it("cuts the job's copy down with ffmpeg and leaves the original alone", async () => {
    const { ffmpegPath, trimWalkAudio, removeWalk } = await import("../src/workflows/walks.js");
    const ff = ffmpegPath();
    if (!ff) return; // ffmpeg isn't on this computer
    const { spawnSync } = await import("node:child_process");
    const t = setup();
    const at = new Date(); at.setHours(9, 20, 0, 0);
    // 5 s of talking-level tone, 30 s of silence, 5 s of tone, 20 s that Gemini marked as a phone call.
    const f = path.join(t.dir, "Voice 020.m4a");
    const r = spawnSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=5", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=30", "-f", "lavfi", "-i", "sine=f=440:d=25",
      "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1", "-c:a", "aac", f]);
    expect(r.status).toBe(0);
    utimesSync(f, at, at);
    const [w] = await scanWalks(t.hub, { now: new Date(at.getTime() + 3600e3), transcriber: async () => ({ ...notes(), cuts: [[40, 60]] }) });
    const said = await trimWalkAudio(t.hub, w.id);
    expect(said).toMatch(/Trimmed the audio from 1 to 0 min \(1 stretch that weren't the walk and long silences cut\)/);
    const copy = t.hub.jobs.path(9001, "notes", "walks", w.notesFile!.split("/").pop()!.replace(/\.md$/, ".m4a"));
    const len = (file: string) => Number((spawnSync(ff, ["-hide_banner", "-i", file], { encoding: "utf8" }).stderr.match(/Duration: (\d+):(\d+):([\d.]+)/) ?? []).slice(1).reduce((a, x, i) => a + Number(x) * [3600, 60, 1][i], 0));
    expect(len(copy)).toBeGreaterThan(8);
    expect(len(copy)).toBeLessThan(20); // 60 s down to the tone and a short pause
    expect(len(f)).toBeGreaterThan(59); // the original is untouched
    removeWalk(t.hub, w.id);
    expect(existsSync(copy)).toBe(false);
  });
});

describe("recordings keep to themselves", () => {
  const night = () => { const d = new Date(Date.now() - 2 * 864e5); d.setHours(22, 0, 0, 0); return d; };
  const pine = () => notes({ transcript: "We're at 45 Pine Ave looking at the kitchen." }); // job 9002
  const folder = async (t: ReturnType<typeof setup>, n: number) => { const { readdirSync } = await import("node:fs"); const d = t.hub.jobs.path(n, "notes", "walks"); return existsSync(d) ? readdirSync(d).sort() : []; };

  it("two from the same minute on one job are both kept, and doing one over replaces only its own notes", async () => {
    const { walkNotesText } = await import("../src/workflows/walks.js");
    const t = setup(), at = night();
    t.rec("New Recording 12.m4a", at); t.rec("New Recording 13.m4a", at);
    const said = (f: string) => async () => ({ ...pine(), summary: `This is ${f}` });
    const fresh = await scanWalks(t.hub, { transcriber: (f) => said(path.basename(f))() });
    expect(fresh.map((w) => w.jobNumber)).toEqual([9002, 9002]);
    expect((await folder(t, 9002)).filter((f) => f.endsWith(".md"))).toHaveLength(2);
    for (const w of fresh) expect(walkNotesText(t.hub, w.id)).toContain(`This is ${w.name}`);
    await scanWalks(t.hub, { only: "New Recording 13.m4a", redo: true, transcriber: said("13 done over") });
    expect((await folder(t, 9002)).filter((f) => f.endsWith(".md"))).toHaveLength(2);
    expect(walkNotesText(t.hub, fresh[0].id)).toContain("This is New Recording 12.m4a");
  });

  it("what Hunter does to one while another is transcribed stands", async () => {
    const { removeWalk } = await import("../src/workflows/walks.js");
    const t = setup(), at = night();
    t.rec("a.m4a", at); t.rec("gone.m4a", at);
    await scanWalks(t.hub, { transcriber: async () => notes({ transcript: "Just some notes." }) });
    const [a, gone] = ["a.m4a", "gone.m4a"].map((n) => walks(t.hub).find((w) => w.name === n)!);
    expect(a.status).toBe("needs-job");
    t.rec("b.m4a", at);
    await scanWalks(t.hub, { transcriber: async () => { fileWalk(t.hub, a.id, 9002); removeWalk(t.hub, gone.id); return pine(); } });
    expect(walks(t.hub).find((w) => w.id === a.id)).toMatchObject({ status: "filed", jobNumber: 9002 });
    expect(walks(t.hub).find((w) => w.id === gone.id)).toMatchObject({ summary: "(removed)" });
    expect(walks(t.hub)).toHaveLength(3);
  });

  it("waits for Gemini's daily limit to reset instead of giving up", async () => {
    const { walkFolder } = await import("../src/workflows/walks.js");
    const t = setup(), start = Date.now() + 3600e3;
    t.rec("long day.m4a", night());
    let asked = 0;
    const out = async () => { asked++; throw new Error("Gemini: gemini-3.5-flash hit its daily quota (limit)"); };
    for (let i = 0; i < 10; i++) await scanWalks(t.hub, { now: new Date(start + i * 15 * 60e3), transcriber: out });
    expect(asked).toBeLessThanOrEqual(2); // (the reset may fall in between)
    expect(walks(t.hub)).toEqual([]); // not marked as failed
    expect(walkFolder(t.hub, new Date(start))[0].waiting).toMatch(/free limit is used up/);
    for (let d = 1; d <= 7; d++) await scanWalks(t.hub, { now: new Date(start + d * 25 * 3600e3), transcriber: out });
    expect(walks(t.hub)).toEqual([]);
    expect(await scanWalks(t.hub, { now: new Date(start + 9 * 25 * 3600e3), transcriber: async () => pine() })).toHaveLength(1);
  });

  it("moves the only audio copy along when the original is gone", async () => {
    const { refileWalk } = await import("../src/workflows/walks.js");
    const { rmSync } = await import("node:fs");
    const t = setup(), at = night();
    const f = t.rec("Voice 050.m4a", at);
    const [w] = await scanWalks(t.hub, { transcriber: async () => pine() });
    rmSync(f);
    refileWalk(t.hub, w.id, 9001);
    expect(await folder(t, 9002)).toEqual([]);
    expect((await folder(t, 9001)).map((x) => path.extname(x))).toEqual([".m4a", ".md"]);
  });

  it("a long one that stops partway carries on from the pieces it has", async () => {
    const { ffmpegPath } = await import("../src/workflows/walks.js");
    const ff = ffmpegPath();
    if (!ff) return;
    const { spawnSync } = await import("node:child_process");
    const t = setup();
    t.hub.cfg.ai = { provider: "gemini", geminiKey: "k", geminiModel: "m", geminiFastModel: "f" };
    const f = t.rec("Voice 051.m4a", new Date(Date.now() - 3600e3));
    spawnSync(ff, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "1200", "-c:a", "aac", "-f", "mp4", f]);
    t.hub.gemini = new MockGemini((_r, i) => { if (i === 2) throw new Error("the request was refused"); return `Hunter: part ${i + 1}`; });
    await expect(transcribe(t.hub, f)).rejects.toThrow(/refused/);
    const g = (t.hub.gemini = new MockGemini((req) => (req.jsonSchema ? JSON.stringify(notes()) : "Hunter: part 3")));
    const n = await transcribe(t.hub, f);
    expect(g.uploads).toHaveLength(1); // only the third piece
    expect(n.transcript).toBe("Hunter: part 1\nHunter: part 2\nHunter: part 3");
  });

  it("trimming twice gives the same audio, without holding up the app, and never cuts an already cut copy again", async () => {
    const { ffmpegPath, trimWalkAudio } = await import("../src/workflows/walks.js");
    const ff = ffmpegPath();
    if (!ff) return;
    const { spawnSync } = await import("node:child_process");
    const { rmSync } = await import("node:fs");
    const t = setup(), at = night();
    const f = path.join(t.dir, "Voice 052.m4a");
    spawnSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:r=8000:d=240", "-c:a", "aac", f]);
    utimesSync(f, at, at);
    const [w] = await scanWalks(t.hub, { transcriber: async () => ({ ...pine(), cuts: [[30, 150]] }) });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const first = trimWalkAudio(t.hub, w.id);
    expect(await trimWalkAudio(t.hub, w.id)).toMatch(/already being trimmed/);
    expect(await first).toMatch(/from 4 to 2 min/);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3); // the rest of Keystone kept running
    expect(await trimWalkAudio(t.hub, w.id)).toMatch(/from 4 to 2 min/);
    rmSync(f); // the original is cleared out: only the cut copy is left
    expect(await trimWalkAudio(t.hub, w.id)).toMatch(/from 2 to 2 min \(long silences cut\)/);
  });

  it("doing one over that fails keeps the notes on the job, and a lost record doesn't leave two copies", async () => {
    const t = setup(), at = night();
    t.rec("Voice 060.m4a", at);
    const [w] = await scanWalks(t.hub, { transcriber: async () => pine() });
    const shown: string[] = [];
    t.hub.notice = (m) => shown.push(m);
    for (const why of ["the request was refused", "Gemini: x hit its daily quota (limit)"]) await scanWalks(t.hub, { only: "Voice 060.m4a", redo: true, transcriber: async () => { throw new Error(why); } });
    expect(walks(t.hub)).toEqual([w]);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toMatch(/notes it already had are kept/);
    // An older version turned the record into an error; its notes are still on the job.
    writeFileSync(path.join(t.hub.cfg.stateDir, "walks.json"), JSON.stringify([{ ...w, status: "error", jobNumber: undefined, notesFile: undefined }]));
    await scanWalks(t.hub, { only: "Voice 060.m4a", redo: true, transcriber: async () => pine() });
    expect(jobWalks(t.hub, 9002)).toHaveLength(1);
  });

  it("waits only until the first Gemini model is free, and still does an old recording he asked for", async () => {
    const t = setup(), at = night(), now = Date.now() + 3600e3;
    t.hub.cfg.walks.since = new Date(Date.now() - 1000).toISOString();
    t.rec("Voice 061.m4a", at);
    t.hub.gemini = Object.assign(new MockGemini(() => ""), { status: () => ({ resting: [{ until: new Date(now + 5 * 60e3).toISOString() }, { until: new Date(now + 9 * 3600e3).toISOString() }] }) });
    const out = async () => { throw new Error("Gemini: x hit its daily quota (limit)"); };
    expect(await scanWalks(t.hub, { now: new Date(now), only: "Voice 061.m4a", transcriber: out })).toEqual([]);
    expect(await scanWalks(t.hub, { now: new Date(now + 60e3), transcriber: async () => pine() })).toEqual([]);
    expect(await scanWalks(t.hub, { now: new Date(now + 15 * 60e3), transcriber: async () => pine() })).toHaveLength(1);
  });

  it("a recording moved while it's being trimmed is trimmed in its new job", async () => {
    const { ffmpegPath, refileWalk, trimWalkAudio } = await import("../src/workflows/walks.js");
    const ff = ffmpegPath();
    if (!ff) return;
    const { spawnSync } = await import("node:child_process");
    const t = setup(), at = night(), f = path.join(t.dir, "Voice 062.m4a");
    spawnSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:r=8000:d=120", "-c:a", "aac", f]);
    utimesSync(f, at, at);
    const [w] = await scanWalks(t.hub, { transcriber: async () => ({ ...pine(), cuts: [[30, 90]] }) });
    const first = trimWalkAudio(t.hub, w.id);
    refileWalk(t.hub, w.id, 9001);
    expect(await trimWalkAudio(t.hub, w.id)).toMatch(/already being trimmed/);
    expect(await first).toBe("");
    for (let i = 0; i < 200 && !walks(t.hub)[0].trimmed; i++) await new Promise((r) => setTimeout(r, 50));
    expect(walks(t.hub)[0]).toMatchObject({ jobNumber: 9001, trimmed: expect.stringMatching(/from 2 to 1 min/) });
    expect(await folder(t, 9002)).toEqual([]);
  });
});
