/**
 * The scope the customer picked, from a skill estimate.json. The skill keeps every option and line in the file and
 * records the choice beside them ("accepted_options": option names, [] = base only; "owner_doing": the owner_can_do
 * labels the owner does himself); its own documents apply it when they're made. Anything here that hands the scope to
 * someone (the sub work order, selections, the send-off writer, the read-through) must apply it too, or turned-down
 * work goes along. The file itself is never changed.
 */
type Row = Record<string, any>;
const key = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const rows = (x: unknown): Row[] => (Array.isArray(x) ? x : []);

export function asPicked<T>(estimate: T): T {
  const est = estimate as Row | null;
  if (!est || typeof est !== "object") return estimate;
  const accepted = Array.isArray(est.accepted_options) ? est.accepted_options.map(key) : null;
  const doing = Array.isArray(est.owner_doing) ? est.owner_doing.map(key) : null;
  if (!accepted && !doing) return estimate;
  const out: Row = { ...est };
  if (accepted) {
    const kept = (x: Row) => !x.option || accepted.includes(key(x.option));
    const names = (l: Row[]) => new Set(l.map((s) => key(s.name)));
    out.sections = rows(est.sections).filter(kept).map((s) => ({ ...s, option: "" }));
    out.trades = rows(est.trades).filter(kept).map((t) => ({ ...t, option: "" }));
    const before = names(rows(est.sections)), after = names(out.sections);
    out.rooms = rows(est.rooms).filter((r) => !before.has(key(r.name)) || after.has(key(r.name)));
    // These describe how the options were laid out, turned-down ones included.
    out.scopes = [];
    out.intro = "";
    out.areas = [];
  }
  if (doing) {
    out.sections = rows(out.sections)
      .map((s) => ({ ...s, items: rows(s.items).filter((i) => !i.owner_can_do || !doing.includes(key(i.owner_can_do))) }))
      .filter((s) => s.items.length);
  }
  return out as T;
}

/** The same for the file's text; text that isn't an estimate comes back as it is. */
export function pickedText(json: string): string {
  try {
    const est = JSON.parse(json), picked = asPicked(est);
    return picked === est ? json : JSON.stringify(picked, null, 1);
  } catch { return json; }
}
