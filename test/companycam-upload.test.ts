import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MockDrive } from "../src/connectors/drive/index.js";
import { scanPhotoInfo, sendFieldPhotos } from "../src/workflows/companycamUpload.js";
import { testHub } from "./helpers.js";

describe("phone photos go on to CompanyCam", () => {
  it("reads the time and room from a scanner photo's name", () => {
    expect(scanPhotoInfo("field-photo-scan-3249-1765862400-Main-Bedroom-3.jpg")).toEqual({ scan: true, capturedAt: 1765862400, room: "Main Bedroom" });
    expect(scanPhotoInfo("field-photo-20261215-1.jpg")).toEqual({ scan: false });
    expect(scanPhotoInfo("field-photo-scan-3249-1765862400-Kitchen-IMPORTANT-4.jpg")).toEqual({ scan: true, capturedAt: 1765862400, room: "Kitchen", important: true });
    // The iPhone app now ends the name with the photo's own id.
    expect(scanPhotoInfo("field-photo-scan-3249-1765862400-Main-Bedroom-3-id1a2b3c4d.jpg")).toEqual({ scan: true, capturedAt: 1765862400, room: "Main Bedroom" });
    expect(scanPhotoInfo("field-photo-scan-3249-1765862400-Kitchen-IMPORTANT-4-id1a2b3c4d.jpg")).toEqual({ scan: true, capturedAt: 1765862400, room: "Kitchen", important: true });
  });

  it("starts with what arrives after its first run, sends each once, and cleans up the relay copies", async () => {
    const t = testHub();
    const cc = t.hub.photos as any;
    t.hub.drive = new MockDrive(path.join(t.hub.cfg.stateDir, "drive"));
    t.hub.jobs.upsert(3249, { name: "Lawrence", companycamProjectId: "555" });
    t.hub.jobs.upsert(3250, { name: "Morris" });
    const put = (n: number, name: string, at?: number) => {
      const d = t.hub.jobs.path(n, "photos", "field");
      mkdirSync(d, { recursive: true });
      const f = path.join(d, name);
      writeFileSync(f, "jpg");
      if (at) utimesSync(f, at / 1000, at / 1000);
    };
    const t0 = Date.now();
    put(3249, "field-photo-old.jpg", t0 - 60e3);
    expect((await sendFieldPhotos(t.hub, { now: t0 })).sent).toBe(0); // first run only notes the start

    put(3249, "field-photo-scan-3249-1765862400-Kitchen-1.jpg", t0 + 1000);
    put(3249, "field-photo-scan-3249-1765862410-Kitchen-2.jpg", t0 + 1000);
    put(3250, "field-photo-scan-3250-1765862410-Hall-1.jpg", t0 + 1000);
    const r = await sendFieldPhotos(t.hub, { now: t0 + 2000 });
    expect(r.sent).toBe(2);
    expect(r.waiting).toEqual(["#3250 (1)"]);
    expect(cc.added.map((a: any) => [a.projectId, a.photo.capturedAt, a.photo.description])).toEqual([
      ["555", 1765862400, "Kitchen, taken by the Keystone room scanner"],
      ["555", 1765862410, "Kitchen, taken by the Keystone room scanner"],
    ]);
    expect(cc.added[0].photo.uri).toMatch(/^file:\/\/.*3249-field-photo-scan/);

    const again = await sendFieldPhotos(t.hub, { now: t0 + 10 * 60e3 });
    expect(again.sent).toBe(0);
    expect(again.cleaned).toBe(2);
    expect(again.waiting).toEqual([]); // said once
  });
});
