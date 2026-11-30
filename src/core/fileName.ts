/**
 * A file or folder name every place Keystone keeps files will take: Windows, and Google Drive for desktop's drive
 * (which refuses more than plain Windows does). Characters Windows forbids become "_", and a name can't end in a dot
 * or a space ("...6654 S. Webster St." made the move to Drive stop) or be one of Windows' reserved device names.
 */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function safeFileName(name: string, fallback = "file", max = 180): string {
  let s = String(name ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  if (s.length > max) {
    // Keep the extension when shortening.
    const ext = s.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? "";
    s = s.slice(0, max - ext.length).trim() + ext;
  }
  s = s.replace(/[. ]+$/g, "");
  if (!s) s = fallback;
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}
