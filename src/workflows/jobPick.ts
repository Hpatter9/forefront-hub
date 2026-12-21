/**
 * Reading the jobs Hunter names in a typed answer on a card ("skip Alpha, Beta and #3212", "Acme Rentals: 77 E
 * Oak: waiting on the board"). A job goes by its number, its label (what the card shows) or its name. A name that
 * fits more than one job, or none, is said back to him instead of guessed at.
 */
export interface Pickable { n: number; name: string; label?: string }

const norm = (s: string) => s.toLowerCase().replace(/[#’']/g, "").replace(/\s+/g, " ").trim();
const keys = (j: Pickable) => [String(j.n), norm(j.label ?? ""), norm(j.name)].filter((k, i, all) => k && all.indexOf(k) === i);

/** How much of `line` the (normalised) `key` takes up at its start, or 0. The line's own spelling is left as typed. */
function taken(line: string, key: string): number {
  let i = 0;
  for (const c of key) {
    while (/[#’']/.test(line[i] ?? "")) i++;
    if (c === " ") { if (!/\s/.test(line[i] ?? "")) return 0; while (/[\s#]/.test(line[i] ?? "")) i++; continue; }
    if ((line[i] ?? "").toLowerCase() !== c) return 0;
    i++;
  }
  return /[a-z0-9]/i.test(line[i] ?? "") ? 0 : i;
}

/** The jobs a line starts with, by the longest number, label or name that fits, and what comes after it. */
export function jobAtStart<T extends Pickable>(jobs: T[], line: string): { jobs: T[]; rest: string } {
  const text = line.trim();
  let best = 0, hit: T[] = [];
  for (const j of jobs) for (const k of keys(j)) {
    const n = taken(text, k);
    if (n > best) { best = n; hit = [j]; }
    else if (n && n === best && !hit.includes(j)) hit.push(j);
  }
  // Said in full both ways: "#3212 Alpha".
  if (hit.length === 1 && text.slice(0, best).replace(/#/g, "") === String(hit[0].n)) {
    const after = text.slice(best).trimStart();
    const more = Math.max(0, ...keys(hit[0]).slice(1).map((k) => taken(after, k)));
    if (more) best = text.length - after.length + more;
  }
  return { jobs: hit, rest: text.slice(best) };
}

/** The jobs a few words point at: exactly by number, label or name, else by a part of one. */
export function jobsNamed<T extends Pickable>(jobs: T[], who: string): T[] {
  const w = norm(who);
  if (!w) return [];
  const exact = jobs.filter((j) => keys(j).includes(w));
  if (exact.length || w.length < 3 || /^\d+$/.test(w)) return exact;
  const has = (long: string, short: string) => short.length > 2 && ` ${long.replace(/[^a-z0-9]+/g, " ")} `.includes(` ${short.replace(/[^a-z0-9]+/g, " ").trim()}`);
  return jobs.filter((j) => keys(j).slice(1).some((k) => has(k, w) || has(w, k)));
}

const nameOf = (j: Pickable) => j.label || j.name || `#${j.n}`;
export const whichOne = (who: string, jobs: Pickable[]) => `"${who.trim()}" could be ${jobs.map((j) => `${nameOf(j)} (${j.n})`).join(" or ")}`;

/** Every job in a list like "Alpha, Beta and #3212". `problems`: the parts that name no job, or more than one. */
export function jobsInList<T extends Pickable>(jobs: T[], list: string): { picked: T[]; problems: string[] } {
  const picked: T[] = [], problems: string[] = [];
  const take = (j: T) => { if (!picked.includes(j)) picked.push(j); };
  let rest = list.trim();
  const SEP = /^[\s,;&.!]*(?:(?:and|also|skip|leave out|please|for now|thanks|do the rest|the rest)\b[\s,;&.!]*)*/i;
  while ((rest = rest.replace(SEP, ""))) {
    // A whole name first, so "Smith and Sons" isn't cut at its "and".
    const at = jobAtStart(jobs, rest);
    if (at.jobs.length && /^\s*(?:$|[,;&.!]|and\b|also\b|please\b|for now\b|thanks\b)/i.test(at.rest)) {
      if (at.jobs.length === 1) take(at.jobs[0]);
      else problems.push(whichOne(rest.slice(0, rest.length - at.rest.length), at.jobs));
      rest = at.rest;
      continue;
    }
    const part = rest.split(/[,;&\n]|\s+and\s+/i)[0];
    // "all but Alpha" means the opposite of "Alpha", so it names nobody (unless that's in the job's own name).
    const others = /\b(?:all|every(?:one|body|thing)?|but|except|others?)\b/i.test(part);
    const found = jobsNamed(jobs, part).filter((j) => !others || keys(j).some((k) => k.includes(norm(part))));
    if (found.length === 1) take(found[0]);
    else problems.push(found.length ? whichOne(part, found) : `"${part.trim()}" isn't one of the jobs on this card`);
    rest = rest.slice(Math.max(1, part.length));
  }
  return { picked, problems };
}
