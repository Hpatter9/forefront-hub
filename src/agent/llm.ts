import { recordClaude } from "../workflows/spend.js";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeEnv } from "./env.js";
import { z } from "zod";
import type { FunctionDecl, Turn } from "../connectors/gemini/index.js";
import type { Hub } from "../hub.js";
import { ask as claudeAsk, systemPrompt } from "./run.js";
import { hubToolDefs, SERVER } from "./tools.js";
import { carrierRulesNote } from "../workflows/carriers.js";
import { inventoryNote } from "../workflows/inventory.js";

/**
 * Keystone's AI, whichever one is switched on (config.ai.provider): Claude (Anthropic API) or Gemini (Google).
 * Every everyday AI feature goes through here (Gemini, free). The paid Claude API is only for the estimating
 * skill: the Estimator tab, setting up selections and the send-off's report photo picks.
 */
export type Provider = "claude" | "gemini" | "off";

export const aiProvider = (hub: Hub): Provider => (hub.cfg.ai?.provider === "gemini" && !hub.gemini ? "off" : hub.cfg.ai?.provider ?? (hub.cfg.anthropicApiKey ? "claude" : "off"));
export const aiReady = (hub: Hub) => aiProvider(hub) !== "off";
export const aiName = (hub: Hub) => ({ claude: "Claude", gemini: "Gemini", off: "AI" })[aiProvider(hub)];

/** Which AI and model did a piece of work, e.g. "Gemini (gemini-3.5-flash)", for the activity log and answers. */
export function usedLabel(used: Set<string> | string[]): string {
  return [...used].join(", ");
}
/**
 * The estimating work (Estimator tab, setting up selections, send-off wording) runs on Claude with the estimating
 * skill whenever there's an Anthropic key, even when Gemini runs the everyday features.
 */
export const claudeOnlyReady = (hub: Hub) => !!hub.cfg.anthropicApiKey;

export function aiOffReason(hub: Hub): string {
  if (hub.cfg.ai?.provider === "gemini" || process.env.HUB_AI === "gemini") return "Gemini is off: add GEMINI_API_KEY to Keystone's .env (aistudio.google.com/apikey) and restart.";
  return "Everyday AI is off: add a free GEMINI_API_KEY to Keystone's .env (double-click Connect Gemini) and restart. The Claude API key is only used for estimating.";
}

/**
 * One question, one answer: plain text, or JSON shaped by `schema` (a JSON Schema). `fast` uses the quicker,
 * cheaper model (summaries, tasks from email).
 */
