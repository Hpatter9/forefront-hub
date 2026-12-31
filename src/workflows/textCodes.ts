import path from "node:path";
import type { TextMessage } from "../connectors/texts/index.js";
import { asLater, confirmOrReply } from "../core/approval.js";
import type { Job } from "../core/job.js";
import type { JobAccess } from "../connectors/homebase/types.js";
import { jobLabels } from "../core/jobLabel.js";
import { readJson, writeJson } from "../core/jsonFile.js";
import { streetKey } from "../core/street.js";
import type { Hub } from "../hub.js";
import { allContacts } from "./contacts.js";
import { readField } from "./fields.js";
import { allSigns, sureSign } from "./jobMail.js";
import { jobsInList } from "./jobPick.js";
import { writeJobCards } from "./jobCards.js";
import { jobPhones, phoneKey } from "./texts.js";

/**
 * Lockbox, gate, door and alarm codes that arrive by text (and "the key is under the mat"), found with plain rules, no
 * AI. After each sync the new ones go on ONE To-review card; on Yes they're saved in Homebase's access fields, which is
 * where the phone app and the job page read them, with the text, who sent it and the day in the access notes. A code
 * that's already on the job is never asked about. A text is asked about once; an unanswered card comes back.
 */
export interface FoundCode { kind: "lockbox" | "gate" | "alarm" | "key"; /** The number, "" for a hidden key. */ code: string; /** "Garage 4417" */ shown: string }
export interface TextCodes { codes: FoundCode[]; unsure: boolean; /** The question it answers, when the text is only a number. */ asked?: string }

