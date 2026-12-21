import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { MailClient } from "../gmail/types.js";

/**
 * DocuSketch has no public API. What it does give us:
 *  - a "Sketch request for the project <id> delivered" email from help@docusketch.com, naming the project
 *    ("MAugustine - 1071 Acapulco Ct - Colorado Springs - Recon") but with no attachment, only a portal link;
 *  - ESX downloads from the portal named after the project id ("5625744v2.ESX").
 * So: find the delivery email for the job to learn the project id, then pick the ESX up from the job's sketch/
 * folder or your Downloads folder by that id. Downloading from the portal itself can come later (browser).
 */
export interface SketchDelivery {
  projectId: string;
  projectName: string;
  deliveredAt: string;
  threadId: string;
  portalUrl: string;
}

export interface SketchSource {
  findDelivery(job: { name: string; address: string }): Promise<SketchDelivery | null>;
  /** The name a delivered project goes by ("BSmith - 88 Oak St - Denver - Recon"); "" when its email isn't found. */
  projectName?(projectId: string): Promise<string>;
  /** Copies the newest ESX for the project into sketchDir (unless one is already there) and returns its path. */
  fetchEsx(opts: { projectId?: string; sketchDir: string }): Promise<string | null>;
}

const SUBJECT_RE = /Sketch request for the project (\d+) delivered/i;

export function parseDeliverySubject(subject: string): string | null {
  return subject.match(SUBJECT_RE)?.[1] ?? null;
}

const nameIn = (body: string) => body.match(/Project name\s*\n\s*([^\n]+)/i)?.[1]?.trim() ?? "";

/** Whether a DocuSketch project's name carries the job's house number. */
export function atAddress(projectName: string, address: string): boolean {
  const house = address.trim().match(/^\d+/)?.[0];
  return !!house && new RegExp(`(^|\\D)${house}(\\D|$)`).test(projectName);
}

export class DocuSketch implements SketchSource {
  constructor(private mail: MailClient, private downloadsDir: string) {}

  async findDelivery(job: { name: string; address: string }): Promise<SketchDelivery | null> {
    const street = job.address.split(",")[0].trim();
    const terms = [street && `"${street}"`, job.name].filter(Boolean);
    const looked = new Set<string>();
    for (const t of terms) {
      for (const hit of await this.mail.search(`from:help@docusketch.com subject:delivered ${t}`, 5)) {
        const projectId = parseDeliverySubject(hit.subject);
        if (!projectId || looked.has(hit.id)) continue;
        looked.add(hit.id);
        const projectName = nameIn((await this.mail.getThread(hit.id)).messages[0]?.body ?? "");
        // Two customers can share a last name: only a project at this job's house number is this job's. (An email whose
        // project name can't be read still counts when it was found by the whole street address.)
        if (!atAddress(projectName, job.address) && !(!projectName && t !== job.name && /^\d+\s/.test(street))) continue;
        return { projectId, projectName, deliveredAt: hit.date, threadId: hit.id, portalUrl: "https://app.docusketch.com/portal-cc/projects" };
      }
    }
    return null;
  }

  async projectName(projectId: string): Promise<string> {
    const hit = (await this.mail.search(`from:help@docusketch.com subject:delivered ${projectId}`, 5)).find((h) => parseDeliverySubject(h.subject) === projectId);
    return hit ? nameIn((await this.mail.getThread(hit.id)).messages[0]?.body ?? "") : "";
  }

  async fetchEsx({ projectId, sketchDir }: { projectId?: string; sketchDir: string }): Promise<string | null> {
    const inJob = esxFiles(sketchDir).find((f) => !projectId || path.basename(f).startsWith(projectId));
    if (inJob) return inJob;
    if (!projectId) return esxFiles(sketchDir)[0] ?? null;
    const dl = esxFiles(this.downloadsDir).find((f) => path.basename(f).startsWith(projectId));
    if (!dl) return null;
    mkdirSync(sketchDir, { recursive: true });
    const dest = path.join(sketchDir, path.basename(dl));
    copyFileSync(dl, dest);
    return dest;
  }
}

function esxFiles(dir: string): string[] {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.esx$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}
