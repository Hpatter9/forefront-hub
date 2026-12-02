import { describe, expect, it } from "vitest";
import { ruleVerdicts, sittingDays } from "../src/workflows/taskCheck.js";

describe("things that have sat 10 days", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  it("a task due 10+ days ago, or untouched 10+ days with no due date, has sat; recent ones haven't", () => {
    expect(sittingDays({ due: "2026-11-20", updated: "2026-11-01T00:00:00Z" }, now)).toBe(11);
    expect(sittingDays({ due: "2026-11-28", updated: "2026-11-01T00:00:00Z" }, now)).toBeNull();
    expect(sittingDays({ updated: "2026-11-15T00:00:00Z" }, now)).toBe(17);
    expect(sittingDays({ updated: "2026-11-30T00:00:00Z" }, now)).toBeNull();
  });
  it("the task check offers to tick them off", () => {
    const v = ruleVerdicts([{ id: "t1", listId: "l", title: "Reply to Dana's text", due: "2026-11-15", completed: false, updated: "2026-11-10T00:00:00Z" }], [], now);
    expect(v.get("t1")).toMatchObject({ verdict: "outdated", why: "due 16 days ago and still open" });
  });
});
