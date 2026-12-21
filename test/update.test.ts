import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts", "update.mjs");
const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

/** A pretend GitHub, a publisher that pushes new versions to it, and the copy on Hunter's PC. */
function world() {
  const base = mkdtempSync(path.join(os.tmpdir(), "ks-update-"));
  const remote = path.join(base, "remote.git"), pub = path.join(base, "pub"), pc = path.join(base, "pc");
  execFileSync("git", ["init", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, pub]);
  writeFileSync(path.join(pub, "app.txt"), "v1\n"); writeFileSync(path.join(pub, "start.bat"), "start v1\n");
  g(pub, "add", "."); g(pub, "commit", "-qm", "v1"); g(pub, "push", "-q", "origin", "HEAD:main");
  execFileSync("git", ["clone", "-q", remote, pc]);
  const publish = (file: string, text: string, msg: string) => { writeFileSync(path.join(pub, file), text); g(pub, "add", "."); g(pub, "commit", "-qm", msg); g(pub, "push", "-q", "origin", "HEAD:main"); };
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, KEYSTONE_ROOT: pc, KEYSTONE_UPDATE: "1", KEYSTONE_NO_UPDATE: "", ESTIMATOR_DIR: path.join(base, "no-estimator") } });
  const read = (f: string) => readFileSync(path.join(pc, f), "utf8");
  return { base, pc, publish, run, read };
}

/** A pretend estimator repo on GitHub whose default branch is "skill-main", plus Keystone, and the PC's Estimator folder. */
function skillWorld() {
  const w = world();
  const remote = path.join(w.base, "est.git"), pub = path.join(w.base, "est-pub"), pc = path.join(w.base, "Estimator");
  execFileSync("git", ["init", "--bare", "-b", "skill-main", remote]);
  execFileSync("git", ["clone", "-q", remote, pub]);
  g(pub, "checkout", "-q", "-b", "skill-main");
  writeFileSync(path.join(pub, "SKILL.md"), "rules v1\n");
  g(pub, "add", "."); g(pub, "commit", "-qm", "skill v1"); g(pub, "push", "-q", "origin", "HEAD:skill-main");
  const publish = (text: string, branch = "skill-main") => { writeFileSync(path.join(pub, "SKILL.md"), text); g(pub, "add", "."); g(pub, "commit", "-qm", text.trim()); g(pub, "push", "-q", "origin", `HEAD:${branch}`); };
  const run = () => spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { ...process.env, KEYSTONE_ROOT: w.pc, KEYSTONE_UPDATE: "1", KEYSTONE_NO_UPDATE: "", ESTIMATOR_DIR: pc, ESTIMATOR_REPO_URL: remote } });
  const skill = () => readFileSync(path.join(pc, "SKILL.md"), "utf8");
  return { remote, pc, publish, run, skill };
}

