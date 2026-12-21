import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { safeFileName } from "../core/fileName.js";
import { moveFile } from "../core/moveFile.js";
import path from "node:path";
import type { Hub } from "../hub.js";
import { cidsIn, htmlToText, INLINE_IMAGE, splitAddresses } from "../connectors/gmail/mime.js";
import { GENERATED_LABEL, generatedDrafts } from "./generated.js";

/**
 * The compose box's draft, kept in Gmail the way Gmail keeps its own: the first save makes the draft, every later
 * save (the page saves a moment after typing stops, and when the box closes) updates that same draft. Nothing here
 * sends; sending is a separate step that asks first.
 */
export interface ComposeBody {
  /** Gmail's draft id, once this box has saved. */
  draftId?: string;
  /** For a draft opened from a conversation: the id of its message, to find the draft by. */
  draftMsgId?: string;
  /** The draft's Message-ID header, kept the same across saves. */
  header?: string;
  threadId?: string;
  to?: string; cc?: string; bcc?: string; subject?: string;
  /** Plain text and its formatted twin. */
  body?: string; html?: string; quoteHtml?: string;
  inReplyTo?: string; references?: string;
  /** The draft sits in a conversation with real messages (it stays there even if the one it answers has no Message-ID). */
  inThread?: boolean;
  jobNumber?: number;
  /** Files added in the box: from a job's folder, or picked from the PC (uploaded first). */
  attachments?: ({ job: number; path: string } | { upload: string } | { msg: string; id: string; name: string })[];
  /** Names of the attachments an existing draft already had that are staying on. */
  keep?: string[];
  /** Pictures shown inside the text or the quoted original (src="cid:..."): which email they're from, or a tiny one's own bytes. */
  inline?: { cid: string; mimeType: string; name: string; msg?: string; id?: string; data?: string }[];
}
export interface ComposeSaved { draftId: string; messageId: string; header: string; threadId?: string }

const split = (s: unknown) => splitAddresses(String(s ?? ""));
const safeName = (n: string) => safeFileName(path.basename(n));
const inside = (file: string, dir: string) => { const r = path.relative(dir, file); return !!r && !r.startsWith("..") && !path.isAbsolute(r); };
export const uploadsDir = (hub: Hub) => path.join(hub.cfg.stateDir, "mail-uploads");

/** A file picked from the PC lands here until the email it's on is sent. Returns what the page sends back as `upload`. */
export function keepUpload(hub: Hub, tmp: string, name: string): { upload: string; name: string } {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(uploadsDir(hub), id);
  mkdirSync(dir, { recursive: true });
  moveFile(tmp, path.join(dir, safeName(name)));
  return { upload: `${id}/${safeName(name)}`, name: safeName(name) };
}

/**
 * An attachment carried along from another email: fetched from Gmail once. Its folder goes by the attachment itself,
 * so two pictures both called image.png stay two pictures.
 */
async function fromMessage(hub: Hub, a: { msg: string; id: string; name: string }): Promise<string> {
  if (!/^[\w-]+$/.test(a.msg) || !hub.gmail.attachment) throw new Error(`Attachment not found: ${a.name}`);
  const file = path.join(uploadsDir(hub), `fw-${a.msg}`, createHash("sha1").update(a.id).digest("hex").slice(0, 10), safeName(a.name));
  if (!existsSync(file)) {
    const bytes = await hub.gmail.attachment(a.msg, a.id);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  return file;
}

/** A picture already fetched for the compose box: a draft's own goes from Gmail with each save, but still has to show. */
export function fetchedAttachment(hub: Hub, msg: string, id: string): Buffer | null {
  const dir = path.join(uploadsDir(hub), `fw-${msg}`, createHash("sha1").update(id).digest("hex").slice(0, 10));
  const name = existsSync(dir) ? readdirSync(dir)[0] : undefined;
  return name ? readFileSync(path.join(dir, name)) : null;
}

/**
 * The pictures the email's HTML shows inside its text. One from another email that can't be fetched is left out (the
 * next save tries again). The draft's own pictures are different: saving replaces the only copy, so they're all
 * fetched before the first save (one deleted and put back is still there), and a missing one stops the save.
 */
async function inlineFiles(hub: Hub, b: ComposeBody) {
  const used = cidsIn(`${b.html ?? ""} ${b.quoteHtml ?? ""}`);
  const out: { file: string; cid: string; mimeType: string }[] = [];
  for (const p of b.inline ?? []) {
    const own = !!p.msg && p.msg === b.draftMsgId;
    if ((!used.has(p.cid) && !own) || !INLINE_IMAGE.test(p.mimeType)) continue;
    try {
      let file: string;
      if (p.data !== undefined) {
        file = path.join(uploadsDir(hub), "inline", createHash("sha1").update(p.data).digest("hex").slice(0, 16), safeName(p.name));
        if (!existsSync(file)) {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, Buffer.from(p.data, "base64"));
        }
      } else file = await fromMessage(hub, { msg: String(p.msg), id: String(p.id), name: p.name });
      if (used.has(p.cid)) out.push({ file, cid: p.cid, mimeType: p.mimeType });
    } catch {
      if (!used.has(p.cid)) continue;
      if (own) throw new Error(`Couldn't keep the picture ${p.name}. Nothing was changed.`);
      hub.say(`A picture inside the email (${p.name}) couldn't be fetched from Gmail, so it isn't in this draft.`);
    }
  }
  return out;
}

