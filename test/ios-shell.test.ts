import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// The iPhone app is Swift and there's no Swift compiler here, but the page's side of it is JavaScript: `window.Native`
// is written out in Shell.swift and the page's calls are in index.html. These run both as they are.
const root = path.join(import.meta.dirname, "..");
const shell = readFileSync(path.join(root, "ios/KeystoneScan/Sources/Shell.swift"), "utf8");
const html = readFileSync(path.join(root, "phone/assets/index.html"), "utf8");

/** The page as the shell loads it: the real script from Shell.swift with its blanks filled in. */
function load(run: string, settings: Record<string, string>) {
  const text = shell.match(/return """\n([\s\S]*?)\n\s*"""/)![1]
    .replaceAll("\\(store)", JSON.stringify(settings)).replaceAll("\\(run)", run).replaceAll("\\(version)", "1.0.0 (build 5)");
  expect(text).not.toContain("\\(");
  const sent: any[] = [];
  const window: any = { webkit: { messageHandlers: { native: { postMessage: (m: any) => sent.push(m) } } } };
  vm.runInNewContext(text, { window });
  return { Native: window.Native, sent };
}

describe("window.Native on the iPhone", () => {
  it("hands the page the expiry date and what's unsent, and takes a new copy when it changes", () => {
    const { Native } = load("aaaa1111", { expires: "2026-12-28T18:10:00Z", unsent: "[]" });
    expect(Native.get("expires")).toBe("2026-12-28T18:10:00Z");
    const now = JSON.stringify([{ kind: "scan", job: 3212, name: "Sample", count: 1 }]);
    Native.__put("unsent", now);
    expect(JSON.parse(Native.get("unsent"))[0]).toEqual({ kind: "scan", job: 3212, name: "Sample", count: 1 });
  });

  it("marks each call with this load of the page, so an answer meant for an earlier one isn't taken as this one's", () => {
    const first = load("aaaa1111", {}), second = load("bbbb2222", {});
    first.Native.http("c1", "GET", "https://example.com");
    second.Native.listen("c1");
    expect(first.sent[0].id).toBe("aaaa1111:c1");
    expect(second.sent[0].id).toBe("bbbb2222:c1");
    second.Native.set("a", 1);
    expect(second.sent[1]).toEqual({ fn: "set", k: "a", v: "1" });
  });

  it("gives the shell the job for Add photos, and never the sign-in", () => {
    const { Native, sent } = load("aaaa1111", {});
    Native.addPhotos("c1", "", JSON.stringify({ Authorization: "Bearer secret" }), "Field photo", { jobNumber: 3212, name: "Sample" });
    expect(sent[0]).toMatchObject({ fn: "addPhotos", job: { jobNumber: 3212, name: "Sample" }, title: "Field photo" });
    expect(JSON.stringify(sent[0])).not.toContain("secret");
  });
});

describe("Add photos on the page", () => {
  const run = async (platform: string | undefined, target: () => Promise<any>) => {
    const calls: any[] = [], alerts: string[] = [], state: any = {};
    const src = html.match(/async function addPhotos\(j\) \{[\s\S]*?\n\}/)![0];
    const ctx: any = {
      Native: { addPhotos: () => {}, platform }, K: { photoTarget: target }, $: () => state, esc: String, alert: (m: string) => alerts.push(m),
      call: async (...a: any[]) => { calls.push(a); return { uploaded: 0, failed: 1, problem: "1 kept on this phone" }; },
    };
    await vm.runInNewContext(`(${src})`, ctx)({ jobNumber: 3212, name: "Sample" });
    return { calls, alerts, state };
  };
  const noSignal = async () => { throw new Error("No connection."); };

  it("works with no signal on the iPhone, which keeps the photo and sends it later", async () => {
    const { calls, alerts, state } = await run("ios", noSignal);
    expect(alerts).toEqual([]);
    expect(calls[0][0]).toBe("addPhotos");
    expect(calls[0][4]).toEqual({ jobNumber: 3212, name: "Sample" });
    expect(state.innerHTML).toContain("kept on this phone");
  });

  it("is unchanged on the old Android app: four values, with where to send them", async () => {
    const { calls } = await run(undefined, async () => ({ url: "https://hb.example/api/v1/projects/p1/documents", headers: {} }));
    expect(calls[0]).toHaveLength(4);
    expect((await run(undefined, noSignal)).alerts).toEqual(["No connection."]);
  });
});
