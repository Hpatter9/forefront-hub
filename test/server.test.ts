import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HUB_ROOT } from "../src/core/config.js";

/** The real server, started the way Keystone starts it, on a free port with made-up data. */
const data = mkdtempSync(path.join(os.tmpdir(), "keystone-server-"));
const jobs = path.join(data, "jobs");
const job = path.join(jobs, "9001 Sample");
let child: ChildProcess, port = 0, log = "";

function ask(method: string, url: string, o: { headers?: Record<string, string>; body?: string | Buffer | Buffer[] } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: url, headers: o.headers }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString("utf8") })).on("error", reject);
    });
    req.on("error", reject);
    void (async () => {
      for (const part of Array.isArray(o.body) ? o.body : o.body ? [o.body] : []) { req.write(part); await new Promise((r) => setTimeout(r, 60)); }
      req.end();
    })();
  });
}
const file = (rel: string) => ask("GET", `/api/jobs/9001/file/${encodeURIComponent(rel)}`);

beforeAll(async () => {
  mkdirSync(path.join(job, "files"), { recursive: true });
  writeFileSync(path.join(job, "job.json"), JSON.stringify({ jobNumber: 9001, name: "Sample", stage: "Estimating" }));
  mkdirSync(path.join(jobs, "9002 Example"));
  writeFileSync(path.join(jobs, "9002 Example", "job.json"), '{ "jobNumber": 9002, "name": "Exam');
  child = spawn(process.execPath, ["--import", "tsx", path.join(HUB_ROOT, "src", "server", "main.ts")], {
    cwd: HUB_ROOT,
    env: { ...process.env, HUB_MODE: "mock", HUB_AI: "off", HUB_PORT: "0", HUB_HOST: "", HUB_DATA_DIR: data, JOBS_ROOT: jobs, DOWNLOADS_DIR: path.join(data, "Downloads"), IPHONE_AUTO_BACKUP: "off" },
  });
  port = await new Promise<number>((resolve, reject) => {
    const see = (c: Buffer) => { log += c; const m = log.match(/running at http:\/\/127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); };
    child.stdout!.on("data", see);
    child.stderr!.on("data", see);
    child.on("exit", (code) => reject(new Error(`Keystone stopped (${code}):\n${log}`)));
  });
}, 120_000);
afterAll(() => { child?.kill(); });