describe("Keystone's updater (runs before every start)", () => {
  it("brings a clean copy up to the newest version, and says so when there's nothing new", () => {
    const w = world();
    expect(w.run().stdout).toMatch(/up to date/);
    w.publish("app.txt", "v2\n", "second version");
    expect(w.run("--check").status).toBe(10);
    expect(w.read("app.txt")).toBe("v1\n"); // --check only looks
    const r = w.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Updated: 1 change/);
    expect(w.read("app.txt")).toBe("v2\n");
    expect(JSON.parse(w.read(".hub/update.json"))).toMatchObject({ ok: true, updated: true, changes: 1 });
    expect(w.run("--check").status).toBe(0);
  });

  it("still updates when files here were edited by hand, keeping edits that don't clash", () => {
    const w = world();
    writeFileSync(path.join(w.pc, "start.bat"), "start my own way\n"); // another tool changed how Keystone starts
    w.publish("app.txt", "v2\n", "second version");
    expect(w.run().stdout).toMatch(/Updated: 1 change/);
    expect(w.read("app.txt")).toBe("v2\n");
    expect(w.read("start.bat")).toBe("start my own way\n");
  });

  it("when a hand edit clashes with the update, the update wins and the edit is set aside, not lost", () => {
    const w = world();
    writeFileSync(path.join(w.pc, "start.bat"), "start my own way\n");
    w.publish("start.bat", "start v2\n", "new start file");
    const r = w.run();
    expect(r.stdout).toMatch(/Updated: 1 change/);
    expect(r.stdout).toMatch(/clashed with the update: start\.bat/);
    expect(w.read("start.bat")).toBe("start v2\n");
    expect(g(w.pc, "stash", "list")).toMatch(/keystone-auto/);
    expect(g(w.pc, "stash", "show", "-p", "stash@{0}")).toContain("start my own way");
    expect(g(w.pc, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("keeps commits made on this PC on a backup branch and still takes the new version", () => {
    const w = world();
    writeFileSync(path.join(w.pc, "app.txt"), "local\n"); g(w.pc, "commit", "-qam", "a local commit");
    w.publish("app.txt", "v2\n", "second version");
    const r = w.run();
    expect(r.stdout).toMatch(/kept on the branch local-backup-/);
    expect(w.read("app.txt")).toBe("v2\n");
    expect(g(w.pc, "branch", "--list", "local-backup-*")).toMatch(/local-backup-/);
  });

  it("never blocks the start: offline, it says so and carries on", () => {
    const w = world();
    g(w.pc, "remote", "set-url", "origin", path.join(w.pc, "nowhere.git"));
    const r = w.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Couldn't reach GitHub/);
    expect(w.read("app.txt")).toBe("v1\n");
  });

  it("leaves a developer's copy alone unless asked", () => {
    const w = world();
    w.publish("app.txt", "v2\n", "second version");
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { ...process.env, KEYSTONE_ROOT: w.pc, KEYSTONE_NO_UPDATE: "1", KEYSTONE_UPDATE: "1" } });
    expect(r.status).toBe(0);
    expect(w.read("app.txt")).toBe("v1\n");
  });
});

describe("the updater also keeps the estimating skill folder up to date", () => {
  it("pulls the GitHub default branch into the Estimator folder", () => {
    const s = skillWorld();
    execFileSync("git", ["clone", "-q", s.remote, s.pc]);
    s.publish("rules v2 with ITEL\n");
    const r = s.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Estimating skill updated: 1 change/);
    expect(s.skill()).toBe("rules v2 with ITEL\n");
    expect(s.run().stdout).toMatch(/Estimating skill is up to date/);
  });

  it("moves a copy that's on an old branch onto the default branch", () => {
    const s = skillWorld();
    execFileSync("git", ["clone", "-q", s.remote, s.pc]);
    g(s.pc, "checkout", "-q", "-b", "old-branch");
    s.publish("rules v2 with ITEL\n");
    const r = s.run();
    expect(r.stdout).toMatch(/was on the branch "old-branch"/);
    expect(s.skill()).toBe("rules v2 with ITEL\n");
    expect(g(s.pc, "rev-parse", "--abbrev-ref", "HEAD")).toBe("skill-main");
  });

  it("turns a downloaded (non-git) folder into an updating copy, keeping the app's data and setting aside changed files", () => {
    const s = skillWorld();
    s.publish("rules v2 with ITEL\n");
    mkdirSync(path.join(s.pc, "data"), { recursive: true });
    writeFileSync(path.join(s.pc, "SKILL.md"), "rules v1\n");
    writeFileSync(path.join(s.pc, "data", "api_key.txt"), "secret\n");
    const r = s.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/now kept up to date from GitHub/);
    expect(s.skill()).toBe("rules v2 with ITEL\n");
    expect(readFileSync(path.join(s.pc, "data", "api_key.txt"), "utf8")).toBe("secret\n");
    expect(g(s.pc, "stash", "list")).toMatch(/keystone-auto/);
  });
});

/** A Keystone copy with a library list, and a pretend npm that writes down each call and works or fails as told. */
function libWorld() {
  const w = world();
  const bin = path.join(w.base, "bin"), calls = path.join(w.base, "npm-calls.txt"), broken = path.join(w.base, "npm-broken");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$@" >> "${calls}"\n[ ! -f "${broken}" ]\n`, { mode: 0o755 });
  const run = () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, KEYSTONE_ROOT: w.pc, KEYSTONE_UPDATE: "1", KEYSTONE_NO_UPDATE: "", ESTIMATOR_DIR: path.join(w.base, "no-estimator") } });
    expect(r.status).toBe(0); // Keystone starts whatever happens
    return r.stdout;
  };
  const npmFails = (yes: boolean) => { if (yes) writeFileSync(broken, ""); else execFileSync("rm", ["-f", broken]); };
  const installs = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
  const last = () => JSON.parse(w.read(".hub/update.json"));
  const offline = () => g(w.pc, "remote", "set-url", "origin", path.join(w.pc, "nowhere.git"));
  return { ...w, run, npmFails, installs, last, offline };
}