export async function complete<T = string>(hub: Hub, o: { system: string; prompt: string; schema?: Record<string, unknown>; fast?: boolean; images?: { mimeType: string; data: string }[]; /** Files uploaded with hub.gemini.uploadFile (recordings). */ files?: { mimeType: string; uri: string }[]; /** For long answers (a transcript): stream it so it doesn't time out. */ stream?: boolean; used?: Set<string>; /** Room for a long answer (Gemini). */ maxOutputTokens?: number; /** Filled in: the model that answered and whether it was cut off. */ meta?: { model?: string; truncated?: boolean } }): Promise<T> {
  const p = aiProvider(hub);
  if (p === "off") throw new Error(aiOffReason(hub));
  if (p === "gemini") {
    const parts = [{ text: o.prompt }, ...(o.images ?? []).map((im) => ({ inlineData: im })), ...(o.files ?? []).map((f) => ({ fileData: { mimeType: f.mimeType, fileUri: f.uri } }))];
    // When every model is busy, wait and try again before giving up (Google's models get busy in bursts).
    let r: Awaited<ReturnType<NonNullable<Hub["gemini"]>["generate"]>> | undefined;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await hub.gemini!.generate({ model: o.fast ? hub.cfg.ai.geminiFastModel : hub.cfg.ai.geminiModel, fallbackModels: o.fast ? [hub.cfg.ai.geminiModel, ...(hub.cfg.ai.geminiFallbacks ?? [])] : hub.cfg.ai.geminiFallbacks, system: o.system, contents: [{ role: "user", parts }], jsonSchema: o.schema, stream: o.stream, maxOutputTokens: o.maxOutputTokens });
      } catch (e) {
        if (attempt >= BUSY_WAITS.length || !BUSY_RX.test((e as Error).message)) throw e;
        await new Promise((res) => setTimeout(res, BUSY_WAITS[attempt]));
      }
    }
    o.used?.add(`Gemini (${r.model ?? (o.fast ? hub.cfg.ai.geminiFastModel : hub.cfg.ai.geminiModel)})`);
    if (o.meta) { o.meta.model = r.model; o.meta.truncated = !!r.truncated; }
    if (!o.schema) return r.text as T;
    try {
      return JSON.parse(r.text) as T;
    } catch {
      return JSON.parse(r.text.match(/\{[\s\S]*\}/)?.[0] ?? "{}") as T;
    }
  }
  if (o.images?.length || o.files?.length) throw new Error("Looking at pictures and listening to recordings needs Gemini (GEMINI_API_KEY).");
  o.used?.add(`Claude (${o.fast ? hub.cfg.fastModel : hub.cfg.model})`);
  let out: any = o.schema ? null : "";
  for await (const m of query({
    prompt: o.prompt,
    options: {
      model: o.fast ? hub.cfg.fastModel : hub.cfg.model,
      maxTurns: 2,
      allowedTools: [],
      settingSources: [],
      ...(o.schema ? { outputFormat: { type: "json_schema" as const, schema: o.schema } } : {}),
      canUseTool: async () => ({ behavior: "deny" as const, message: "No tools needed." }),
      systemPrompt: o.system,
      env: claudeEnv(hub),
    },
  })) {
    if (m.type === "result") {
      recordClaude(hub.cfg.stateDir, (m as { total_cost_usd?: number }).total_cost_usd);
      if (m.subtype !== "success") throw new Error(`Claude stopped (${m.subtype}).`);
      out = o.schema ? ((m as any).structured_output ?? JSON.parse(m.result.match(/\{[\s\S]*\}/)?.[0] ?? "null")) : m.result;
    }
  }
  return out as T;
}

/**
 * A request that may use Keystone's tools (read jobs and email, check the calendar, make drafts...): Ask Claude
 * and the daily brief. With Gemini, its function calling runs the same tools Claude uses, and approvals work the
 * same way. `onMessage` gets Claude-style messages either way (the brief and Ask use them to show progress).
 */
/** How long to wait before retrying a step when every Gemini model is busy (tests shorten it). */
export const BUSY_WAITS = [15_000, 45_000];
/** An error that means "try again later", not "this won't work". */
export const BUSY_RX = /busy|unavailable|high demand|overloaded|quota|rate limit|fetch failed|couldn't reach Google|timeout|ECONNRESET|terminated/i;

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

/** Earlier turns of an Ask conversation, as text in front of the new message (for the Claude path). */
export function withHistory(prompt: string, history: ChatTurn[] = []): string {
  if (!history.length) return prompt;
  const lines = history.map((t) => `${t.role === "user" ? "Hunter" : "You"}: ${t.text}`).join("\n\n");
  return `Earlier in this conversation:\n\n${lines}\n\nHunter's reply now: ${prompt}`;
}