describe("Keystone's own server", () => {
  it("opens the page and answers its own page, the Claude app's helper and scripts", async () => {
    expect((await ask("GET", "/")).text).toContain("<title>");
    const own = { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" };
    expect((await ask("GET", "/api/status", { headers: own })).status).toBe(200);
    expect((await ask("POST", "/api/huddle", { headers: own, body: '{"text":"from the page"}' })).status).toBe(200);
    expect((await ask("GET", "/api/status", { headers: { Host: `localhost:${port}` } })).status).toBe(200);
    // The helper uses fetch with no Origin.
    const tools = await fetch(`http://127.0.0.1:${port}/api/claude-bridge/tools`);
    expect((await tools.json()).tools.length).toBeGreaterThan(5);
    // Coming back from Spotify's sign-in page opens Keystone.
    expect((await ask("GET", "/?code=x", { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } })).status).toBe(200);
  });

  it("refuses other websites and other names for this computer", async () => {
    const evil = { Origin: "https://evil.example", "Content-Type": "text/plain" };
    expect((await ask("POST", "/api/huddle", { headers: evil, body: '{"text":"evil"}' })).status).toBe(403);
    expect((await ask("POST", "/api/claude-bridge/call", { headers: evil, body: JSON.stringify({ name: "keystone_write_file", arguments: { jobNumber: 9001, path: "estimate/estimate.json", content: "{}" } }) })).status).toBe(403);
    expect((await ask("POST", "/api/huddle", { headers: { Origin: "null" }, body: '{"text":"evil"}' })).status).toBe(403);
    expect((await ask("GET", "/api/contacts", { headers: { Host: `evil.example:${port}` } })).status).toBe(403);
    expect((await ask("GET", "/api/contacts", { headers: { Host: "127.0.0.1:1" } })).status).toBe(403);
    expect((await ask("GET", "/api/jobs", { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors" } })).status).toBe(403);
    // Not inside another site's page either (a hidden Yes button).
    expect((await ask("GET", "/", { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" } })).status).toBe(403);
    expect((await ask("GET", "/")).headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect((await ask("GET", "/api/huddle")).text).not.toContain("evil");
  });

  it("never runs a web page or SVG that came with a job or an email", async () => {
    for (const n of ["Secure.html", "logo.svg", "page.xhtml", "odd"]) writeFileSync(path.join(job, "files", n), "<script>alert(1)</script>");
    for (const n of ["Secure.html", "logo.svg", "page.xhtml", "odd"]) {
      const r = await file(`files/${n}`);
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toBe("application/octet-stream");
      expect(r.headers["content-disposition"]).toMatch(/^attachment;/);
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toBe("sandbox");
    }
    const saved = JSON.parse((await ask("POST", "/api/mail/compose/save", { body: JSON.stringify({ to: "a@example.com", subject: "x", body: "x", attachments: [{ job: 9001, path: "files/Secure.html" }] }) })).text);
    const r = await ask("GET", `/api/mail/attachment/${saved.draftId}/a0?name=Secure.html`);
    expect(r.status).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(r.headers["content-type"]).toBe("application/octet-stream");
    const named = await ask("GET", `/api/mail/attachment/${saved.draftId}/a0?name=${encodeURIComponent("Estimate – Smith.pdf")}`);
    expect(named.status).toBe(200);
  });

  it("opens files with a curly quote or a long dash in the name, and still shows PDFs in the page", async () => {
    const name = "Smith – Adjuster’s 9.41\u202fAM (é).pdf";
    writeFileSync(path.join(job, "files", name), "%PDF-1.4 hello");
    const r = await file(`files/${name}`);
    expect(r.status).toBe(200);
    expect(r.text).toBe("%PDF-1.4 hello");
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(r.headers["content-security-policy"]).toBeUndefined();
    const d = r.headers["content-disposition"]!;
    expect(d).toMatch(/^inline; filename="Smith - Adjuster's/);
    expect(decodeURIComponent(d.match(/filename\*=UTF-8''(\S+)$/)![1])).toBe(name);
  });

  it("keeps running after a request for a folder or a malformed address", async () => {
    expect((await file("files")).status).toBe(404);
    expect((await ask("GET", "//")).status).toBe(404);
    expect((await ask("GET", "/api/jobs/9001/file/%E0%A4%A")).status).toBe(500);
    expect((await ask("GET", "/api/status")).status).toBe(200);
    expect(child.exitCode).toBeNull();
  });

  it("keeps special characters whole when a long email arrives in pieces", async () => {
    const body = Buffer.from(JSON.stringify({ text: "Here’s the scope – done" })); // every request body is read the same way
    const cut = body.indexOf(Buffer.from("’")) + 1; // in the middle of the curly quote
    const r = await ask("POST", "/api/huddle", { body: [body.subarray(0, cut), body.subarray(cut)] });
    expect(JSON.parse(r.text).text).toBe("Here’s the scope – done");
  });

  it("shows every screen when one job's file is damaged, and names that job", async () => {
    for (const p of ["/api/dashboard", "/api/today", "/api/jobs", "/api/places?q=main", "/api/mail/jobs"]) expect((await ask("GET", p)).status, p).toBe(200);
    expect(log).toContain("The job file for #9002 can't be read");
    expect(log.match(/The job file for #9002/g)!.length).toBe(1);
    // And the page is told when it opens.
    const said = await new Promise<string>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => { let s = ""; res.on("data", (c) => { s += c; if (s.includes("9002")) { resolve(s); req.destroy(); } }); });
      req.on("error", () => {});
    });
    expect(said).toContain('"type":"notice"');
  });

  it("says so when the answered question isn't open any more", async () => {
    const r = await ask("POST", "/api/approvals/gone-after-restart", { body: '{"yes":true}' });
    expect(r.status).toBe(410);
    expect(JSON.parse(r.text).error).toMatch(/wasn't used/);
  });
});
