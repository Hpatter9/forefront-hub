import { copyFileSync, renameSync, unlinkSync } from "node:fs";

/** Moves a file, also from one drive to another (the C: temp folder to Google Drive's G:), where a plain rename fails. */
export function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to);
    try { unlinkSync(from); } catch { /* a leftover temp file does no harm */ }
  }
}