describe.skipIf(process.platform === "win32")("the updater installs Keystone's libraries, and tries again when that fails", () => {
  it("installs once, then only when the list of libraries changes", () => {
    const w = libWorld();
    w.publish("package-lock.json", "{ \"v\": 1 }\n", "libraries");
    w.run();
    expect(w.installs()).toBe(1);
    w.run();
    w.publish("app.txt", "v2\n", "no new libraries");
    w.run();
    expect(w.installs()).toBe(1);
    w.publish("package-lock.json", "{ \"v\": 2 }\n", "a new library");
    w.run();
    expect(w.installs()).toBe(2);
    expect(w.last()).toMatchObject({ ok: true, updated: true });
  });

  it("a failed install goes back to the version that worked, and the next start tries again", () => {
    const w = libWorld();
    w.publish("package-lock.json", "{ \"v\": 1 }\n", "libraries");
    w.run();
    w.publish("package-lock.json", "{ \"v\": 2 }\n", "a new library");
    w.publish("app.txt", "needs the new library\n", "uses it");
    writeFileSync(path.join(w.pc, "start.bat"), "start my own way\n");
    w.npmFails(true);
    expect(w.run()).toMatch(/went back to the version it had/);
    expect(w.read("app.txt")).toBe("v1\n");
    expect(w.read("start.bat")).toBe("start my own way\n"); // hand edits survive the trip back
    expect(w.last()).toMatchObject({ ok: false });
    w.npmFails(false);
    expect(w.run()).toMatch(/Updated: 2 changes/);
    expect(w.read("app.txt")).toBe("needs the new library\n");
    expect(w.last()).toMatchObject({ ok: true });
    expect(w.installs()).toBe(3);
  });

  it("goes back even when the first install ever recorded here is the one that fails", () => {
    const w = libWorld();
    w.publish("package-lock.json", "{ \"v\": 1 }\n", "libraries");
    w.npmFails(true);
    w.run();
    expect(existsSync(path.join(w.pc, "package-lock.json"))).toBe(false);
  });

  it("goes back even when npm had rewritten its own list, and keeps hand edits", () => {
    const w = libWorld();
    const lock = (top: string) => `${top}\n${"x\n".repeat(20)}end\n`;
    w.publish("package-lock.json", lock("one"), "libraries");
    w.run();
    // npm on this PC changed a line of the list, somewhere the update doesn't touch: the update keeps that line.
    writeFileSync(path.join(w.pc, "package-lock.json"), lock("one").replace("end", "end, as npm here writes it"));
    w.publish("package-lock.json", lock("two"), "a new library");
    w.publish("app.txt", "needs the new library\n", "uses it");
    writeFileSync(path.join(w.pc, "start.bat"), "start my own way\n");
    w.npmFails(true);
    expect(w.run()).toMatch(/went back to the version it had/);
    expect(w.read("app.txt")).toBe("v1\n");
    expect(w.read("package-lock.json")).toMatch(/^one\n[^]*as npm here writes it/);
    expect(w.read("start.bat")).toBe("start my own way\n");
    expect(g(w.pc, "stash", "list")).toBe("");
  });

  it("an install cut off partway isn't taken for finished once the old version is back", () => {
    const w = libWorld();
    w.publish("package-lock.json", "{ \"v\": 1 }\n", "libraries");
    w.run();
    w.publish("package-lock.json", "{ \"v\": 2 }\n", "a new library");
    w.npmFails(true);
    w.run();
    expect(JSON.parse(w.read(".hub/libraries.json")).hash).toBe(""); // not known to be right
    w.offline();
    w.npmFails(false);
    const before = w.installs();
    w.run(); // no GitHub: the old version's own libraries are checked again
    expect(w.installs()).toBe(before + 1);
    expect(JSON.parse(w.read(".hub/libraries.json")).hash).not.toBe("");
  });

  it("finishes an install that was cut off, even when it's already up to date or offline", () => {
    const w = libWorld();
    w.publish("package-lock.json", "{ \"v\": 1 }\n", "libraries");
    w.run();
    // The window was closed partway through an install: the code is new, the stamp is still the old one.
    writeFileSync(path.join(w.pc, ".hub", "libraries.json"), JSON.stringify({ hash: "older" }));
    w.npmFails(true);
    w.run();
    expect(w.last()).toMatchObject({ ok: false, note: expect.stringMatching(/tries again at the next start/) });
    w.offline();
    w.npmFails(false);
    w.run();
    expect(w.installs()).toBe(3);
    w.run();
    expect(w.installs()).toBe(3);
  });
});