export const draftFilesDir = (hub: Hub, draftId: string) => path.join(hub.cfg.stateDir, "draft-attachments", safeFileName(draftId));
/** Once a draft is sent or discarded, the copies of its attachments kept here go. */
export function forgetDraftFiles(hub: Hub, draftId: string) {
  try { rmSync(draftFilesDir(hub, draftId), { recursive: true, force: true }); } catch { /* a locked file: harmless */ }
}

/**
 * The attachments staying on a draft, as files. They're fetched from Gmail when the box opens the draft and kept for
 * the saves that follow; `.message` says which version of the draft they came from. A draft changed anywhere else
 * since then is a new version, so its attachments are fetched fresh: a replaced estimate never turns back into the
 * old one. A name taken off the draft is dropped here too.
 */
async function keptFiles(hub: Hub, draftId: string, b: ComposeBody): Promise<string[]> {
  const dir = draftFilesDir(hub, draftId);
  const mark = path.join(dir, ".message");
  const keep = b.keep ?? [];
  if (existsSync(dir)) {
    const same = !!b.draftMsgId && existsSync(mark) && readFileSync(mark, "utf8") === b.draftMsgId;
    if (!same) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    else for (const f of readdirSync(dir)) if (f !== ".message" && !keep.some((n) => safeName(n) === f)) rmSync(path.join(dir, f), { force: true });
  }
  if (!keep.length) return [];
  const missing = keep.filter((n) => !existsSync(path.join(dir, safeName(n))));
  if (missing.length && b.threadId && b.draftMsgId && hub.gmail.attachment) {
    const th = await hub.gmail.getThread(b.threadId).catch(() => null);
    // (The page can be one version behind when an answer from the last save got lost: the draft is then found by its header.)
    const m = th?.messages.find((x) => x.id === b.draftMsgId) ?? th?.messages.find((x) => !!b.header && x.messageIdHeader === b.header && x.labelIds?.includes("DRAFT"));
    for (const a of m?.attachments ?? []) {
      if (!missing.includes(a.filename)) continue;
      const bytes = await hub.gmail.attachment(m!.id, a.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, safeName(a.filename)), bytes);
    }
  }
  return keep.map((n) => { const f = path.join(dir, safeName(n)); if (!existsSync(f)) throw new Error(`Couldn't keep the attachment ${n}. Nothing was changed.`); return f; });
}

export async function composeFiles(hub: Hub, list: ComposeBody["attachments"] = []): Promise<string[]> {
  const out: string[] = [];
  for (const a of list) {
    if ("msg" in a) {
      out.push(await fromMessage(hub, a));
      continue;
    }
    const root = "upload" in a ? uploadsDir(hub) : hub.jobs.folder(a.job);
    const file = path.join(root, "upload" in a ? a.upload : a.path);
    if (!inside(file, root) || !existsSync(file)) throw new Error(`Attachment not found: ${"upload" in a ? a.upload.split("/").pop() : a.path}`);
    out.push(file);
  }
  return out;
}

export async function saveCompose(hub: Hub, b: ComposeBody): Promise<ComposeSaved> {
  let draftId = b.draftId || "";
  if (!draftId && b.draftMsgId) {
    draftId = (await hub.gmail.draftIdFor?.(b.draftMsgId)) ?? "";
    if (!draftId) throw new Error("That draft isn't in Gmail any more (sent or deleted?).");
  }
  const files = await composeFiles(hub, b.attachments);
  if (draftId) files.unshift(...(await keptFiles(hub, draftId, b)).reverse());
  const inline = await inlineFiles(hub, b);
  const gen = !!draftId && generatedDrafts(hub).some((g) => g.draftId === draftId || (!!b.header && g.messageId === b.header));
  const reply = !!(b.threadId && (b.inReplyTo || b.inThread));
  const input = {
    to: split(b.to), cc: split(b.cc), bcc: split(b.bcc), subject: String(b.subject ?? ""),
    body: String(b.body ?? "") || (b.html ? htmlToText(b.html) : ""),
    html: b.html, quoteHtml: b.quoteHtml || undefined,
    attachments: [...new Set(files)],
    ...(inline.length ? { inline } : {}),
    threadId: reply ? b.threadId : undefined, inReplyTo: reply ? b.inReplyTo || undefined : undefined, references: reply ? b.references || undefined : undefined,
    labels: gen ? [GENERATED_LABEL] : undefined,
  };
  if (draftId) {
    if (!hub.gmail.updateDraft) throw new Error("This Gmail connection can't edit drafts.");
    const r = await hub.gmail.updateDraft(draftId, input, b.header);
    // The kept copies now belong to the version just saved.
    // (A locked file is no reason to say the save failed: without the note they're just fetched again next time.)
    try { if (existsSync(draftFilesDir(hub, draftId))) writeFileSync(path.join(draftFilesDir(hub, draftId), ".message"), r.messageId || b.draftMsgId || draftId); } catch { /* fetched again */ }
    return { draftId, messageId: r.messageId || b.draftMsgId || draftId, header: b.header ?? "", threadId: b.threadId };
  }
  const ref = await hub.gmail.createDraft(input);
  return { draftId: ref.id, messageId: ref.gmailId ?? ref.id, header: ref.messageId, threadId: ref.threadId ?? b.threadId };
}

export async function discardCompose(hub: Hub, b: { draftId?: string; draftMsgId?: string }): Promise<boolean> {
  const id = b.draftId || (b.draftMsgId ? await hub.gmail.draftIdFor?.(b.draftMsgId).catch(() => null) : null);
  if (!id || !hub.gmail.deleteDraft) return false;
  await hub.gmail.deleteDraft(id);
  forgetDraftFiles(hub, id);
  return true;
}