export async function agentAsk(hub: Hub, prompt: string, opts: { jobNumber?: number; onMessage?: (m: SDKMessage) => void; maxSteps?: number; history?: ChatTurn[]; used?: Set<string>; /** Only these Keystone tools (Gemini only). */ tools?: string[] } = {}): Promise<string> {
  const p = aiProvider(hub);
  if (p === "off") throw new Error(aiOffReason(hub));
  if (p === "claude") {
    opts.used?.add(`Claude (${hub.cfg.model})`);
    return claudeAsk(hub, withHistory(prompt, opts.history), opts);
  }

  const defs = hubToolDefs(hub).filter((d: any) => !opts.tools || opts.tools.includes(d.name));
  const decls: FunctionDecl[] = defs.map((d: any) => ({ name: d.name, description: String(d.description).slice(0, 1000), parametersJsonSchema: toSchema(d.inputSchema) }));
  const system = `${systemPrompt(hub, opts.jobNumber)}

Right now it's ${new Date().toLocaleString("en-US", { timeZone: "America/Denver", weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })} (Denver time). "Tomorrow", "this morning" and "next week" are relative to that.

Emails you draft: write in Hunter's voice and keep them SHORT (Hunter finds long drafts wordy): a reply is usually 2-4 sentences, never more than three short paragraphs; say each thing once, answer what was asked, no recap of the job, no corporate filler ("I hope you're having a good week", "please don't hesitate to reach out"), no bullet points. Greet a person by first name ("Hi Alex,"); if you don't know a person's name, look the job's contacts up first, and if there still isn't one write "Hello," and never greet a company ("Hi State Farm,"). End with "Thanks," and nothing after it: no name and no signature, because Gmail adds Hunter's. Put real line breaks between paragraphs.

${carrierRulesNote(hub)}
${inventoryNote(hub)}

You're running on Gemini inside Keystone. Use the functions provided for anything about jobs, email, the calendar, tasks, contacts and Homebase; read before you answer, and never guess job facts. You can't run the estimating skill or open files here: for estimating, pricing or revising an estimate, tell Hunter to use the Estimator tab. Email is drafts only.`;
  // An answer to a question it asked: the earlier turns come first, so it knows what "yes, the second one" means.
  const contents: Turn[] = [...(opts.history ?? []).map((t): Turn => ({ role: t.role === "user" ? "user" : "model", parts: [{ text: t.text }] })), { role: "user", parts: [{ text: prompt }] }];
  for (let step = 0; step < (opts.maxSteps ?? 24); step++) {
    compactOlder(contents);
    // Google's models get busy in bursts: when every model says so, wait and try the step again before giving up.
    let r: Awaited<ReturnType<NonNullable<Hub["gemini"]>["generate"]>> | undefined;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await hub.gemini!.generate({ model: hub.cfg.ai.geminiModel, fallbackModels: hub.cfg.ai.geminiFallbacks, system, contents, tools: decls });
      } catch (e) {
        if (attempt >= BUSY_WAITS.length || !BUSY_RX.test((e as Error).message)) throw e;
        hub.say(`  Gemini is busy; trying again in ${Math.round(BUSY_WAITS[attempt] / 1000)}s…`);
        await new Promise((res) => setTimeout(res, BUSY_WAITS[attempt]));
      }
    }
    opts.used?.add(`Gemini (${r.model ?? hub.cfg.ai.geminiModel})`);
    contents.push(r.turn);
    if (r.text && r.calls.length) hub.say(r.text);
    if (!r.calls.length) {
      opts.onMessage?.({ type: "assistant", message: { content: [{ type: "text", text: r.text }] } } as any);
      return r.text;
    }
    opts.onMessage?.({ type: "assistant", message: { content: r.calls.map((c) => ({ type: "tool_use", name: `mcp__${SERVER}__${c.name}`, input: c.args })) } } as any);
    const replies = [];
    for (const c of r.calls) {
      hub.say(`  → ${c.name} ${short(c.args)}`);
      const d: any = defs.find((x: any) => x.name === c.name);
      let result: string;
      if (!d) result = `Error: there's no function called ${c.name}.`;
      else {
        try {
          const args = z.object(d.inputSchema).parse(c.args ?? {});
          const out = await d.handler(args, {});
          result = (out?.content ?? []).map((x: any) => x.text ?? "").join("\n");
        } catch (e) {
          result = `Error: ${(e as Error).message}`;
        }
      }
      replies.push({ functionResponse: { name: c.name, ...(c.id ? { id: c.id } : {}), response: { result: slim(result, limitsFor(c.name).max, limitsFor(c.name).str) } } });
    }
    contents.push({ role: "user", parts: replies });
  }
  throw new Error("Gemini kept going without finishing; try asking in smaller steps.");
}

