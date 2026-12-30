import { expect, it } from "vitest";
import { hole, type P, rect, scanner, wall } from "./swift-plain.js";

const { Spaces, Levels, Fixes } = scanner();
const walls = (o: P[], h = 8) => o.map((p, i) => wall(p, o[(i + 1) % o.length], h));
const near = (a: number, b: number, by = 0.06) => expect(Math.abs(a - b)).toBeLessThan(by);
/** A made-up room on its outline. */
function room(name: string, outline: P[], more: any = {}): any {
  const ws = walls(outline), sf = Math.abs(Spaces.signedArea(outline)), lf = ws.reduce((n, w) => n + w.lengthFt, 0);
  return Fixes.tally({ name, outline, walls: ws, doors: [], windows: [], openings: [], objects: [], floorAreaSF: sf, ceilingAreaSF: sf, ceilingHeightFt: 8, perimeterLF: lf, frame: "visit", floorFt: -4, ...more });
}

it("levels go from the bottom up, his own names after them, rooms without one last", () => {
  const on = (level?: string) => ({ level });
  expect(Levels.names([on(), on("Garage"), on("Upper level"), on("Basement"), on("Main level"), on("Basement")])).toEqual(["Basement", "Main level", "Upper level", "Garage", ""]);
});

it("draws rooms of one visit and level together, and never two floors on top of each other", () => {
  const r = (level: string | undefined, frame: string | undefined, floorFt = 0) => room("x", rect(0, 0, 10, 10), { level, frame, floorFt });
  expect(Levels.plans([r("Main level", "a"), r("Main level", "a"), r("Upper level", "b"), r("Main level", undefined), r("Main level", "a", 9)])).toEqual([[0, 1], [2], [3], [4]]);
  // Different level names on one visit are two floors, whatever the heights say.
  expect(Spaces.sameLevel(r("Main level", "a", 0), r("Basement", "a", 0.5))).toBe(false);
  expect(Spaces.sameLevel(r(undefined, "a", 0), r("Main level", "a", 0.5))).toBe(true);
  expect(Spaces.checks([r("Main level", "a"), r("Basement", "a")])).toEqual([[], []]);
});

it("turns a crooked scan square to the page", () => {
  for (const by of [0, 0.3, -0.6, 0.78, 1.2, 3]) {
    const turned = rect(0, 0, 22, 12).map((p) => Levels.spin(p, by)) as P[];
    const back = turned.map((p) => Levels.spin(p, Levels.turn([room("x", turned)])));
    for (let i = 0; i < 4; i++) {
      const dx = Math.abs(back[i][0] - back[(i + 1) % 4][0]), dy = Math.abs(back[i][1] - back[(i + 1) % 4][1]);
      expect(Math.min(dx, dy)).toBeLessThan(0.02);
    }
    expect(Math.abs(Levels.turn([room("x", turned)]))).toBeLessThan(Math.PI / 4 + 0.01);
  }
  expect(Levels.turn([])).toBe(0);
});

it("puts a room's name inside the room, also in an L", () => {
  const mid = Levels.inner([rect(0, 0, 10, 20)]);
  near(mid[0], 5, 0.6); near(mid[1], 10, 0.6);
  const l: P[] = [[0, 0], [30, 0], [30, 4], [12, 4], [12, 24], [0, 24]];
  const at = Levels.inner([l]);
  expect(Spaces.inside(at[0], at[1], l)).toBe(true);
  expect(Levels.toSide(at, l)).toBeGreaterThan(4);
});

const thing = (kind: string, x: number, y: number, w: number, d: number, h: number, bottomFt: number, along: P = [1, 0]) => ({ kind, widthFt: w, depthFt: d, heightFt: h, center: [x, y], along, bottomFt });

it("works out cabinets and counters: an L, a range in the run, uppers and a pantry", () => {
  // 12 ft along the top wall with a 2.5 ft range in it, then 6 ft down the side from the same corner.
  const objects = [
    thing("storage", 6, 1, 12, 2, 3, 0), thing("storage", 1, 3, 6, 2, 3, 0, [0, 1]), thing("stove", 7, 1, 2.5, 2, 3, 0),
    thing("storage", 6, 0.5, 9, 1, 2.5, 4.5), thing("storage", 13, 1, 2, 2, 7, 0), thing("sink", 4, 1, 2, 1.5, 0.7, 2.5),
  ];
  const [base, upper, tall, counter] = Levels.cabinets(room("Kitchen", rect(0, 0, 14, 12), { objects }));
  near(base, 12 + 6 - 2 - 2.5); near(upper, 9); near(tall, 2); near(counter, 2 * (12 + 6 - 2 - 2.5), 0.11);
  // A dishwasher under the counter isn't cabinet, but the counter goes over it. Whether or not its box is in the run.
  const dw = (x: number, w: number) => Levels.cabinets(room("Kitchen", rect(0, 0, 14, 12), { objects: [thing("storage", x, 1, w, 2, 3, 0), thing("dishwasher", 9, 1, 2, 2, 3, 0)] }));
  for (const c of [dw(4, 8), dw(5, 10)]) { near(c[0], 8); near(c[3], 20, 0.11); }
  // The scanner has width and depth swapped.
  near(Levels.cabinets(room("Bath", rect(0, 0, 10, 10), { objects: [thing("storage", 3, 1, 2, 5, 3, 0, [0, 1])] }))[0], 5);
});

