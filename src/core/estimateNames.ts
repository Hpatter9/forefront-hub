import path from "node:path";

/**
 * What an estimate file is, by the names the estimating skill gives them: "<Last> - Reconstruction Estimate.pdf" and
 * friends (the customer's documents), the carrier's own copy ("<Last> - For Insurance - Itemized Estimate.pdf"), a
 * supplement ("<Last> - Supplement Request 1.pdf", with supplement.json behind it) and the PM's hand-off
 * ("<Last> - Production Handoff.txt"). Only the first group is the estimate the customer signs off on.
 */
const base = (f: string) => path.basename(f.replace(/\\/g, "/"));
const ESTIMATE_DOC = / - (Reconstruction Estimate|Reconstruction Agreement|Xactimate Estimate|Itemized Estimate)\.pdf$/i;
const FOR_INSURANCE = / - (?:for (?:the )?(?:insurance|carrier|adjuster)|(?:insurance|carrier|adjuster)(?:'s)? (?:version|copy))\b/i;

/** The copy made for the carrier: never the customer's version, and never the job's amount. */
export const isForInsurance = (f: string) => FOR_INSURANCE.test(base(f));
/** One of the skill's estimate documents, whoever it's for. */
export const isEstimateDoc = (f: string) => ESTIMATE_DOC.test(base(f));
/** One of the skill's estimate documents in the customer's own version. */
export const isCustomerDoc = (f: string) => isEstimateDoc(f) && !isForInsurance(f);

/** "<Last> - Supplement Request 2.pdf" (or a dated second copy of it). */
export const isSupplementRequest = (f: string) => / - Supplement Request \d+\b[^/]*\.pdf$/i.test(base(f));
/** The newest supplement: the highest number, and of two copies the first in the list given (newest first). */
export function latestSupplement(files: string[]): string | undefined {
  const no = (f: string) => Number(base(f).match(/ - Supplement Request (\d+)/i)?.[1] ?? 0);
  return files.filter(isSupplementRequest).reduce<string | undefined>((best, f) => (best && no(best) >= no(f) ? best : f), undefined);
}
export const isSupplementFile = (f: string) => isSupplementRequest(f) || /^supplement\.json$/i.test(base(f));

/** The production hand-off for the PM: a job document, not an estimate. */
export const isProductionHandoff = (f: string) => / - Production Hand-?off\b[^/]*\.(txt|md|pdf)$/i.test(base(f));
