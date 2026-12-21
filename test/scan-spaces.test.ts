import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Keystone Scan's arithmetic for a big room scanned in overlapping parts is Swift (ios/KeystoneScan/Sources/Spaces.swift)
// and there's no Swift compiler here, so the file is turned into JavaScript and the real code is run on made-up rooms.
// It is written in plain loops for this; GitHub's Mac compiles it as Swift.
function load(): any {
  let s = readFileSync(new URL("../ios/KeystoneScan/Sources/Spaces.swift", import.meta.url), "utf8");
  s = s
    .replace(/^import .*$/gm, "")
    .replace(/enum Spaces \{/, "const S = {};")
    .replace(/\}\s*$/, "return S;")
    .replace(/static let (\w+) = /g, "const $1 = S.$1 = ")
    .replace(/static func (\w+)\(([^)]*)\) -> [^{]+\{/g, (_m, name, args) =>
      `S.${name} = ${name}; function ${name}(${args.split(/, (?=_ )/).map((a: string) => a.replace(/^_ (\w+):.*/, "$1")).join(", ")}) {`)
    .replace(/\.\.\./g, "…")
    .replace(/for (\w+) in (.+?)\.\.<(.+?) \{/g, "for (let $1 = $2; $1 < $3; $1++) {")
    .replace(/for (\w+) in (.+?) \{/g, "for (const $1 of $2) {")
    .replace(/\b(let|var) (\w+): (?:\[+\w+(?:\.\w+)?\]+|Double) = /g, "$1 $2 = ")
    .replace(/(?<!\()\blet (\w+) = /g, "const $1 = ")
    .replace(/\bvar (\w+) = (.+)$/gm, "let $1 = copy($2)")
    .replace(/([\w)\]]) !?== nil/g, (m) => m.replace("nil", "null"))
    .replace(/!= nil/g, "!= null").replace(/== nil/g, "== null").replace(/\bnil\b/g, "null")
    .replace(/append\(contentsOf: (\w+(?:\.\w+)?)\)/g, "push(...$1)")
    .replace(/\.append\(/g, ".push(")
    .replace(/\.contains\(/g, ".includes(")
    .replace(/\.count\b/g, ".length")
    .replace(/\.sort \{ \$0(\S*) < \$1\S* \}/g, ".sort((a, b) => a$1 - b$1)")
    .replace(/"([^"\n]*\\\([^"\n]*)"/g, (_m, t) => "`" + t.replace(/\\\(([\w.]+)\)/g, "${$1}") + "`")
    .replace(/\bif (.+?) \{/g, "if ($1) {")
    .replace(/\\\((\w+)\)/g, "$1");
  const js = `
    const { abs, min, max } = Math, Int = Math.trunc, Double = Number, String = globalThis.String;
    Number.prototype.rounded ??= function () { return Math.sign(this) * Math.round(Math.abs(this)); };
    Number.prototype.squareRoot ??= function () { return Math.sqrt(this); };
    const copy = (v) => (v && typeof v === "object" ? (Array.isArray(v) ? [...v] : { ...v }) : v);
    ${s}`;
  return new Function(js)();
}

const S = load();
type P = [number, number];
const rect = (x0: number, y0: number, x1: number, y1: number): P[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const wall = (a: P, b: P, h = 8) => ({ lengthFt: Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * 10) / 10, heightFt: h, start: a, end: b });
const hole = (kind: string, x: number, y: number, along: P, w: number, h: number) => ({ kind, widthFt: w, heightFt: h, center: [x, y], along });
/** A part as the phone measured it: its floor, the walls it saw and what's in them. */
function part(outline: P[], walls: any[], more: any = {}): any {
  const area = Math.abs(S.signedArea(outline));
  const r: any = { name: "Living Room", outline, walls, doors: [], windows: [], openings: [], objects: [], floorAreaSF: area, ceilingAreaSF: area, ceilingHeightFt: 8, floorFt: -4, frame: "visit", ...more };
  Object.defineProperty(r, "hasSlope", { get() { return this.slopedCeiling === true; }, enumerable: false });
  return r;
}

it("counts each spot of floor once: overlapping, L-shaped, touching, apart, inside one another", () => {
  expect(S.unionArea([rect(0, 0, 36, 20)])).toBeCloseTo(720);
  expect(S.unionArea([rect(0, 0, 27, 20), rect(15, 0, 36, 20)])).toBeCloseTo(720);
  expect(S.unionArea([rect(0, 0, 27, 20), rect(15, 0, 36, 20).reverse()])).toBeCloseTo(720);
  // An L (20x10 with a 10x10 leg) and a square over its elbow.
  const l: P[] = [[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20]];
  expect(S.unionArea([l])).toBeCloseTo(300);
  expect(S.unionArea([l, rect(5, 5, 15, 15)])).toBeCloseTo(300 + 25);
  expect(S.unionArea([rect(0, 0, 10, 10), rect(10, 0, 20, 10)])).toBeCloseTo(200);
  expect(S.unionArea([rect(0, 0, 10, 10), rect(30, 0, 40, 10)])).toBeCloseTo(200);
  expect(S.unionArea([rect(0, 0, 20, 20), rect(5, 5, 10, 10)])).toBeCloseTo(400);
  // A diamond over a square: 100 + 200 less what they share (checked against a fine grid).
  const d: P[] = [[5, -5], [15, 5], [5, 15], [-5, 5]];
  expect(S.unionArea([rect(0, 0, 10, 10), d])).toBeCloseTo(200);
  // Four at once, slightly turned, against a fine grid.
  const turn = (p: P[], a: number): P[] => p.map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
  const many = [turn(rect(0, 0, 12, 9), 0.1), turn(rect(6, 3, 18, 14), -0.07), turn(l, 0.3), turn(rect(-3, -3, 4, 4), 0.8)];
  let grid = 0;
  const step = 0.05;
  for (let x = -20; x < 30; x += step) for (let y = -20; y < 30; y += step) if (many.some((p) => S.inside(x, y, p))) grid += step * step;
  expect(Math.abs(S.unionArea(many) - grid)).toBeLessThan(1);
  expect(S.unionArea([])).toBe(0);
});

/** A 36 x 20 great room, seen in two parts sharing a 12 ft strip. `off` = how far the second part drifted. */
function greatRoom(off = 0): any[] {
  const a = part(rect(0, 0, 27, 20), [wall([0, 0], [27, 0]), wall([27, 20], [0, 20]), wall([0, 20], [0, 0])], {
    doors: [hole("door", 20, 0, [1, 0], 3, 6.7)], windows: [hole("window", 0, 10, [0, 1], 4, 4)], objects: [{ kind: "sofa", widthFt: 7, depthFt: 3, heightFt: 3, center: [20, 10] }], pieces: ["a"],
  });
  const b = part(rect(15 + off, off, 36 + off, 20 + off), [wall([15 + off, off], [36 + off, off]), wall([36 + off, off], [36 + off, 20 + off]), wall([36 + off, 20 + off], [15 + off, 20 + off])], {
    doors: [hole("door", 20 + off, off, [-1, 0], 3, 6.7)], windows: [hole("window", 36 + off, 10 + off, [0, 1], 4, 4)], objects: [{ kind: "sofa", widthFt: 7, depthFt: 3, heightFt: 3, center: [20.5, 10] }], pieces: ["b"],
  });
  return [a, b];
}

it("a big room in two parts measures the same as in one", () => {
  const m = S.merge(greatRoom());
  expect(m.floorAreaSF).toBe(720); // added up it was 540 + 420 = 960
  expect(m.ceilingAreaSF).toBe(720);
  expect(m.perimeterLF).toBe(112);
  expect(m.wallAreaSF).toBe(896); // was 1,088
  expect(m.netWallAreaSF).toBeCloseTo(896 - 3 * 6.7 - 32, 1);
  expect(m.walls).toHaveLength(4);
  expect([m.doors.length, m.windows.length, m.objects.length]).toEqual([1, 2, 1]);
  expect(m.overlapSF).toBe(240);
  expect(m.parts).toBe(2);
  expect(m.pieces).toEqual(["a", "b"]);
  expect(m.doubts).toBeNull();
});

it("a few inches of drift between the parts still merges, and a foot and a half says to check the size", () => {
  const small = S.merge(greatRoom(0.4));
  expect(small.perimeterLF).toBeGreaterThan(110);
  expect(small.perimeterLF).toBeLessThan(114);
  expect(Math.abs(small.floorAreaSF - 720)).toBeLessThan(25);
  expect(small.doubts).toBeNull();
  expect(S.merge(greatRoom(1.6)).doubts).toEqual(["The parts of this room didn't line up exactly"]);
});

it("three parts in an L, one after another", () => {
  // L: 40 x 16 along the top, with a 16 x 30 leg down the left.
  const a = part(rect(0, 8, 16, 30), [wall([16, 30], [0, 30]), wall([0, 30], [0, 8]), wall([16, 16], [16, 30])]);
  const b = part(rect(0, 0, 25, 16), [wall([0, 16], [0, 0]), wall([0, 0], [25, 0]), wall([25, 16], [16, 16])]);
  const c = part(rect(18, 0, 40, 16), [wall([18, 0], [40, 0]), wall([40, 0], [40, 16]), wall([40, 16], [18, 16])]);
  const m = S.merge([a, b, c]);
  expect(m.floorAreaSF).toBe(40 * 16 + 16 * 14);
  expect(m.perimeterLF).toBe(140);
  expect(m.walls).toHaveLength(6);
  expect(m.doubts).toBeNull();
  expect(S.groups([a, b, c], [false, true, true])).toEqual([[0, 1, 2]]);
});

it("both faces of a partition are kept, and two windows side by side stay two", () => {
  // One open space around a wall that runs down its middle: part 1 sees its left face, part 2 its right.
  const a = part(rect(0, 0, 10, 12), [wall([10, 0], [10, 12]), wall([0, 0], [0, 12])], { windows: [hole("window", 0, 3, [0, 1], 3, 4), hole("window", 0, 7, [0, 1], 3, 4)] });
  const b = part([[0, 12], [0, 10], [10.4, 10], [10.4, 0], [20, 0], [20, 12]], [wall([10.4, 0], [10.4, 10]), wall([20, 0], [20, 12])], { windows: [hole("window", 0, 11, [0, 1], 1, 4)] });
  const m = S.merge([a, b]);
  expect(m.perimeterLF).toBe(12 + 12 + 10 + 12);
  expect(m.windows).toHaveLength(3);
});

it("only parts that carried on and really overlap on the same level become one room", () => {
  const a = part(rect(0, 0, 20, 20), []), over = part(rect(10, 0, 30, 20), []), touch = part(rect(20, 0, 40, 20), []), far = part(rect(60, 0, 80, 20), []);
  const up = part(rect(0, 0, 20, 20), [], { floorFt: 5.5 });
  expect(S.groups([a, over], [false, true])).toEqual([[0, 1]]);
  expect(S.groups([a, over], [false, false])).toEqual([[0], [1]]);
  expect(S.groups([a, touch], [false, true])).toEqual([[0], [1]]);
  expect(S.groups([a, far], [false, true])).toEqual([[0], [1]]);
  expect(S.groups([a, up], [false, true])).toEqual([[0], [1]]);
  // The next one only meets the one before it.
  expect(S.groups([a, over, part(rect(28, 0, 45, 20), []), far], [false, true, true, true])).toEqual([[0, 1, 2], [3]]);
});

it("warns when two rooms were scanned over each other, and about a sloped ceiling, until he says it's right", () => {
  const a = part(rect(0, 0, 20, 20), [], { name: "Kitchen" }), b = part(rect(15, 0, 30, 20), [], { name: "Dining Room" });
  expect(S.checks([a, b])).toEqual([
    ["Check this size. It overlaps Dining Room by about 100 SF, counted in both."],
    ["Check this size. It overlaps Kitchen by about 100 SF, counted in both."],
  ]);
  // Each room is checked on its own: one marked right doesn't hide that another counts the same floor.
  expect(S.checks([a, { ...b, checked: true }])).toEqual([["Check this size. It overlaps Dining Room by about 100 SF, counted in both."], []]);
  const again = part(rect(16, 0, 31, 20), [], { name: "Dining Room 2" }); // scanned again on a later visit
  const later = S.checks([{ ...b, checked: true }, again]);
  expect(later[0]).toEqual([]);
  expect(later[1]).toHaveLength(1);
  expect(S.checks([{ ...a, checked: true }, { ...b, checked: true }])).toEqual([[], []]);
  expect(S.checks([a, { ...b, frame: "another visit" }])).toEqual([[], []]);
  expect(S.checks([a, { ...b, floorFt: 6 }])).toEqual([[], []]);
  const vault = part(rect(0, 0, 10, 10), [], { slopedCeiling: true });
  expect(S.checks([vault])[0][0]).toMatch(/^Sloped ceiling/);
  vault.ceilingTyped = true;
  expect(S.checks([vault])).toEqual([[]]);
});

it("a wall with a sloped top keeps its own area, and seeing only some of it again says to check", () => {
  const gable = { ...wall([0, 0], [20, 0], 12), areaSF: 200 };
  const a = part(rect(0, 0, 20, 15), [gable, wall([0, 0], [0, 15])], { slopedCeiling: true });
  const b = part(rect(0, 5, 20, 30), [wall([0, 5], [0, 30])]);
  const m = S.merge([a, b]);
  expect(m.wallAreaSF).toBe(200 + 30 * 8);
  expect(m.slopedCeiling).toBe(true);
  expect(m.doubts).toBeNull();
  const some = part(rect(5, 0, 20, 30), [{ ...wall([5, 0], [20, 0], 12), areaSF: 160 }]);
  expect(S.merge([a, some]).wallAreaSF).toBe(200 + 15 * 8);
  expect(S.merge([some, a]).doubts).toHaveLength(1);
});