it("a dresser isn't a cabinet, and an older scan says nothing rather than guess", () => {
  const dresser = thing("storage", 3, 1, 5, 1.5, 3, 0);
  expect(Levels.cabinets(room("Bedroom", rect(0, 0, 10, 10), { objects: [dresser] }))).toEqual([]);
  expect(Levels.cabinets(room("Kitchen", rect(0, 0, 10, 10), { objects: [{ ...dresser, bottomFt: undefined }] }))).toEqual([]);
  expect(Levels.cabinets(room("Kitchen", rect(0, 0, 10, 10)))).toEqual([]);
  expect(Levels.cabinets(room("Room 3", rect(0, 0, 10, 10), { objects: [dresser, thing("sink", 3, 1, 2, 1, 1, 2)] }))[0]).toBe(5);
});

it("a longer wall stretches the room: the wall across, the floor and the areas follow", () => {
  const door = hole("door", 5, 10, [1, 0], 3, 7), side = hole("window", 12, 5, [0, 1], 4, 4);
  const r = room("Den", rect(0, 0, 12, 10), { doors: [door], windows: [side], objects: [thing("sofa", 11.8, 5, 1, 3, 3, 0), thing("table", 5, 5, 3, 3, 3, 0)] });
  const f = Fixes.wallLength(r, 0, 12.5);
  expect(f.walls.map((w: any) => w.lengthFt)).toEqual([12.5, 10, 12.5, 10]);
  expect([f.floorAreaSF, f.ceilingAreaSF, f.perimeterLF, f.wallAreaSF, f.netWallAreaSF]).toEqual([125, 125, 45, 360, 360 - 21 - 16]);
  expect([f.doors[0].center[0], f.windows[0].center[0], f.objects[0].center[0], f.objects[1].center[0]]).toEqual([5, 12.5, 12.3, 5]);
  expect(r.walls[0].lengthFt).toBe(12); // the scanned one isn't touched: it can be put back
  // Any wall, any way round, and shorter as well.
  expect(Fixes.wallLength(r, 2, 11).floorAreaSF).toBe(110);
  expect(Fixes.wallLength(r, 3, 11).floorAreaSF).toBe(132);
  // An L: only what is past the wall's end moves.
  const l = room("L", [[0, 0], [20, 0], [20, 10], [8, 10], [8, 18], [0, 18]]);
  expect(l.floorAreaSF).toBe(264);
  const m = Fixes.wallLength(l, 0, 21);
  expect([m.floorAreaSF, m.perimeterLF, m.walls[2].lengthFt, m.walls[4].lengthFt]).toEqual([274, 78, 13, 8]);
  // A room put together from parts.
  const parts = { ...r, outline: [], partOutlines: [rect(0, 0, 8, 10), rect(5, 0, 12, 10)] };
  expect(Fixes.wallLength(parts, 0, 13).floorAreaSF).toBe(130);
});

it("ceiling height: flat rooms get it everywhere, a vaulted one keeps its slope", () => {
  const flat = room("Den", rect(0, 0, 12, 10));
  expect(Fixes.ceiling(flat, 9)).toMatchObject({ ceilingHeightFt: 9, wallAreaSF: 44 * 9 });
  const v = room("Loft", rect(0, 0, 12, 10));
  v.walls[0] = { ...v.walls[0], heightFt: 12, areaSF: 120 }; v.walls[2] = { ...v.walls[2], heightFt: 12, areaSF: 120 };
  v.ceilingHeightFt = 12;
  const up = Fixes.ceiling(v, 12.5);
  expect(up.walls.map((w: any) => w.heightFt)).toEqual([12.5, 8.5, 12.5, 8.5]);
  expect(up.wallAreaSF).toBe(126 * 2 + 85 * 2);
  const one = Fixes.wallHeight(v, 1, 9);
  expect([one.walls[1].heightFt, one.walls[3].heightFt, one.ceilingHeightFt, one.wallAreaSF]).toEqual([9, 8, 12, 240 + 90 + 80]);
});

