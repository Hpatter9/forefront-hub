import { confirmOrReply } from "../core/approval.js";
import type { Hub } from "../hub.js";

/**
 * A Yes/No card that also tells "no" from "nobody answered in time" (expired), so a card that ran out isn't
 * remembered as a no. A typed answer counts when it plainly says yes or no; anything else is a no, with what he
 * typed handed back so the caller can say on screen that it wasn't used (and not record it as a no).
 */
export async function askCard(hub: Hub, action: string, details: string[]): Promise<{ answer: "yes" | "no" | "expired"; typed?: string }> {
  const r: { yes: boolean; reply?: string; expired?: boolean } = await confirmOrReply(hub.approver, action, details);
  if (r.expired) return { answer: "expired" };
  const typed = r.reply?.trim();
  if (!typed) return { answer: r.yes ? "yes" : "no" };
  if (/^(y|yes|yep|yeah|ok|okay|sure|go ahead)([\s,]+(please|thanks|thank you|go ahead|do it|load it|bring it in|bring them in))*[.!]*$/i.test(typed)) return { answer: "yes" };
  if (/^(n|no|nope|not now)([\s,]+(thanks|thank you|not now))*[.!]*$/i.test(typed)) return { answer: "no" };
  return { answer: "no", typed };
}
