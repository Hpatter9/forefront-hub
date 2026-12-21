import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** What Keystone shows in the browser itself. Anything else, web pages and SVGs above all, is only ever saved. */
const SHOWN: Record<string, string> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".csv": "text/plain; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".aac": "audio/aac", ".ogg": "audio/ogg", ".mp4": "video/mp4",
};
/** A name with no ending Keystone knows ("Estimate 3.2.26" in Homebase): what Homebase says it is, for the safe kinds. */
const BY_TYPE = new Set(["application/pdf", "image/jpeg", "image/png", "image/gif", "image/webp"]);

const PAGE = /^\.(x?html?|svgz?|xml|xsl|mht(ml)?|js)$/;

export function fileHeaders(name: string, mimeType = ""): Record<string, string> {
  const ext = path.extname(name).toLowerCase();
  const type = SHOWN[ext] ?? (!PAGE.test(ext) && BY_TYPE.has(mimeType) ? mimeType : "");
  // A header only takes plain letters: those for old programs, the real name (long dashes, curly quotes) beside it.
  const plain = name.normalize("NFKD").replace(/[‘’]/g, "'").replace(/[–—]/g, "-").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]|["\\%]/g, "_");
  // (toWellFormed: half an emoji would make encodeURIComponent throw.)
  const full = encodeURIComponent(name.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "_")).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    "Content-Type": type || "application/octet-stream",
    "Content-Disposition": `${type ? "inline" : "attachment"}; filename="${plain}"; filename*=UTF-8''${full}`,
    "X-Content-Type-Options": "nosniff",
    // (Chrome won't show a PDF in a sandbox; a PDF can't run anything as Keystone anyway.)
    ...(type === "application/pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
  };
}

/** Sends a file (or bytes already in hand) without ever taking Keystone down when it can't be read. */
export async function sendFile(res: ServerResponse, from: string | Buffer, name: string, o: { mimeType?: string; headers?: Record<string, string> } = {}): Promise<void> {
  let size: number;
  if (typeof from === "string") {
    const s = await stat(from).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; });
    if (!s?.isFile()) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ error: "That file isn't there." }));
    }
    size = s.size;
  } else size = from.length;
  const body = typeof from === "string" ? createReadStream(from) : Readable.from([from]);
  if (typeof from === "string") await new Promise<void>((ok, fail) => body.once("open", () => ok()).once("error", fail)); // locked: a plain error, not half a file
  res.writeHead(200, { ...fileHeaders(name, o.mimeType), "Content-Length": String(size), ...o.headers });
  try {
    await pipeline(body, res);
  } catch (e) {
    // The page went away, or Drive stopped partway: this file only.
    if ((e as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") console.error(`sending ${name}:`, e);
    res.destroy();
  }
}
