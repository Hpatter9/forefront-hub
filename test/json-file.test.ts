import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobStore } from "../src/core/job.js";
import { onJsonProblem, readJson, writeJson } from "../src/core/jsonFile.js";
import { fileHeaders } from "../src/server/sendFile.js";
import { refused } from "../src/server/guard.js";
import { allContacts, flushContacts } from "../src/workflows/contacts.js";
import { dismiss, dismissed } from "../src/workflows/dismissed.js";
import { inboxState } from "../src/workflows/inbox.js";
import { testHub } from "./helpers.js";

const dir = () => mkdtempSync(path.join(os.tmpdir(), "keystone-json-"));

describe("Keystone's memory files", () => {
  it("saves and reads, and a missing file is the fallback", () => {
    const f = path.join(dir(), "deeper", "a.json");
    expect(readJson(f, { n: 0 })).toEqual({ n: 0 });
    writeJson(f, { n: 1 });
    expect(readJson(f, { n: 0 })).toEqual({ n: 1 });
    expect(readdirSync(path.dirname(f)).sort()).toEqual(["a.json", "a.json.bak"]);
  });

  it("puts a damaged file back from its copy and keeps the damaged one", () => {
    const said: string[] = [];
    onJsonProblem((m) => said.push(m));
    const f = path.join(dir(), "a.json");
    writeJson(f, { keep: "me" });
    for (const broken of ['{"keep":"m', "", "\0\0\0\0", "[]", "null"]) {
      writeFileSync(f, broken);
      expect(readJson(f, {})).toEqual({ keep: "me" });
      expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ keep: "me" });
    }
    expect(readdirSync(path.dirname(f)).some((x) => x.startsWith("a.json.damaged-"))).toBe(true);
    expect(said[0]).toContain("a.json");
  });

  it("without a copy, the damaged file is set aside before anything new is saved", () => {
    onJsonProblem(() => {});
    const f = path.join(dir(), "a.json");
    writeFileSync(f, '{"old":"half');
    expect(readJson<Record<string, unknown>>(f, {})).toEqual({});
    writeJson(f, { new: 1 });
    const kept = readdirSync(path.dirname(f)).find((x) => x.includes(".damaged-"))!;
    expect(readFileSync(path.join(path.dirname(f), kept), "utf8")).toBe('{"old":"half');
  });

  it("a file that's there but can't be read is never saved over", () => {
    onJsonProblem(() => {});
    const f = path.join(dir(), "a.json");
    mkdirSync(f); // reading a folder fails the way a refused read does
    expect(readJson(f, {})).toEqual({});
    expect(existsSync(f)).toBe(true);
    expect(() => writeJson(f, { new: 1 })).toThrow(/wasn't saved/);
    // Within reach again: what was in it is still there, and saving works.
    rmdirSync(f);
    writeFileSync(f, '{"old":1}');
    expect(() => writeJson(f, { new: 1 })).toThrow(/wasn't saved/); // built without the old contents
    expect(readJson(f, {})).toEqual({ old: 1 });
    writeJson(f, { old: 1, new: 1 });
    expect(readJson(f, {})).toEqual({ old: 1, new: 1 });
    expect(readdirSync(path.dirname(f)).some((x) => x.includes(".damaged-"))).toBe(false);
  });

  it("contacts come back whole after contacts.json was out of reach for a while", () => {
    onJsonProblem(() => {});
    const { hub } = testHub();
    const f = path.join(hub.cfg.stateDir, "contacts.json");
    mkdirSync(f, { recursive: true });
    expect(allContacts(hub)).toEqual([]);
    expect(() => flushContacts(hub)).toThrow(/wasn't saved/);
    rmdirSync(f);
    writeFileSync(f, JSON.stringify({ people: { a: { key: "a", name: "Pat Sample", emails: ["pat@example.com"], phones: [], jobs: [], company: "", lastSeen: "2026-12-01", sources: [] } } }));
    flushContacts(hub);
    expect(allContacts(hub).map((c) => c.name)).toEqual(["Pat Sample"]);
    expect(readFileSync(f, "utf8")).toContain("Pat Sample");
  });

  it("items taken off the dashboard stay off after dismissed.json is cut short", () => {
    onJsonProblem(() => {});
    const { hub } = testHub();
    for (let i = 0; i < 40; i++) dismiss(hub, `k${i}`);
    const f = path.join(hub.cfg.stateDir, "dismissed.json");
    writeFileSync(f, readFileSync(f, "utf8").slice(0, 300));
    dismiss(hub, "one more");
    expect(Object.keys(dismissed(hub))).toHaveLength(41);
  });

  it("a damaged inbox.json doesn't break the dashboard", () => {
    onJsonProblem(() => {});
    const { hub } = testHub();
    mkdirSync(hub.cfg.stateDir, { recursive: true });
    writeFileSync(path.join(hub.cfg.stateDir, "inbox.json"), '{"filed":{');
    expect(inboxState(hub)).toEqual({ filed: {}, unfiled: [] });
  });
});

describe("one damaged job.json", () => {
  const cut = (f: string) => writeFileSync(f, readFileSync(f, "utf8").slice(0, 60));

  it("leaves the other jobs alone, is said once, and is never overwritten", () => {
    const root = dir();
    const first = new JobStore(root);
    first.upsert(7001, { name: "Good" });
    first.upsert(7002, { name: "Bad" });
    const f = first.path(7002, "job.json");
    cut(f);
    const store = new JobStore(root), said: string[] = [];
    store.onProblem = (m) => said.push(m);
    expect(store.list().map((j) => j.jobNumber)).toEqual([7001]);
    expect(store.active()).toHaveLength(1);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("#7002");
    const before = readFileSync(f, "utf8");
    expect(() => store.upsert(7002, { stage: "Lead" })).toThrow(/#7002 is damaged/);
    expect(readFileSync(f, "utf8")).toBe(before);
  });

  it("carries on from the copy beside it", () => {
    const root = dir();
    const first = new JobStore(root);
    first.upsert(7002, { name: "Bad", stage: "Estimating" });
    first.flushCopies();
    const f = first.path(7002, "job.json");
    cut(f);
    const store = new JobStore(root);
    store.onProblem = () => {};
    expect(store.list()[0]).toMatchObject({ name: "Bad", stage: "Estimating" });
    store.upsert(7002, { stage: "Job Won" });
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({ name: "Bad", stage: "Job Won" });
    expect(store.problems()).toEqual([]);
    expect(readdirSync(path.dirname(f)).some((x) => x.startsWith("job.json.damaged-"))).toBe(true);
  });

  it("a job.json that's only locked for a moment keeps the job as it was, without a word", () => {
    const store = new JobStore(dir()), said: string[] = [];
    store.onProblem = (m) => said.push(m);
    store.upsert(7001, { name: "Good", stage: "Estimating" });
    const f = store.path(7001, "job.json");
    rmSync(f);
    mkdirSync(f); // reading a folder fails the way a locked file does
    const later = Date.now() + 5000, now = Date.now;
    Date.now = () => later;
    try { expect(store.list()[0]).toMatchObject({ name: "Good" }); } finally { Date.now = now; }
    expect(said).toEqual([]);
    expect(statSync(f).isDirectory()).toBe(true);
  });

  it("a change can still put right a job.json with one bad value in it", () => {
    const root = dir(), store = new JobStore(root);
    store.onProblem = () => {};
    mkdirSync(path.join(root, "7003 Odd"));
    writeFileSync(path.join(root, "7003 Odd", "job.json"), JSON.stringify({ jobNumber: 7003, name: 5, stage: "Lead" }));
    expect(() => store.upsert(7003, { stage: "Estimating" })).toThrow();
    expect(store.upsert(7003, { name: "Odd" })).toMatchObject({ name: "Odd", stage: "Lead" });
  });
});

describe("the address and file checks", () => {
  it("shows a PDF from Homebase whose title has a date for an ending, never a web page", () => {
    expect(fileHeaders("Estimate 3.2.26", "application/pdf")["Content-Type"]).toBe("application/pdf");
    expect(fileHeaders("page.html", "application/pdf")["Content-Disposition"]).toMatch(/^attachment/);
    expect(fileHeaders("Estimate 3.2.26", "text/html")["Content-Disposition"]).toMatch(/^attachment/);
  });

  it("lets the network in only when HUB_HOST was set to it", () => {
    const from = (host: string) => ({ method: "GET", url: "/api/jobs", headers: { host } }) as any;
    expect(refused(from("192.168.1.5:4317"), { host: "127.0.0.1", port: 4317 })).toBeTruthy();
    expect(refused(from("192.168.1.5:4317"), { host: "192.168.1.5", port: 4317 })).toBeNull();
    expect(refused(from("evil.example:4317"), { host: "0.0.0.0", port: 4317 })).toBeTruthy();
    expect(refused(from("127.0.0.1:4317"), { host: "0.0.0.0", port: 4317 })).toBeNull();
    expect(refused({ method: "GET", url: "/", headers: {} } as any, { host: "127.0.0.1", port: 4317 })).toBeTruthy();
  });
});