const NUM = "(?:#|hashtag\\s*|pound\\s*)?\\d{3,6}#?";
const LOCKBOX = /\b(?:lock\s?box|key\s?box|combo|combination)\b/i;
const CODE = /\b(?:codes?|key\s?pad|key\s?board|hashtag)\b/i;
/** "Code" that has nothing to do with a door. */
const OTHER_CODE = /\b(?:building|fire|wildfire|wui|energy|electrical|plumbing|city|county|state|irc|ibc|zip|area|promo|discount|error|colou?r|paint|dress|bar|qr|per|to|up to)\s+codes?\b|\bcodes?\s+(?:upgrade|section|require|item|official|compliance|violation|enforcement|change)\w*/gi;
/** Sign-in codes are private and never a door. */
const SIGN_IN = /\b(?:verif\w+|one.?time|log\s?in|sign.?in|passcode|password|2fa|expires?|do not share|don't share)\b/i;
const REACTION = /^(?:liked|loved|disliked|laughed at|emphasi[sz]ed|questioned|reacted\b.{1,8}\bto)\s+(?:[“"]|an? )/i;
const HIDDEN_KEY = /\bkeys?\b[^.!?\n]{0,50}\b(?:under|underneath|behind|on top of|hidden|hiding)\b|\b(?:under|underneath|behind|hidden|hiding)\b[^.!?\n]{0,40}\bkeys?\b/i;
const NOT_SURE = /\b(?:i think|i believe|not (?:100% )?sure|maybe|might be|should be|if i remember)\b/i;
const ASKS_CODE = /\b(?:codes?|lock\s?box|combo|get in(?:to)?)\b/i;

const place = (s: string): string => {
  const m = s.match(/\b(front door|back door|side door|garage|gate|(?:unit|suite|ste|apt)\.?\s*#?\w*\d\w*|building|lobby|front entr\w+)\b/i);
  const w = (m?.[1] ?? "door").toLowerCase();
  return w[0].toUpperCase() + w.slice(1);
};

/** The numbers in a piece of a text that can be a code: not money, sizes, times, unit or street numbers. */
function numbers(s: string): string[] {
  const t = s
    .replace(/\(?\b\d{3}\)?[\s.-]*\d{3}[\s.-]\d{4}\b/g, " ")
    .replace(/\$\s?[\d,.]+/g, " ").replace(/\d{1,3}(?:,\d{3})+|\d+\.\d+/g, " ")
    .replace(/\b\d{1,2}(?::\d\d)?\s?(?:am|pm)\b|\b\d{1,2}:\d\d\b|\b\d{1,4}[/-]\d{1,4}(?:[/-]\d{2,4})?\b/gi, " ")
    .replace(/\b(?:unit|suite|ste|apt|bldg|building|room|rm|job|claim|po|wo)\.?\s*#?\s*\d+\b/gi, " ")
    .replace(/\b(?:at|around|by|until|till|after|before|up to|over to|inside)\s+\d{3,4}\b/gi, " ")
    .replace(/\b\d+\s*(?:sf|sq|lf|ft|feet|in|inch\w*|yards?|k|%|dollars|bucks|min\w*|hours?|days?|miles?)\b/gi, " ")
    // A street number: "123 Main St"
    .replace(/\b\d{2,6}\s+(?:[NSEW]\.?\s+)?(?:\w+\s+){1,3}(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|pl|place|blvd|way|cir|circle|loop|pkwy|ter|terrace)\b\.?/gi, " ");
  const all = [...t.matchAll(new RegExp(`(?<![\\w.$-])${NUM}(?![\\w%])`, "gi"))].map((m) => m[0].replace(/^(?:hashtag|pound)\s*/i, "#"));
  // "102 - 3131 lockbox": the short one is the unit.
  const long = all.filter((n) => n.replace(/\D/g, "").length >= 4);
  return long.length ? long : all;
}

const DOOR_IS = new RegExp(`\\b(?:door|gate|garage)\\s*(?:is|:|-|–|=)?\\s*${NUM}\\s*$|^\\s*${NUM}\\s*(?:is|for|-|–)?\\s*(?:the\\s+)?(?:(?:front|back|side|garage|main|outer)\\s+)?(?:door|gate|garage)\\b`, "i");

/** What a text says about getting in. `asked`: what was just asked in the same conversation, for a bare "2727". */
export function codesIn(text: string, asked = ""): TextCodes {
  const none: TextCodes = { codes: [], unsure: false };
  if (REACTION.test(text.trim()) || SIGN_IN.test(text)) return none;
  const codes: FoundCode[] = [];
  const add = (kind: FoundCode["kind"], code: string, shown: string) => { if (!codes.some((c) => c.code === code && (c.kind === kind || kind !== "lockbox"))) codes.push({ kind, code, shown }); };
  const clean = text.replace(OTHER_CODE, " ");
  const header = /\b(?:codes?|access)\s*:/i.test(clean);
  for (const seg of clean.split(/\n|\s\/\s|[.!?;]\s|,\s|\band\b/i)) {
    const lock = LOCKBOX.test(seg), alarm = /\balarm\b/i.test(seg);
    const listed = header && new RegExp(`^\\s*${NUM}(?!\\w)|[:–-]\\s*${NUM}\\s*$`, "i").test(seg);
    if (!lock && !CODE.test(seg) && !DOOR_IS.test(seg) && !listed && !(alarm && /\balarm\s*(?:is|:|-)?\s*\d/i.test(seg))) continue;
    for (const n of numbers(seg)) {
      if (lock) add("lockbox", n, `Lockbox ${n}`);
      else if (alarm) add("alarm", n, `Alarm ${n}`);
      else add("gate", n, `${place(seg)} ${n}`);
    }
  }
  // ("I think" about something else in a long text doesn't put the code in doubt.)
  const unsure = text.split(/\n|\s\/\s|[.!?]\s/).some((x) => NOT_SURE.test(x) && (text.length < 70 || codes.some((c) => c.code && x.includes(c.code.replace(/#/g, "")))));
  if (!codes.length && asked && text.length < 70) {
    const n = numbers(clean);
    if (n.length === 1 && !/\b(?:sheets|boxes|total|price|cost)\b/i.test(clean)) {
      const lock = LOCKBOX.test(asked);
      add(lock ? "lockbox" : /\balarm\b/i.test(asked) ? "alarm" : "gate", n[0], lock ? `Lockbox ${n[0]}` : /\balarm\b/i.test(asked) ? `Alarm ${n[0]}` : `${place(asked)} ${n[0]}`);
      return { codes, unsure, asked };
    }
  }
  if (!codes.length && HIDDEN_KEY.test(text)) add("key", "", "Where the key is");
  return { codes, unsure };
}

const asksForCode = (t: string) => ASKS_CODE.test(t.replace(OTHER_CODE, " ")) && /\?|\b(?:can|could|need|what|send|share|know)\b/i.test(t) && !SIGN_IN.test(t) && !REACTION.test(t.trim());

export interface CodeFind { key: string; at: string; from: string; text: string; found: TextCodes; jobs: number[] }

const DAYS = 14;
const conv = (m: TextMessage) => (m.group ? `g:${m.group.map((h) => phoneKey(h) || h).sort().join("+")}` : phoneKey(m.handle));
const day = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
const niceDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Denver", month: "numeric", day: "numeric", year: "2-digit" });

/** Every code in these texts and the open job(s) each is for (none when nothing says which). */
export function findCodes(hub: Hub, all: TextMessage[]): CodeFind[] {
  const jobs = hub.jobs.active().filter((j) => !j.closedSince && !["Payment Received", "Closed Lost"].includes(j.stage));
  const byNumber = new Map(jobs.map((j) => [j.jobNumber, j]));
  const phones = jobPhones(hub, jobs), signs = allSigns(hub, true).signs;
  const names = new Map<string, string>();
  for (const p of allContacts(hub)) for (const ph of p.phones) if (!names.has(phoneKey(ph.number))) names.set(phoneKey(ph.number), p.name);
  const named = (n: number, text: string) => {
    const s = signs.get(n);
    return !!s && (!!sureSign(s, text) || s.names.some((x) => new RegExp(`\\b${x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)));
  };
  /** One job, or several at the same address (an inside and an outside job share the door). */
  const settled = (list: number[]) => {
    const at = (n: number) => { const k = streetKey(byNumber.get(n)!.address); return k ? `${k.num} ${k.word}` : `#${n}`; };
    return list.length > 0 && new Set(list.map(at)).size === 1;
  };
  const texts = [...all].filter((m) => m.text).sort((a, b) => a.at.localeCompare(b.at));
  const out: CodeFind[] = [];
  for (const [i, m] of texts.entries()) {
    const nums = (m.group ?? [m.handle]).map(phoneKey).filter(Boolean);
    if (!nums.length) continue; // short codes: sign-in codes and ads
    const before = texts.slice(0, i).filter((x) => conv(x) === conv(m) && Date.parse(m.at) - Date.parse(x.at) < 48 * 3600e3).slice(-5);
    const asked = before.filter((x) => (x.fromMe !== m.fromMe || !!m.group) && asksForCode(x.text)).at(-1)?.text ?? "";
    const found = codesIn(m.text, asked);
    // (A job's own number or street number isn't its code.)
    found.codes = found.codes.filter((c) => !(byNumber.has(Number(c.code)) && new RegExp(`#\\s?${c.code}\\b`).test(m.text)));
    if (!found.codes.length) continue;
    const said = `${found.asked ?? ""}\n${m.text}`;
    const dayText = texts.filter((x) => conv(x) === conv(m) && day(x.at) === day(m.at)).map((x) => x.text).join("\n");
    const theirs = [...new Set(nums.flatMap((n) => (phones.get(n) ?? []).map((h) => h.jobNumber)))];
    const pools = theirs.length ? [theirs, theirs.filter((n) => named(n, said)), theirs.filter((n) => named(n, dayText))] : [];
    const every = [...byNumber.keys()];
    pools.push(every.filter((n) => named(n, said)), every.filter((n) => named(n, dayText)));
    // The text naming a job outright beats whose phone it is (a coworker or property manager passing a code on).
    const sure = every.filter((n) => { const s = signs.get(n); return !!s && !!sureSign(s, m.text); });
    const hit = settled(sure) ? sure : pools.find(settled) ?? [];
    const who = names.get(phoneKey(m.handle)) || (phones.get(phoneKey(m.handle)) ?? [])[0]?.who || m.handle;
    out.push({ key: `${m.at}|${phoneKey(m.handle)}|${found.codes.map((c) => c.code).join(",")}`, at: m.at, from: m.fromMe ? `Hunter to ${who}` : who, text: m.text, found, jobs: hit });
  }
  return out;
}

type Access = Pick<JobAccess, "lockboxCode" | "gateCode" | "alarm" | "accessNotes">;
const KEYS = ["lockboxCode", "gateCode", "alarm", "accessNotes"] as const;
const digits = (s: string) => s.replace(/\D/g, "");
const has = (a: Access, code: string) => KEYS.some((k) => (a[k] ?? "").match(/\d+/g)?.includes(digits(code)));

/** What to change on a job for the codes in one text; empty when it's all there already. */
export function accessChanges(now: Access, f: CodeFind): Access {
  const text = f.text.replace(/\s*\n\s*/g, " / ").trim();
  const quote = text.length > 300 ? `${text.slice(0, 297)}...` : text;
  const fresh = f.found.codes.filter((c) => (c.code ? !has(now, c.code) : !(now.accessNotes ?? "").includes(quote.slice(0, 60))));
  if (!fresh.length) return {};
  const out: Access = {};
  const old: string[] = [];
  const maybe = f.found.unsure ? " (not confirmed)" : "";
  for (const c of fresh) {
    if (c.kind === "key") continue;
    if (c.kind === "gate") {
      // A new code for the same door takes the old one's place; one for another door goes beside it.
      const cur = out.gateCode ?? now.gateCode ?? "", label = c.shown.slice(0, c.shown.lastIndexOf(" "));
      const parts = cur.split("; ").filter(Boolean);
      const same = parts.filter((p) => p.toLowerCase().startsWith(`${label.toLowerCase()} `));
      if (same.length && !out.gateCode) old.push(...same);
      out.gateCode = [...parts.filter((p) => !same.includes(p)), `${c.shown}${maybe}`].join("; ");
    } else {
      const k = c.kind === "alarm" ? "alarm" : "lockboxCode";
      if (now[k] && !out[k]) old.push(`${k === "alarm" ? "alarm" : "lockbox"} ${now[k]}`);
      out[k] = `${c.code}${maybe}`;
    }
  }
  const note = `${niceDay(f.at)}, text from ${f.from}: "${quote}"${maybe}${old.length ? ` Before that: ${old.join(", ")}.` : ""}`;
  out.accessNotes = [now.accessNotes, note].filter(Boolean).join("\n");
  return out;
}

const readAccess = async (hub: Hub, n: number): Promise<Access> => {
  const raw = await hub.homebase.rawJob!(n);
  return Object.fromEntries(KEYS.map((k) => [k, String(readField(raw, k) ?? "").trim()]).filter(([, v]) => v));
};

const running = new WeakSet<Hub>();
/** Asks once (one card for all of them) and saves the new codes to Homebase. Returns the jobs saved. */
export async function offerTextCodes(hub: Hub): Promise<number[]> {
  if (running.has(hub) || !hub.homebase.updateFields || !hub.homebase.rawJob || !hub.texts.status().connected) return [];
  running.add(hub);
  try { return await offer(hub); } finally { running.delete(hub); }
}

async function offer(hub: Hub): Promise<number[]> {
  const file = path.join(hub.cfg.stateDir, "text-codes.json");
  const done = readJson<Record<string, string>>(file, {});
  const mark = (keys: string[], as: string) => { for (const k of keys) done[k] = as; writeJson(file, done); };
  const finds = findCodes(hub, await hub.texts.messages(new Date(Date.now() - DAYS * 864e5))).filter((f) => !done[f.key]);
  if (!finds.length) return [];
  const lost = finds.filter((f) => !f.jobs.length && f.found.codes.some((c) => c.kind !== "key"));
  if (lost.length) hub.say(`A code came in by text, but it doesn't say which job: ${lost.map((f) => `${f.from}, ${niceDay(f.at)}: "${f.text.slice(0, 80)}"`).join("; ")}. If it's for a job, add it on the job page under Site access.`);
  mark(finds.filter((f) => !f.jobs.length).map((f) => f.key), "no job");

  /** What each job's texts add to what Homebase has right now, oldest text first. */
  const plan = async (n: number) => {
    const now = await readAccess(hub, n);
    let after = now;
    const used: CodeFind[] = [], add: Access = {};
    for (const f of finds.filter((x) => x.jobs.includes(n))) {
      const c = accessChanges(after, f);
      if (!Object.keys(c).length) continue;
      Object.assign(add, c); after = { ...after, ...c }; used.push(f);
    }
    return { n, now, add, used };
  };
  type Plan = Awaited<ReturnType<typeof plan>>;
  const plans: Plan[] = [];
  let failed = false;
  for (const n of new Set(finds.flatMap((f) => f.jobs))) try { plans.push(await plan(n)); } catch { failed = true; } // Homebase didn't answer: next sync
  const list = plans.filter((p) => p.used.length);
  const usedKeys = new Set(list.flatMap((p) => p.used.map((f) => f.key)));
  if (!failed) mark(finds.filter((f) => f.jobs.length && !usedKeys.has(f.key)).map((f) => f.key), "already on the job");
  if (!list.length) return [];

  const labels = jobLabels(hub.jobs.active().map((j: Job) => ({ jobNumber: j.jobNumber, name: j.name, address: j.address, company: j.customer.company })));
  const pick = list.map((p) => ({ n: p.n, name: hub.jobs.get(p.n).name, label: labels.get(p.n) }));
  const change = (p: Plan) => ([["lockboxCode", "Lockbox"], ["gateCode", "Gate or door"], ["alarm", "Alarm"]] as const).filter(([k]) => p.add[k]).map(([k, l]) => `${l} ${p.now[k] ? `${p.now[k]} → ` : ""}${p.add[k]}`).join(", ") || "Access note";
  const lines = list.map((p) => `#${p.n} ${hub.jobs.get(p.n).name}: ${change(p)}. ${p.used.map((f) => `${f.from}, ${niceDay(f.at)}: "${f.text.replace(/\s*\n\s*/g, " / ").slice(0, 160)}"`).join(" ")}`);
  lines.push("", "The text is kept in the job's access notes. Everyone on Homebase can see them.", `To leave one out, type "skip" and its name (e.g. "skip ${pick[0].name}").`);
  const skip = new Set<number>();
  let note = "";
  for (let tries = 0; ; tries++) {
    const ans = await asLater(() => confirmOrReply(hub.approver, `Save ${list.length === 1 ? "this code" : `the codes for these ${list.length} jobs`} from your texts to Homebase?`, note ? [...lines, note] : lines));
    if (ans.expired) return []; // never answered: offered again
    const said = ans.reply?.trim() ?? "";
    if (ans.yes || /^(?:yes|yep|yeah|ok|okay|sure)[.!]?$/i.test(said)) break;
    if (!said || /^(?:no|nope|none|no thanks?)[.!]?$/i.test(said)) { mark([...usedKeys], "no"); return []; }
    const m = said.match(/^(?:yes|ok|okay|sure)?[\s,.]*(?:but\s+)?skip\s+([\s\S]+)$/i);
    const r = m ? jobsInList(pick, m[1]) : { picked: [], problems: ['your answer has to be Yes, No, or "skip" and the job names'] };
    if (r.picked.length && !r.problems.length) { for (const p of r.picked) skip.add(p.n); break; }
    note = `Nothing was saved: ${r.problems.join("; ") || "no job named"}.`;
    if (tries >= 2) { hub.say(note); return []; }
  }

  const saved: number[] = [], bad: string[] = [], retry = new Set<string>();
  for (const p of list) {
    if (skip.has(p.n)) continue;
    try {
      // The card can wait days: worked out again from what Homebase has now, so nothing typed there since is lost.
      const { add } = await plan(p.n);
      if (!Object.keys(add).length) continue;
      const r = await hub.homebase.updateFields!(p.n, add as Record<string, unknown>);
      const ok = KEYS.filter((k) => add[k] !== undefined && r[k]?.ok !== false);
      for (const k of KEYS) if (add[k] !== undefined && r[k]?.ok === false) bad.push(`#${p.n} (${r[k].message ?? r[k].code ?? "refused"})`);
      if (!ok.length) continue;
      const j = hub.jobs.get(p.n);
      hub.jobs.upsert(p.n, { access: { ...j.access, ...Object.fromEntries(ok.map((k) => [k, add[k]])) } });
      hub.jobs.log(p.n, `Homebase access saved from a text: ${change(p)}`);
      saved.push(p.n);
    } catch (e) {
      bad.push(`#${p.n} (${(e as Error).message.slice(0, 120)}; it will be offered again)`);
      for (const f of p.used) retry.add(f.key);
    }
  }
  mark([...usedKeys].filter((k) => !retry.has(k)), "answered");
  if (saved.length) writeJobCards(hub);
  if (saved.length || bad.length) hub.say(`${saved.length ? `Codes saved to Homebase: ${saved.map((n) => `#${n} ${hub.jobs.get(n).name}`).join(", ")}.` : ""}${bad.length ? ` Not saved: ${bad.join("; ")}.` : ""}`.trim());
  return saved;
}