/**
 * Keeps what goes to Gemini small (the free tier allows 250k input tokens a minute, and every step re-sends the
 * whole conversation): tool results lose HTML copies of emails, long text is cut, JSON is sent without padding.
 */
export const RESULT_MAX = 12_000;
/** Tools whose results are long by nature get more room (an email thread is cut into parts by the tool itself). */
const LIMITS: Record<string, { max: number; str: number }> = {
  gmail_read_thread: { max: 100_000, str: 40_000 },
  job_review: { max: 60_000, str: 10_000 },
  job_timeline: { max: 40_000, str: 8_000 },
  gmail_search: { max: 20_000, str: 2_500 },
};
export const limitsFor = (tool: string) => LIMITS[tool] ?? { max: RESULT_MAX, str: 2_500 };
/** How many entries of a list the AI gets: plain rows (jobs, tasks, events) are short, so more of them fit. */
const LIST_MAX = 40, ROWS_MAX = 150;
const notShown = (left: number, all: number) => `…${left} more not shown (${all} in all)`;
export function slim(result: string, max = RESULT_MAX, strMax = 2_500): string {
  let out = result;
  try {
    const plain = (v: unknown) => v === null || typeof v !== "object" || (Array.isArray(v) && v.length <= 5 && v.every((y) => y === null || typeof y !== "object"));
    const isRow = (x: unknown) => plain(x) || Object.values(x as object).every(plain);
    let rowsMax = ROWS_MAX;
    const room = (list: unknown[]) => (list.every(isRow) ? rowsMax : LIST_MAX);
    const walk = (x: any): any => {
      if (Array.isArray(x)) {
        const n = room(x);
        return x.length > n ? [...x.slice(0, n).map(walk), notShown(x.length - n, x.length)] : x.map(walk);
      }
      if (x && typeof x === "object") {
        const o: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(x)) if (!["html", "raw", "payload"].includes(k)) o[k] = walk(v);
        return o;
      }
      return typeof x === "string" && x.length > strMax ? `${x.slice(0, strMax)}…(cut)` : x;
    };
    const all = JSON.parse(result), small = walk(all);
    out = JSON.stringify(small);
    // A long list inside something bigger (a job's timeline) mustn't push what comes after it out of the room.
    if (!Array.isArray(all) && out.length > max) { rowsMax = LIST_MAX; out = JSON.stringify(walk(all)); }
    // A list too long for the room: drop whole entries off the end and say how many, instead of cutting mid-entry.
    if (Array.isArray(all) && out.length > max) {
      const rows = small.slice(0, Math.min(all.length, room(all))).map((x: unknown) => JSON.stringify(x));
      let n = 0, size = 60;
      while (n < rows.length && size + rows[n].length + 1 <= max) size += rows[n++].length + 1;
      if (n) out = `[${rows.slice(0, n).join(",")},${JSON.stringify(notShown(all.length - n, all.length))}]`;
    }
  } catch {
    // not JSON: keep as text
  }
  return out.length > max ? `${out.slice(0, max)}…(cut: ${out.length - max} more characters)` : out;
}

/** Results Gemini has already used (all but the latest round) shrink to a short stub on later steps. */
export function compactOlder(contents: Turn[], keep = 1500) {
  const rounds = contents.map((t, i) => (t.parts.some((p) => p.functionResponse) ? i : -1)).filter((i) => i >= 0);
  for (const i of rounds.slice(0, -1)) {
    for (const p of contents[i].parts) {
      const r = p.functionResponse?.response as { result?: string } | undefined;
      // An email being answered stays whole: the reply is written from it.
      if (p.functionResponse?.name === "gmail_read_thread") continue;
      if (r?.result && r.result.length > keep) r.result = `${r.result.slice(0, keep)}…(already read; trimmed)`;
    }
  }
}

function toSchema(shape: Record<string, z.ZodType> | undefined): Record<string, unknown> {
  const s = z.toJSONSchema(z.object(shape ?? {}), { unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

function short(x: unknown) {
  const s = JSON.stringify(x);
  return s.length > 140 ? `${s.slice(0, 140)}…` : s;
}
