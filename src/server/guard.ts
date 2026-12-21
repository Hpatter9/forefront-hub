import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import os from "node:os";

/**
 * Keystone answers only its own page and programs on this computer. A web page open in the same browser can also reach
 * 127.0.0.1, so a request is refused when it came to another name (a site pointing its own address at this PC) or when
 * the browser says another website sent it. The Claude app's helper and scripts send neither header and pass.
 * Returns why it's refused, or null.
 */
export function refused(req: Pick<IncomingMessage, "method" | "headers" | "url">, listen: { host: string; port: number }): string | null {
  const host = String(req.headers.host ?? "").toLowerCase();
  const m = host.match(/^(\[[0-9a-f:.]+\]|[^:]*)(?::(\d+))?$/);
  const name = (m?.[1] ?? "").replace(/^\[|\]$/g, "");
  if (!m || Number(m[2] ?? 80) !== listen.port || !ownName(name, listen.host.toLowerCase())) return "Open Keystone at its own address on this computer.";
  const no = "Another website can't use Keystone.";
  // Opening Keystone's front page from a link or a sign-in page (Spotify) is fine: it only shows the page.
  const opening = (req.method === "GET" || req.method === "HEAD") && /^\/(index\.html)?(\?|$)/.test(req.url ?? "") && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
  const origin = req.headers.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== `http://${host}`) return no;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none" && !opening) return no;
  return null;
}

/** This computer's own names; with HUB_HOST set on purpose to the network, its network addresses too. */
function ownName(name: string, listenHost: string): boolean {
  if (["127.0.0.1", "localhost", "::1"].includes(name)) return true;
  if (["", "127.0.0.1", "localhost", "::1"].includes(listenHost)) return false;
  if (name === listenHost) return true;
  if (listenHost !== "0.0.0.0" && listenHost !== "::") return false;
  return (isIP(name) > 0 && Object.values(os.networkInterfaces()).flat().some((a) => a?.address === name)) || name === os.hostname().toLowerCase();
}