describe("the updater never keeps Keystone from starting", () => {
  it("starts even when git here is in a state it doesn't expect", () => {
    const w = world();
    writeFileSync(path.join(w.pc, ".git", "HEAD"), "ref: refs/heads/nothing-here\n");
    const r = w.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Starting the version that's here/);
  });

  it("puts hand edits back when the update can't go in", () => {
    const w = world();
    writeFileSync(path.join(w.pc, "start.bat"), "start my own way\n");
    writeFileSync(path.join(w.pc, "extra.txt"), "a file of mine\n"); // in the way of a new file from GitHub
    w.publish("extra.txt", "from GitHub\n", "new file");
    const r = w.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/didn't go in/);
    expect(w.read("start.bat")).toBe("start my own way\n");
    expect(w.read("extra.txt")).toBe("a file of mine\n");
    expect(g(w.pc, "stash", "list")).toBe("");
  });
});

describe("the skill's price book after an update", () => {
  it("asks for a rebuild when GitHub's copy replaced the prices rebuilt on this PC, and only then", () => {
    const w = world();
    const remote = path.join(w.base, "est.git"), pub = path.join(w.base, "est-pub"), pc = path.join(w.base, "Estimator");
    const refs = path.join("skill", "forefront-estimate", "references");
    execFileSync("git", ["init", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, pub]);
    mkdirSync(path.join(pub, refs), { recursive: true });
    writeFileSync(path.join(pub, refs, "price_book.csv"), "description,median_price\nPaint,1\n");
    writeFileSync(path.join(pub, refs, "common_items.md"), "Paint 1\n");
    writeFileSync(path.join(pub, "SKILL.md"), "v1\n");
    const push = (msg: string) => { g(pub, "add", "."); g(pub, "commit", "-qm", msg); g(pub, "push", "-q", "origin", "HEAD:main"); };
    push("v1");
    execFileSync("git", ["clone", "-q", remote, pc]);
    writeFileSync(path.join(pc, refs, "price_book.csv"), "description,median_price,now_price\nPaint,1,2\n");
    writeFileSync(path.join(pc, refs, "common_items.md"), "Paint 2\n");
    mkdirSync(path.join(w.pc, ".hub"));
    const state = path.join(w.pc, ".hub", "price-upkeep.json");
    writeFileSync(state, JSON.stringify({ refreshedAt: "2026-12-01T00:00:00.000Z", imported: { "sheet.pdf|1": "x" } }));
    const run = () => spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { ...process.env, KEYSTONE_ROOT: w.pc, KEYSTONE_UPDATE: "1", KEYSTONE_NO_UPDATE: "", ESTIMATOR_DIR: pc, ESTIMATOR_REPO_URL: remote } });
    writeFileSync(path.join(pub, "SKILL.md"), "v2\n"); push("rules only");
    run();
    expect(JSON.parse(readFileSync(state, "utf8")).refreshedAt).toBeTruthy(); // prices untouched
    writeFileSync(path.join(pub, refs, "common_items.md"), "Paint 1, plus tape\n"); push("common items");
    expect(run().stdout).toMatch(/rebuilds it from your estimates/);
    expect(readFileSync(path.join(pc, refs, "price_book.csv"), "utf8")).not.toContain("now_price");
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ imported: { "sheet.pdf|1": "x" } });
  });
});
