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

const THANKS = /^(thanks?|thank you|thx|ty|sounds good|perfect|great|awesome|ok(ay)?|got it|will do|appreciate (it|you|that)|you too|have a (great|good|nice)|received|confirmed|👍)\b/i;
const AUTOMATED = /(no-?reply|donotreply|do-not-reply|notifications?@|mailer-daemon|calendar-notification|docusign|dropbox|quickbooks|intuit|automated)/i;

/** Why an email plainly needs no answer, or null when it might. */
export function obviousNoReply(w: { from: string; subject: string; snippet?: string }): string | null {
  if (/^(automatic reply|auto-?reply|out of office|accepted:|declined:|tentative:|invitation:|updated invitation|canceled event|cancelled event)/i.test(w.subject)) return "an automatic message";
  if (AUTOMATED.test(w.from)) return "an automated notice";
  const s = (w.snippet ?? "").trim();
  if (s && s.length < 140 && THANKS.test(s) && !s.includes("?")) return "just a thank-you or an okay";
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
    if (j.replyCheck.key === key) continue;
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
