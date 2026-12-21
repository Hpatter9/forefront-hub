import { readFileSync } from "node:fs";
import path from "node:path";
import type { DraftInput } from "./types.js";

const MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".esx": "application/octet-stream",
  ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".csv": "text/csv",
};

export function encodeHeader(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain paragraphs -> the same simple HTML Gmail writes, so the draft looks hand-typed. */
export function bodyHtml(body: string, signatureHtml = ""): string {
  const paras = body.trim().split(/\n\s*\n/).map((p) => `<div>${escapeHtml(p.trim()).replace(/\n/g, "<br>")}</div>`);
  const sig = signatureHtml ? `<br><div>-- </div><div class="gmail_signature">${signatureHtml}</div>` : "";
  return `<div dir="ltr">${paras.join("<div><br></div>")}${sig}</div>`;
}

/** Takes out anything in HTML that could run or load code: what the compose box sends is formatting only. */
export function cleanHtml(html: string): string {
  return html
    .replace(/<(script|style|iframe|object|embed|form|link|meta)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(script|style|iframe|object|embed|form|link|meta|base)\b[^>]*>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["']?)\s*javascript:[^"'\s>]*\2/gi, '$1="#"');
}

/** The HTML that goes out: the typed (or formatted) body, the signature, then the quoted original, as Gmail lays it out. */
export function messageHtml(d: Pick<DraftInput, "body" | "html" | "quoteHtml">, signatureHtml = ""): string {
  if (d.html === undefined && !d.quoteHtml) return bodyHtml(d.body, signatureHtml);
  const sig = signatureHtml ? `<br><div>-- </div><div class="gmail_signature">${signatureHtml}</div>` : "";
  const main = d.html !== undefined ? cleanHtml(d.html) : bodyHtml(d.body).replace(/^<div dir="ltr">|<\/div>$/g, "");
  return `<div dir="ltr">${main}${sig}</div>${d.quoteHtml ? `<br>${cleanHtml(d.quoteHtml)}` : ""}`;
}

/** The plain-text twin of messageHtml. */
export function messageText(d: Pick<DraftInput, "body" | "html" | "quoteHtml">, signatureHtml = ""): string {
  const main = d.body.trim() || (d.html ? htmlToText(d.html) : "");
  // A reply's original is quoted with ">"; a forwarded message goes along as it was.
  const q = d.quoteHtml ? htmlToText(d.quoteHtml) : "";
  const quote = !q ? "" : "\n\n" + (/^-{5,} Forwarded message/.test(q) ? q : q.split("\n").map((l) => `> ${l}`).join("\n"));
  return main + (signatureHtml ? `\n\n-- \n${htmlToText(signatureHtml)}` : "") + quote;
}

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", bull: "\u2022", middot: "\u00b7", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", deg: "\u00b0", frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", times: "\u00d7" };
/** Turns HTML character codes back into the characters ("don&#39;t" -> "don't", "&amp;" -> "&"). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (all, code: string) => {
    if (code[0] === "#") {
      const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return NAMED[code.toLowerCase()] ?? all;
  });
}

export function htmlToText(html: string): string {
  return decodeEntities(html
    // Style code, scripts and comments are never something the sender wrote.
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|tr|li|blockquote|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function wrap76(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/** References for a reply: the earlier chain, ending with the message being answered (each id once). */
export function replyRefs(references: string | undefined, inReplyTo: string): string {
  const ids = `${references ?? ""} ${inReplyTo}`.match(/<[^<>\s]+>/g) ?? [inReplyTo];
  return [...new Set(ids)].slice(-20).join(" ");
}

/** An email address, with the characters real ones use (pat.o'brien@...). It never starts with a quote mark ('a@b.com' in quotes). */
const ADDRESS = /[\w+][\w.!#$%&'*+/=?^`{|}~-]*@[\w.-]+/;

/** The address in "Name <a@b.com>" (the one in the brackets when there are any), lowercased; "" when there's none. */
export function emailOf(s: string): string {
  return (s.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/)?.[1] ?? "").match(ADDRESS)?.[0]?.toLowerCase() ?? s.match(ADDRESS)?.[0]?.toLowerCase() ?? "";
}

/** A To / Cc line as separate entries: commas inside quotes ("Smith, John" <j@x.com>) or brackets don't split. */
export function splitAddresses(line: string): string[] {
  return (line.match(/(?:"[^"]*"|<[^>]*>|[^,;])+/g) ?? []).map((x) => x.trim()).filter(Boolean);
}

/** The names, each different: a second "image.png" becomes "image (2).png". */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((n) => {
    const ext = n.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? "";
    let out = n;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = `${n.slice(0, n.length - ext.length)} (${i})${ext}`;
    used.add(out.toLowerCase());
    return out;
  });
}

/** Pictures an email shows inside its text; only these kinds (an SVG can carry scripts). */
export const INLINE_IMAGE = /^image\/(png|jpe?g|gif|webp|bmp)$/i;
/** The Content-IDs an email's HTML points at (src="cid:..."). */
export function cidsIn(html: string): Set<string> {
  return new Set([...html.matchAll(/\bcid:([^"'\s>)]+)/gi)].map((m) => { try { return decodeURIComponent(decodeEntities(m[1])); } catch { return m[1]; } }));
}

/**
 * A list of addresses as a header Gmail accepts. Each entry may be "Name <a@b.com>", a bare address, or something
 * messier from a job file ("Smith, John <j@x.com>", "a@x.com; b@y.com", a name with quotes or accents): every real
 * address in it is kept, the name is quoted (and encoded when it isn't plain ASCII), and entries with no address
 * are dropped instead of breaking the whole draft ("Invalid To header").
 */
export function addressList(list: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const emails = String(entry ?? "").match(/[A-Za-z0-9_+][A-Za-z0-9._%+'-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    // A display name only when the entry is one address with a name in front of it ("Name <a@b.com>").
    const named = emails.length === 1 ? String(entry).match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/) : null;
    const name = (named?.[1] ?? "").replace(/["\\\r\n]/g, "").trim();
    for (const e of emails) {
      const key = e.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!name || name.toLowerCase() === key) { out.push(e); continue; }
      out.push(/^[\x20-\x7e]*$/.test(name) ? `"${name}" <${e}>` : `${encodeHeader(name)} <${e}>`);
    }
  }
  return out.join(", ");
}

/** A complete RFC 822 message (multipart/mixed: text + HTML alternative, then attachments). */
export function buildMime(d: DraftInput & { from: string; messageId: string; signatureHtml?: string }): string {
  const boundary = `mixed_${Math.random().toString(36).slice(2)}`;
  const alt = `alt_${Math.random().toString(36).slice(2)}`;
  const text = messageText(d, d.signatureHtml);
  const html = messageHtml(d, d.signatureHtml);
  // Pictures the HTML shows inside the text go in beside it (multipart/related), each under its Content-ID.
  const used = cidsIn(html);
  const pics = (d.inline ?? []).filter((p, i, all) => used.has(p.cid) && INLINE_IMAGE.test(p.mimeType) && !/[<>\s"]/.test(p.cid) && all.findIndex((x) => x.cid === p.cid) === i);
  const rel = `rel_${Math.random().toString(36).slice(2)}`;
  const headers = [
    `From: ${d.from}`,
    addressList(d.to) ? `To: ${addressList(d.to)}` : "",
    d.cc?.length && addressList(d.cc) ? `Cc: ${addressList(d.cc)}` : "",
    d.bcc.length && addressList(d.bcc) ? `Bcc: ${addressList(d.bcc)}` : "",
    `Subject: ${encodeHeader(d.subject)}`,
    `Message-ID: ${d.messageId}`,
    d.inReplyTo ? `In-Reply-To: ${d.inReplyTo}\r\nReferences: ${replyRefs(d.references, d.inReplyTo)}` : "",
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter(Boolean);

  const parts = [
    `--${boundary}`,
    ...(pics.length ? [`Content-Type: multipart/related; boundary="${rel}"`, "", `--${rel}`] : []),
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(text, "utf8").toString("base64")),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(Buffer.from(html, "utf8").toString("base64")),
    `--${alt}--`,
  ];
  for (const p of pics) {
    const name = encodeHeader(path.basename(p.file));
    parts.push(`--${rel}`, `Content-Type: ${p.mimeType}; name="${name}"`, `Content-Disposition: inline; filename="${name}"`, `Content-ID: <${p.cid}>`, "Content-Transfer-Encoding: base64", "", wrap76(readFileSync(p.file).toString("base64")));
  }
  if (pics.length) parts.push(`--${rel}--`);
  for (const file of d.attachments) {
    const name = path.basename(file);
    const type = MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    parts.push(
      `--${boundary}`,
      `Content-Type: ${type}; name="${encodeHeader(name)}"`,
      `Content-Disposition: attachment; filename="${encodeHeader(name)}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrap76(readFileSync(file).toString("base64")),
    );
  }
  parts.push(`--${boundary}--`, "");
  return [...headers, "", ...parts].join("\r\n");
}

export function newMessageId(domain = "forefrontteam.com"): string {
  return `<hub-${crypto.randomUUID()}@${domain}>`;
}
