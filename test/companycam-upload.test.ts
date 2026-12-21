import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MockDrive } from "../src/connectors/drive/index.js";
import { RELAY_FOLDER, scanPhotoInfo, sendFieldPhotos } from "../src/workflows/companycamUpload.js";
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
      writeFileSync(f, name); // each photo its own content: the same content is the same photo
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

  const setup = async () => {
    const t = testHub();
    const cc = t.hub.photos as any;
    const root = path.join(t.hub.cfg.stateDir, "drive");
    t.hub.drive = new MockDrive(root);
    t.hub.jobs.upsert(3249, { name: "Lawrence", companycamProjectId: "555" });
    const t0 = Date.now();
    await sendFieldPhotos(t.hub, { now: t0 });
    const dir = t.hub.jobs.path(3249, "photos", "field");
    mkdirSync(dir, { recursive: true });
    const put = (name: string, content = name) => { writeFileSync(path.join(dir, name), content); utimesSync(path.join(dir, name), t0 / 1000 + 1, t0 / 1000 + 1); };
    const relay = () => { const d = path.join(root, "root", RELAY_FOLDER); return existsSync(d) ? readdirSync(d) : []; };
    return { ...t, cc, t0, put, relay };
  };

  it("an outage never uses up a photo's tries, and leaves no public copy behind", async () => {
    const t = await setup();
    const add = t.cc.addPhoto.bind(t.cc);
    t.put("field-photo-1.jpg");
    t.cc.addPhoto = async () => { throw new Error("CompanyCam add photo: 503 down"); };
    for (let i = 1; i <= 4; i++) await sendFieldPhotos(t.hub, { now: t.t0 + i * 60e3 });
    expect(t.relay()).toEqual([]);
    expect(t.said.filter((m) => /keeps trying/.test(m))).toHaveLength(1); // said once a day, not every sync
    t.cc.addPhoto = add;
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 3 * 864e5 })).sent).toBe(1);
  });

  it("photos that keep failing don't hold up the ones after them", async () => {
    const t = await setup();
    const add = t.cc.addPhoto.bind(t.cc);
    for (const n of [1, 2, 3]) t.put(`field-photo-${n}.jpg`);
    t.cc.addPhoto = async () => { throw new Error("CompanyCam add photo: 500 can't read it"); };
    await sendFieldPhotos(t.hub, { now: t.t0 + 60e3 });
    t.put("field-photo-9.jpg");
    t.cc.addPhoto = async (id: string, p: any) => { if (!/9\.jpg/.test(p.uri)) throw new Error("CompanyCam add photo: 500 can't read it"); return add(id, p); };
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 120e3 })).sent).toBe(1);
  });

  it("gives up only on a photo CompanyCam refuses, and tries again to delete a copy that wouldn't go", async () => {
    const t = await setup();
    t.put("field-photo-1.jpg");
    const add = t.cc.addPhoto.bind(t.cc);
    t.cc.addPhoto = async () => { throw new Error("CompanyCam add photo: 422 bad picture"); };
    const remove = t.hub.drive!.remove.bind(t.hub.drive);
    t.hub.drive!.remove = async () => { throw new Error("busy"); };
    const r = [];
    for (let i = 1; i <= 3; i++) r.push(await sendFieldPhotos(t.hub, { now: t.t0 + i * 60e3 }));
    expect(r[2].failed).toHaveLength(1);
    expect(t.relay()).toHaveLength(1);
    t.cc.addPhoto = add;
    t.hub.drive!.remove = remove;
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 3600e3 })).sent).toBe(0);
    expect(t.relay()).toEqual([]);
  });

  it("photos an older version gave up on during an outage go now, and copies it left in Drive are deleted", async () => {
    const t = await setup();
    t.put("field-photo-1.jpg");
    const f = path.join(t.hub.cfg.stateDir, "companycam-uploads.json");
    const { sweptDay: _s, ...was } = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ ...was, tries: { "3249/field-photo-1.jpg": 3 } }));
    const d = path.join(t.hub.cfg.stateDir, "drive", "root", RELAY_FOLDER);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "3249-field-photo-0.jpg"), "x");
    writeFileSync(path.join(d, "someone else's.jpg"), "x");
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 2 * 864e5 })).sent).toBe(1);
    expect(t.relay().sort()).toEqual(["3249-field-photo-1.jpg", "someone else's.jpg"]);
  });

  it("sends a photo once when Drive has it twice, or the phone sends it again under a new name", async () => {
    expect(scanPhotoInfo("field-photo-scan-3249-1765862400-Main-Bedroom-3-id1a2b3c4d (1).jpg")).toEqual({ scan: true, capturedAt: 1765862400, room: "Main Bedroom" });
    const t = await setup();
    t.put("field-photo-scan-3249-1765862400-Kitchen-1.jpg", "one");
    t.put("field-photo-scan-3249-1765862400-Kitchen-1 (1).jpg", "one");
    t.put("field-photo-scan-3249-1765862500-Hall-1-id0000aaaa.jpg", "two");
    t.put("field-photo-scan-3249-1765862501-Hall-2-id0000bbbb.jpg", "three");
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 2000 })).sent).toBe(3);
    expect(t.cc.added.map((a: any) => a.photo.description)).toEqual(["Kitchen, taken by the Keystone room scanner", "Hall, taken by the Keystone room scanner", "Hall, taken by the Keystone room scanner"]);
    // Room renamed and a photo above it removed: new names, same photos.
    t.put("field-photo-scan-3249-1765862400-Big-Kitchen-1.jpg", "one");
    t.put("field-photo-scan-3249-1765862501-Entry-1-id0000bbbb.jpg", "three, saved again");
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 3000 })).sent).toBe(0);
    // "Add photos" names can repeat; a different picture still goes.
    t.put("field-photo-7.jpg", "four"); t.put("field-photo-7 (1).jpg", "five");
    expect((await sendFieldPhotos(t.hub, { now: t.t0 + 4000 })).sent).toBe(2);
  });

  it("the AI package has a doubled room scan once", async () => {
    const { sketchFiles } = await import("../src/workflows/dossier.js");
    const { hub } = testHub();
    hub.jobs.upsert(3249, { name: "Lawrence" });
    const d = hub.jobs.path(3249, "sketch");
    writeFileSync(path.join(d, "room-scan-3249-1.json"), "{}"); writeFileSync(path.join(d, "room-scan-3249-1 (1).json"), "{}");
    writeFileSync(path.join(d, "room-scan-3249-2.json"), "{2}"); writeFileSync(path.join(d, "room-scan-3249-2 (1).json"), "{3}");
    expect(sketchFiles(hub, 3249)).toEqual(["sketch/room-scan-3249-1.json", "sketch/room-scan-3249-2 (1).json", "sketch/room-scan-3249-2.json"]);
  });
});
