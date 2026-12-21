import { describe, expect, it } from "vitest";
import { applyReply } from "../src/workflows/statusUpdates.js";
import { jobsInList } from "../src/workflows/jobPick.js";
import { fixTeams } from "../src/workflows/teamFix.js";
import { testHub } from "./helpers.js";

const ACME = [{ n: 1, name: "Acme Rentals", label: "Acme Rentals: 100 Main", text: "a" }, { n: 2, name: "Acme Rentals", label: "Acme Rentals: 77 E Oak", text: "b" }];
const TWO = [{ n: 3, name: "Walker", text: "a" }, { n: 4, name: "Mason", text: "b" }];
const texts = (r: { plan: { n: number; text: string }[] }) => Object.fromEntries(r.plan.map((p) => [p.n, p.text.replace(/^\d+\/\d+: /, "")]));

describe("typed changes on the Proposal Submitted Notes card", () => {
  it("go on the job whose label was typed", () => {
    expect(texts(applyReply(ACME, "Acme Rentals: 77 E Oak: waiting on the board"))).toEqual({ 1: "a", 2: "waiting on the board" });
    expect(texts(applyReply(ACME, "skip Acme Rentals: 77 E Oak"))).toEqual({ 1: "a" });
    expect(applyReply(ACME, "Acme Rentals: waiting on the board").problem).toMatch(/could be Acme Rentals: 100 Main \(1\) or Acme Rentals: 77 E Oak \(2\)/);
  });
  it("take a list of jobs to skip, and keep a semicolon that's part of the note", () => {
    expect(texts(applyReply(TWO, "skip Walker and Mason"))).toEqual({});
    expect(texts(applyReply(TWO, "Walker: adjuster approved; waiting on the deposit"))).toEqual({ 3: "adjuster approved; waiting on the deposit", 4: "b" });
    expect(texts(applyReply(TWO, "Walker: it's approved; skip Mason"))).toEqual({ 3: "it's approved" });
    expect(applyReply(TWO, "Walker: approved\nsomething about Lee").problem).toMatch(/something about Lee/);
  });
  it("reads names with an 'and' or an apostrophe in them", () => {
    const jobs = [{ n: 5, name: "Smith and Sons" }, { n: 6, name: "O'Neil" }, { n: 7, name: "Smith" }];
    expect(jobsInList(jobs, "Smith and Sons, ONeil").picked.map((j) => j.n)).toEqual([5, 6]);
    expect(jobsInList(jobs, "Smith and #6 please")).toMatchObject({ picked: [{ n: 7 }, { n: 6 }], problems: [] });
  });
});

describe("answers that mean the opposite, or just yes or no", () => {
  it("never reads 'all but' as the one job named", () => {
    expect(jobsInList(TWO, "all but Walker")).toMatchObject({ picked: [], problems: [expect.stringMatching(/all but Walker/)] });
    expect(jobsInList([{ n: 8, name: "All Seasons HOA" }, ...TWO], "All Seasons, Mason").picked.map((j) => j.n)).toEqual([8, 4]);
  });
  it("keeps '; not ready yet' in the note", () => {
    expect(texts(applyReply(TWO, "Walker: approved; not ready until Friday"))).toEqual({ 3: "approved; not ready until Friday", 4: "b" });
    expect(texts(applyReply(TWO, "Walker: approved; not Mason"))).toEqual({ 3: "approved" });
  });
});

describe("typed answers on the team card", () => {
  const setup = (...answers: { yes: boolean; reply?: string; expired?: boolean }[]) => {
    const t = testHub(), writes: number[] = [], cards: string[][] = [];
    t.hub.cfg.homebase.me = "Hunter Patterson"; t.hub.cfg.handoff.pmName = "Shannon Hoag";
    for (const [n, name] of [[9201, "Alpha"], [9202, "Beta"], [9203, "Gamma"]] as const) t.hub.jobs.upsert(n, { name, team: { estimator: "Someone Else", projectManager: "Shannon Hoag", owner: "" } });
    (t.hub.homebase as any).updateFields = async (n: number, c: object) => { writes.push(n); return Object.fromEntries(Object.keys(c).map((k) => [k, { ok: true }])); };
    t.hub.approver.confirmOrReply = async (_a, d) => { cards.push(d); return answers.shift() ?? { yes: false, expired: true }; };
    return { ...t, writes, cards };
  };
  it("spares every job in the list and doesn't ask about them again until their team changes", async () => {
    for (const reply of ["skip Alpha, Beta", "skip Alpha and Beta", "skip #9201; skip Beta"]) {
      const t = setup({ yes: false, reply });
      await fixTeams(t.hub);
      expect(t.writes, reply).toEqual([9203]);
      expect(await fixTeams(t.hub)).toMatchObject({ asked: false });
      t.hub.jobs.upsert(9202, { team: { estimator: "New Person", projectManager: "Shannon Hoag", owner: "" } });
      expect(await fixTeams(t.hub)).toMatchObject({ asked: true });
      expect(t.cards.at(-1)!.filter((l) => l.startsWith("#"))).toHaveLength(1);
    }
  });
  it("writes nothing when a name isn't on the card, and asks again saying which", async () => {
    const t = setup({ yes: false, reply: "skip Alpha, Zeta" });
    await fixTeams(t.hub);
    expect(t.writes).toEqual([]);
    expect(t.cards[1].at(-1)).toMatch(/"Zeta" isn't one of the jobs/);
  });
  it("asks again after a card nobody answered", async () => {
    const t = setup({ yes: false, expired: true }, { yes: true });
    expect((await fixTeams(t.hub)).changed).toBe(0);
    expect((await fixTeams(t.hub)).changed).toBe(3);
  });
});
