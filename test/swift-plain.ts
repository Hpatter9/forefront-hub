import { readFileSync } from "node:fs";

// The iPhone scanner's arithmetic is Swift and there's no Swift compiler here, so its plain files (Spaces, Levels, Fixes)
// are turned into JavaScript and the real code is run on made-up rooms. They are written in plain loops for this;
// GitHub's Mac compiles them as Swift.
function turn(file: string): string {
  let s = readFileSync(new URL(`../ios/KeystoneScan/Sources/${file}.swift`, import.meta.url), "utf8");
  return s
    .replace(/^import .*$/gm, "")
    .replace(new RegExp(`enum ${file} \\{`), "{ const S = {};")
    .replace(/\}\s*$/, `ALL.${file} = S; }`)
    .replace(/static let (\w+) = /g, "const $1 = S.$1 = ")
    .replace(/static func (\w+)\(([^)]*)\) -> [^{]+\{/g, (_m, name, args) =>
      `S.${name} = ${name}; function ${name}(${args.split(/, (?=_ )/).map((a: string) => a.replace(/^_ (\w+):.*/, "$1")).join(", ")}) {`)
    .replace(/RoomScan\.Opening\((.*)\)\)$/gm, "({ $1 }))")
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
    .replace(/\.hasSuffix\(/g, ".endsWith(")
    .replace(/\.lowercased\(\)/g, ".toLowerCase()")
    .replace(/\.count\b/g, ".length")
    .replace(/\.sort \{ \$0(\S*) < \$1\S* \}/g, ".sort((a, b) => a$1 - b$1)")
    .replace(/"([^"\n]*\\\([^"\n]*)"/g, (_m, t) => "`" + t.replace(/\\\(([\w.]+)\)/g, "${$1}") + "`")
    .replace(/\bif (.+?) \{/g, "if ($1) {")
    .replace(/\\\((\w+)\)/g, "$1");
}

/** { Spaces, Levels, Fixes }: the scanner's own functions. */
export function scanner(): any {
  const js = `
    const { abs, min, max, cos, sin, atan2 } = Math, Int = Math.trunc, Double = Number, String = globalThis.String;
    Number.prototype.rounded ??= function () { return Math.sign(this) * Math.round(Math.abs(this)); };
    Number.prototype.squareRoot ??= function () { return Math.sqrt(this); };
    // Swift copies structs and arrays when they're put in a variable.
    const deep = (v) => (Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.assign(Object.create(Object.getPrototypeOf(v)), ...Object.entries(v).map(([k, x]) => ({ [k]: deep(x) }))) : v);
    const copy = (v) => { const c = deep(v); const d = v && typeof v === "object" && !Array.isArray(v) && Object.getOwnPropertyDescriptor(v, "hasSlope"); if (d) Object.defineProperty(c, "hasSlope", d); return c; };
    const ALL = {};
    ${turn("Spaces")}
    const Spaces = ALL.Spaces;
    ${turn("Levels")}
    ${turn("Fixes")}
    return ALL;`;
  return new Function(js)();
}

export type P = [number, number];
export const rect = (x0: number, y0: number, x1: number, y1: number): P[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
export const wall = (a: P, b: P, h = 8) => ({ lengthFt: Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * 10) / 10, heightFt: h, start: a, end: b });
export const hole = (kind: string, x: number, y: number, along: P, w: number, h: number) => ({ kind, widthFt: w, heightFt: h, center: [x, y], along });
