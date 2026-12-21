/**
 * One way of reading a street address, for telling whether two of them are the same house: the house number and the
 * street's name, whatever way the direction and the street type are written. "5925 E Evans Ave", "5925 East Evans
 * Avenue" and "5925 Evans" are the same; so are "4500 W 38th Ave" and "4500 West 38th Avenue". Streets that need
 * two words ("St Paul", "Saint Paul") are read as one name. phone/assets/app.js has a copy (`streetKey`): keep them alike.
 */
export interface StreetKey { num: string; word: string }

const DIRECTION = /^(n|s|e|w|ne|nw|se|sw|north|south|east|west|northeast|northwest|southeast|southwest)$/;
const TYPE = /^(st|street|ave|av|avenue|ct|court|dr|drive|rd|road|ln|lane|way|blvd|boulevard|cir|circle|pl|place|pkwy|parkway|trl|trail|ter|terrace|hwy|highway)$/;

const words = (s: string) => (s || "").toLowerCase().match(/[a-z0-9]+(?:['’-][a-z0-9]+)*|[^\sa-z0-9.]/g) ?? [];

/** The street name starting at word `i` (just after the house number), or "". */
function nameAt(w: string[], i: number): string {
  const word = (k: number) => (/^[a-z0-9]/.test(w[k] ?? "") ? w[k] : "");
  // A street type ends a name ("West St"), unless it is the name: "St Paul St", "Court Pl", "Trail Ridge Rd", "Hwy 73".
  const highway = (k: number) => /^(hwy|highway)$/.test(word(k)) && /^\d+$/.test(word(k + 1));
  const isType = (k: number) => TYPE.test(word(k)) && !(word(k + 1) && (word(k) === "st" || TYPE.test(word(k + 1)) || TYPE.test(word(k + 2)) || highway(k)));
  while (DIRECTION.test(word(i)) && word(i + 1) && !isType(i + 1)) i++;
  const t = word(i);
  if ((t === "st" || t === "saint") && word(i + 1) && !TYPE.test(word(i + 1))) return `st ${word(i + 1)}`;
  if (highway(i)) return `hwy ${word(i + 1)}`;
  const numbered = t.match(/^(\d+)(st|nd|rd|th)$/)?.[1] ?? (/^\d+$/.test(t) && TYPE.test(word(i + 1)) ? t : "");
  if (numbered) return numbered;
  if (DIRECTION.test(t)) return isType(i + 1) ? t : "";
  return /^[a-z]{2}/.test(t) && !isType(i) ? t : "";
}

/** The house number and street name an address starts with, or null when it doesn't start with one. */
export function streetKey(address: string): StreetKey | null {
  const w = words(address);
  const word = /^\d+$/.test(w[0] ?? "") ? nameAt(w, 1) : "";
  return word ? { num: w[0]!, word } : null;
}

/** Whether that house is named anywhere in the text. */
export function onStreet(text: string, k: StreetKey): boolean {
  const w = words(text);
  return w.some((x, i) => x === k.num && nameAt(w, i + 1) === k.word);
}
