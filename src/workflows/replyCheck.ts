import { aiProvider, complete } from "../agent/llm.js";
import type { Job } from "../core/job.js";
import type { Hub } from "../hub.js";

/**
 * Not every email that comes in after Hunter's last word needs an answer: "Thanks!", "Sounds good", an out-of-office,
 * a DocuSign or QuickBooks notice. Those stop counting as "waiting on your reply". The obvious ones are caught by
 * plain rules; anything else is asked of the free AI once per email (never Claude, so it costs nothing), and the
 * answer is kept on the job (`replyCheck`) until a newer email arrives.
 */
export const replyKey = (w: { at: string; subject: string }) => `${w.at}|${w.subject}`;

// Plain thanks, by rule: it opens with a thank-you or an okay, asks for nothing, and what's left once the niceties are
// taken out is at most a name. Anything else ("Great, send me the contract") is left to the AI check, and shows
// until that has looked. The phone has the same rule (phone/assets/app.js): change both together.
const OPENER = /^(?:thanks?|thank you|thx|ty|sounds good|perfect|great|awesome|ok(?:ay)?|got it|will do|appreciate (?:it|you|that)|you too|have a (?:great|good|nice)|received|confirmed)\b|^👍/i;
const ASKS = /\b(please|pls|plz|send|resend|need|call|text|email|but|however|except|missing|revise|sign|move forward|go ahead|proceed|approved?|den(?:y|ied)|declined?|can|could|would|should|will you|let me know|let us know|lets|let's|we'd|i'd|when|what|where|why|how|who|which|change|add|remove|fix|wrong|instead|before|asap|waiting|until|not|don't|doesn't|didn't|isn't|can't|won't|never|still|also|question|schedule|start|ready|cancel(?:l?ed)?|stop|hold|urgent|attached|yes|no)\b/i;
const NICETIES = /sent from my \w+|get outlook for \w+|have a (?:great|good|nice|wonderful) (?:day|one|night|evening|weekend|week|afternoon)|(?:see|talk to) you (?:then|there|soon|tomorrow|later|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|(?:thank you|thanks?)(?: (?:so|very) much| again| a lot| a bunch)?|sounds good|got it|will do|appreciate (?:it|you|that)|you too|\b(?:thx|ty|ok|okay|great|perfect|awesome|received|confirmed|regards|best|cheers|sincerely|hunter|all|for (?:the|your) (?:update|info|information|help|quick (?:reply|response)))\b/gi;
export function justThanks(text: string): boolean {
  const s = String(text || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
  if (!s || s.length >= 140 || s.includes("?") || !OPENER.test(s) || ASKS.test(s)) return false;
  const left = s.replace(NICETIES, " ").match(/[\p{L}\p{N}$][\p{L}\p{N}$'.,-]*/gu) || [];
  return left.length <= 3 && left.every((w) => !/^\p{Lu}{3}/u.test(w) && /^\p{Lu}/u.test(w));
}
const AUTOMATED = /(no-?reply|donotreply|do-not-reply|notifications?@|mailer-daemon|calendar-notification|docusign|dropbox|quickbooks|intuit|automated)/i;

const THANKED = "just a thank-you or an okay";
/** Why an email plainly needs no answer, or null when it might. */
export function obviousNoReply(w: { from: string; subject: string; snippet?: string }): string | null {
  if (/^(automatic reply|auto-?reply|out of office|accepted:|declined:|tentative:|invitation:|updated invitation|canceled event|cancelled event)/i.test(w.subject)) return "an automatic message";
  if (AUTOMATED.test(w.from)) return "an automated notice";
  if (justThanks(w.snippet ?? "")) return THANKED;
  return null;
}

const SCHEMA = {
  type: "object",
  properties: {
    needsReply: { type: "boolean", description: "true when the sender asks Hunter something, wants something from him, or is waiting on him; false for thanks, FYIs, confirmations and notices" },
    why: { type: "string", description: "a few words" },
  },
  required: ["needsReply", "why"],
};

/** Checks every job's waiting email once. Returns how many were found not to need a reply. */
export async function checkReplies(hub: Hub): Promise<number> {
  let quiet = 0;
  for (const j of hub.jobs.active()) {
    const w = j.pulse.waiting;
    if (!w) continue;
    const key = replyKey(w);
    // (An email an older, looser rule called a thank-you is looked at again when today's rule doesn't agree.)
    if (j.replyCheck.key === key && !(j.replyCheck.why === THANKED && !obviousNoReply(w))) continue;
    let verdict: Job["replyCheck"] = { key, needsReply: true, why: "" };
    const plain = obviousNoReply(w);
    if (plain) verdict = { key, needsReply: false, why: plain };
    else if (aiProvider(hub) === "gemini") {
      const r = await complete<{ needsReply: boolean; why: string }>(hub, {
        system: "You read one email to a construction estimator and say whether it needs an answer from him.",
        prompt: `Job: ${j.name} (${j.stage}).\nFrom: ${w.from}\nSubject: ${w.subject}\nThe email (start): ${w.snippet ?? "(not available)"}\n\nDoes this need a reply or action from Hunter?`,
        schema: SCHEMA,
        fast: true,
      }).catch(() => null);
      if (r) verdict = { key, needsReply: r.needsReply !== false, why: String(r.why ?? "").slice(0, 120) };
      else continue; // the AI was busy: try again next time
    }
    hub.jobs.upsert(j.jobNumber, { replyCheck: verdict });
    if (!verdict.needsReply) quiet++;
  }
  return quiet;
}
