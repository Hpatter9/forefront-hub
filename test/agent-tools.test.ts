import { describe, expect, it } from "vitest";
import { slim } from "../src/agent/llm.js";
import { hubToolDefs } from "../src/agent/tools.js";
import { fileMessage, inboxState } from "../src/workflows/inbox.js";
import { testHub } from "./helpers.js";

const call = async (hub: any, name: string, args: object) => ((await (hubToolDefs(hub).find((d: any) => d.name === name) as any).handler(args, {})).content[0].text as string);

describe("the AI's tools ask first and say what happened", () => {
  const withMail = (answer: boolean) => {
    const t = testHub(answer);
    const sent: string[][] = [], asked: { q: string; lines?: string[] }[] = [];
    const msg = (id: string, from: string) => ({ id, from, to: ["h@forefrontteam.com"], cc: [], date: "2026-12-01T10:00:00Z", subject: "Color choice", body: "Gray please", attachments: [] });
    t.hub.gmail.getThread = async (id: string) => ({ id, messages: [msg("m1", "Pat Doe <pat@example.com>"), msg("m2", "Pat Doe <pat@example.com>")] }) as any;
    t.hub.gmail.send = async (d: any) => { sent.push(d.to); return { id: "x", threadId: "t" } as any; };
    t.hub.approver.confirm = async (q: string, lines?: string[]) => { asked.push({ q, lines }); return answer; };
    return { ...t, sent, asked };
  };

  it("filing an email to Homebase asks on a card naming the sender, subject and job; No files nothing", async () => {
    const t = withMail(false);
    t.hub.jobs.upsert(9001, { name: "Doe" });
    expect(await call(t.hub, "inbox_file_email", { threadId: "t1", jobNumber: 9001 })).toBe("Hunter declined; nothing was filed.");
    expect(t.sent).toEqual([]);
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0].q).toBe("File these 2 emails to Homebase #9001 Doe?");
    expect(t.asked[0].lines![0]).toBe("Pat Doe <pat@example.com>: Color choice");
  });

  it("files on Yes, and never the same email twice", async () => {
    const t = withMail(true);
    await fileMessage(t.hub, "t1", "m1", 9001);
    expect(inboxState(t.hub).filed.m1.jobNumber).toBe(9001);
    expect(await call(t.hub, "inbox_file_email", { threadId: "t1", jobNumber: 9001 })).toBe("Filed 1 email(s) to #9001.");
    expect(t.sent).toHaveLength(2);
    expect(await call(t.hub, "inbox_file_email", { threadId: "t1", jobNumber: 9001 })).toMatch(/Already filed/);
    expect(t.sent).toHaveLength(2);
    expect(t.asked).toHaveLength(1);
  });

  it("an email that went to the wrong job can still be filed to the right one; the card says where it was", async () => {
    const t = withMail(true);
    await fileMessage(t.hub, "t1", "m1", 9001);
    expect(await call(t.hub, "inbox_file_email", { threadId: "t1", messageId: "m1", jobNumber: 9002 })).toBe("Filed 1 email(s) to #9002.");
    expect(t.asked[0].lines![0]).toMatch(/already filed to #9001$/);
  });

  it("a No on a Homebase field or adjuster card reads as a No, not 'null'", async () => {
    const { hub } = testHub(false);
    expect(await call(hub, "homebase_update_fields", { jobNumber: 9001, changes: { lockboxCode: "1234" } })).toBe("Hunter declined; nothing changed.");
    expect(await call(hub, "homebase_set_adjuster", { jobNumber: 9001, slot: 1, first: "Sam", last: "Lee", email: "sam@example.com" })).toBe("Hunter declined; nothing changed.");
  });

  it("job_list leaves out jobs closed over a month ago unless asked for", async () => {
    const { hub } = testHub();
    hub.jobs.upsert(9001, { name: "Open" });
    hub.jobs.upsert(9002, { name: "Old", closedSince: "2020-01-01T00:00:00Z" });
    expect(JSON.parse(await call(hub, "job_list", {})).map((j: any) => j.name)).toEqual(["Open"]);
    expect(JSON.parse(await call(hub, "job_list", { includeClosed: true }))).toHaveLength(2);
  });
});

describe("a long list is never cut without saying so", () => {
  const jobs = (n: number) => Array.from({ length: n }, (_, i) => ({ jobNumber: 3000 + i, name: `Job ${i}`, address: "12 Elm St, Denver, CO 80202", stage: "Estimating", estimate: "none", folder: "/jobs/x" }));

  it("gives all of 55 plain rows", () => {
    expect(JSON.parse(slim(JSON.stringify(jobs(55))))).toHaveLength(55);
  });

  it("says how many are missing, whether the count or the room ran out", () => {
    const byCount = JSON.parse(slim(JSON.stringify(jobs(200)), 100_000));
    expect(byCount).toHaveLength(151);
    expect(byCount.at(-1)).toBe("…50 more not shown (200 in all)");
    const out = slim(JSON.stringify(jobs(200)));
    expect(out.length).toBeLessThanOrEqual(12_000);
    const byRoom = JSON.parse(out);
    expect(byRoom.at(-1)).toBe(`…${200 - (byRoom.length - 1)} more not shown (200 in all)`);
    // A long list inside a bigger answer doesn't push out what comes after it.
    expect(JSON.parse(slim(JSON.stringify({ timeline: jobs(140), notes: "gate code on file" }))).notes).toBe("gate code on file");
    const nested = JSON.parse(slim(JSON.stringify({ threads: Array.from({ length: 45 }, () => ({ messages: [{ a: 1 }] })) })));
    expect(nested.threads).toHaveLength(41);
    expect(nested.threads.at(-1)).toBe("…5 more not shown (45 in all)");
  });
});