it("doors and windows can be put right, taken out and added", () => {
  const r = room("Den", rect(0, 0, 12, 10), { doors: [hole("door", 5, 0, [1, 0], 3, 7)], windows: [hole("window", 0, 5, [0, 1], 4, 4)] });
  const wide = Fixes.hole(r, 0, "opening", 6, 7);
  expect([wide.doors.length, wide.openings[0].widthFt, wide.netWallAreaSF]).toEqual([0, 6, 352 - 42 - 16]);
  expect(Fixes.dropHole(r, 1)).toMatchObject({ windows: [], netWallAreaSF: 352 - 21 });
  const more = Fixes.addHole(r, 1, "window", 3, 5);
  expect(more.windows[1]).toMatchObject({ kind: "window", widthFt: 3, center: [12, 5], along: [0, 1] });
  expect(more.netWallAreaSF).toBe(352 - 21 - 16 - 15);
});

it("a long, slightly crooked room and one joined from drifted parts still stretch as a whole", () => {
  const lean = Math.tan((2 * Math.PI) / 180) * 30;
  const r = room("Great Room", [[0, 0], [20, 0], [20 - lean, 30], [0, 30]]);
  const f = Fixes.wallLength(r, 0, 21);
  near(f.floorAreaSF - r.floorAreaSF, 30, 0.3);
  near(f.walls[2].lengthFt - r.walls[2].lengthFt, 1, 0.06);
  const parts = room("Great Room", rect(0, 0, 12, 16), { outline: [], partOutlines: [rect(0, 0, 12, 9), rect(0, 7, 11.1, 16)] });
  near(Fixes.wallLength(parts, 0, 13).floorAreaSF - parts.floorAreaSF, 16, 0.3);
});

it("a length he typed stays when he fixes the wall across, and cabinets go with their wall", () => {
  const r = room("Kitchen", rect(0, 0, 12, 10), { objects: [thing("storage", 11, 5, 10, 2, 3, 0, [0, 1]), thing("storage", 6, 1, 12, 2, 3, 0)] });
  const f = Fixes.wallLength(Fixes.wallLength(r, 0, 12.5), 2, 12.4);
  expect([f.walls[0].lengthFt, f.walls[2].lengthFt]).toEqual([12.5, 12.4]);
  const g = Fixes.wallLength(r, 0, 13);
  expect(g.objects.map((o: any) => o.center[0])).toEqual([12, 6]);
});

it("an island doesn't blur the count, and furniture across an open room isn't a cabinet", () => {
  const run = [thing("storage", 6, 1, 12, 2, 3, 0), thing("stove", 3, 1, 2.5, 2, 3, 0), thing("refrigerator", 10.5, 1, 3, 2, 6, 0), thing("storage", 6, 8, 7, 3.5, 3, 0)];
  near(Levels.cabinets(room("Kitchen", rect(0, 0, 14, 12), { objects: run }))[0], 13.5);
  const open = [thing("storage", 3, 1, 5, 2, 3, 0), thing("sink", 3, 1, 2, 1.5, 0.7, 2.5), thing("storage", 7.6, 1, 4, 2, 3, 0), thing("storage", 11.7, 1, 4, 2, 3, 0), thing("storage", 24, 1, 6, 1.5, 2, 0)];
  for (const name of ["Living Room", "Kitchen + Living Room"]) near(Levels.cabinets(room(name, rect(0, 0, 30, 14), { objects: open }))[0], 13);
  const dresser = [thing("storage", 3, 1, 5, 1.5, 3, 0)];
  for (const name of ["Bathroom closet", "Barbara's Bedroom"]) expect(Levels.cabinets(room(name, rect(0, 0, 10, 10), { objects: dresser }))).toEqual([]);
  expect(Levels.cabinets(room("Wet Bar", rect(0, 0, 10, 10), { objects: dresser }))[0]).toBe(5);
});

it("uppers over the base cabinets are both kept when a big kitchen is joined from two parts", () => {
  const base = thing("storage", 8, 1, 8, 2, 3, 0), upper = thing("storage", 8, 0.5, 8, 1, 2.5, 4.5);
  for (const [a, b] of [[[base, upper], [upper, base]], [[base], [upper]], [[upper], [base]]]) {
    const m = Spaces.merge([room("Kitchen", rect(0, 0, 16, 12), { objects: a }), room("Kitchen", rect(4, 0, 24, 12), { objects: b })]);
    const c = Levels.cabinets({ ...m, name: "Kitchen" });
    near(c[0], 8); near(c[1], 8);
  }
});

it("names a narrow hall bent round a big house inside the hall", () => {
  const hall: P[] = [[0, 0], [60, 0], [60, 3], [3, 3], [3, 60], [0, 60]];
  const at = Levels.inner([hall]);
  expect(Spaces.inside(at[0], at[1], hall)).toBe(true);
});
