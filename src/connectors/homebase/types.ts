/**
 * Homebase (https://homebase.forefrontteam.com), Forefront's system of record. Everything else in Keystone talks to
 * Homebase only through this interface, so the browser-driven version can be swapped for an API version
 * (HOMEBASE_DRIVER=api) without touching anything else. See docs/homebase-api.md.
 */
export interface JobSummary {
  id: string; // /projects/<uuid>
  jobNumber: number;
  name: string;
  address: string;
  stage: string;
  stageSince?: string; // ISO date the job entered its stage
  lastActivityAt?: string;
  url: string;
  people?: { estimator?: string; projectManager?: string; owner?: string };
  proposalAmount?: number;
}

export interface Contact {
  role: "customer" | "adjuster" | "other";
  name: string;
  email: string;
  phone: string;
  /** Extra detail when the driver has it (for the contacts list). */
  id?: string;
  title?: string;
  company?: string;
  /** The Homebase account (company) the contact belongs to. */
  accountId?: string;
  roles?: string[];
}

/** The account a job is for, when it's a company: a property manager, HOA, landlord... */
export interface JobAccount {
  id?: string;
  name: string;
  subtype?: string;
  /** A property-management company or HOA: it, not the occupant, is the customer. */
  propertyManager: boolean;
  billingEmail?: string;
  phone?: string;
}

export interface JobDetail extends JobSummary {
  contacts: Contact[];
  /** Who the job is for, when Homebase has it as an account (drivers that can). */
  account?: JobAccount;
  carrier: string;
  claimNumber: string;
  proposalAmount?: number;
  proposalSubmittedAt?: string;
  contractAmount?: number;
  intakeEmail: string;
  dateOfLoss?: string;
  /** The CompanyCam link on the job, when Homebase has one. */
  picturesLink?: string;
  /** How to get in (the job page's Property & access fields), when the driver has them. */
  access?: JobAccess;
  /** Whether the agreement is signed and the deposit paid, as far as the job read shows (drivers that can). */
  contract?: ContractState;
  notes: { at: string; body: string }[];
  /** The Notes tab as Homebase has it: newest first, replies under each note (drivers that can). */
  noteFeed?: HbNote[];
  /** The job page as text, for the agent to read anything the parser missed. */
  text?: string;
}

export interface ContractState {
  signedAt?: string;
  depositPaid?: boolean;
  depositPaidAt?: string;
  /** The fields it was read from ("money.depositPaidOn=2026-11-30"), so a wrong guess can be seen and fixed. */
  fields: string[];
}

export interface JobAccess { lockboxCode?: string; gateCode?: string; accessNotes?: string; alarm?: string; parking?: string; pets?: string }

/** One post on a job's Notes tab: Forefront's internal conversation about the job. */
export interface HbNote {
  id: string;
  body: string;
  /** As Homebase stamps it: "Recon Desk — Shannon Hoag", or just the person's name. */
  author: string;
  authorId: string | null;
  postedAt: string;
  replies: HbNote[];
}

/** "Recon Desk — Shannon Hoag" -> { person: "Shannon Hoag", via: "Recon Desk" }. */
export function noteAuthor(author: string): { person: string; via: string } {
  const m = (author || "").split(/\s+[—–-]\s+/);
  return m.length > 1 ? { person: m.slice(1).join(" — ").trim(), via: m[0].trim() } : { person: (author || "").trim(), via: "" };
}

/** A person in Homebase's contacts. */
/** An entry on a recon job's "Proposal Submitted Notes" card (Homebase's hold-notes): what is holding the proposal up. */
export interface HoldNote {
  id: string;
  body: string;
  /** The stage the job was at when it was written. */
  stage: string;
  author: string;
  createdAt: string;
}

export interface HbPerson {
  id: string;
  name: string;
  title?: string;
  email?: string;
  phones: { number: string; label?: string }[];
  company?: string;
}

export interface HomebaseClient {
  readonly kind: "mock" | "browser" | "api";
  /** `mine`: only jobs where this person is the estimator, PM or owner. `details`: fill in days in stage (slower). */
  listJobs(filter?: { openOnly?: boolean; mine?: string; details?: boolean }): Promise<JobSummary[]>;
  getJob(jobNumber: number): Promise<JobDetail>;
  /**
   * Proposal amount AND submitted date, always together: Homebase's Day 2/5/10/21 follow-ups key off the date.
   * The real API stamps the date itself (the day of the write), so `submittedAt` is only honoured by drivers that can.
   */
  setProposal(jobNumber: number, p: { amount: number; submittedAt: string }): Promise<void>;
  setContractAmount(jobNumber: number, amount: number): Promise<void>;
  /** `fromStage`: the stage you read; the API refuses the move if the job has moved since. */
  setStage(jobNumber: number, stage: string, fromStage?: string, extra?: { lossReason?: string; lossReasonOther?: string }): Promise<void>;
  /** A call goes in the job's Activity log (first line = subject), a note on its Notes feed. */
  addNote(jobNumber: number, note: { kind: "note" | "call"; body: string; who?: string; direction?: "Inbound" | "Outbound" }): Promise<void>;
  /** The job's Notes tab with replies, newest first. */
  noteFeed?(jobNumber: number): Promise<HbNote[]>;
  /** Answers one note on the Notes tab (one level deep, like Homebase). "@First Last" in the body mentions someone. */
  replyNote?(jobNumber: number, noteId: string, body: string): Promise<void>;
  /** Emails Homebase filed on the job (via the office+<job#> BCC), newest first. Not every driver has it. */
  emails?(jobNumber: number): Promise<FiledEmail[]>;
  /** The job's Activity log (calls, emails, meetings), newest first. Not every driver has it. */
  activity?(jobNumber: number): Promise<ActivityRow[]>;
  /** The job's Documents tab, newest first. */
  documents?(jobNumber: number): Promise<HomebaseDocument[]>;
  /** Saves one document's bytes to `dest`. */
  downloadDocument?(doc: HomebaseDocument, dest: string): Promise<void>;
  /** Adds a file to the job's Documents tab. */
  uploadDocument?(jobNumber: number, file: string, o: { kind: DocumentKind; title?: string; version?: number }): Promise<HomebaseDocument>;

  // ---- editing the job like its Homebase page (drivers that can)
  /** The whole job record as Homebase answers it, for the field editor. */
  rawJob?(jobNumber: number): Promise<Record<string, any>>;
  /** Writes job fields; one result per field (a refused field doesn't stop the others). */
  updateFields?(jobNumber: number, changes: Record<string, unknown>): Promise<Record<string, FieldResult>>;
  createContact?(jobNumber: number, c: { first: string; last: string; email?: string; phone?: string; title?: string }): Promise<{ id: string; adopted?: boolean; ignored?: Record<string, unknown> }>;
  updateContact?(contactId: string, c: { first?: string; last?: string; email?: string; phone?: string; mobile?: string; title?: string }): Promise<Record<string, FieldResult>>;
  /** Homebase's people search: name, email or the last 7 digits of a phone (3+ characters, up to 8 rows). */
  searchContacts?(q: string): Promise<HbPerson[]>;
  searchAccounts?(q: string, kind?: string): Promise<{ id: string; name: string; kind: string }[]>;
  vocabulary?(): Promise<Record<string, any>>;
  // ---- the Proposal Submitted Notes card on a recon job's Dashboard (not job notes: no bell, no mail)
  /** Every entry, newest first. */
  holdNotes?(jobNumber: number): Promise<HoldNote[]>;
  /** Adds an entry (only on a Reconstruction job at Proposal Submitted; Homebase stamps the author and time). */
  addHoldNote?(jobNumber: number, body: string): Promise<HoldNote>;
  /** Homebase's own API reference (GET /docs), as text: for finding where a field lives. */
  apiDocs?(): Promise<string>;
  /** A read-only look at an API path (GET only), for working out where something lives: the status and the JSON. */
  peek?(path: string): Promise<{ status: number; json: unknown }>;
  /** Which jobs an email is probably about, from its addresses, job numbers, streets and claim numbers. */
  suggestJobs?(clues: { addresses?: string[]; numbers?: string[]; streets?: string[]; claims?: string[] }): Promise<JobSummary[]>;
  close?(): Promise<void>;
}

export interface FiledEmail {
  id: string;
  direction: "in" | "out";
  from: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  sentAt: string;
  subject: string;
  preview?: string;
  attachmentCount?: number;
}

export interface FieldResult {
  ok: boolean;
  changed?: boolean;
  code?: string;
  message?: string;
}

export type DocumentKind = "estimate" | "invoice" | "scope" | "contract" | "photo" | "report" | "other";

export interface HomebaseDocument {
  id: string;
  kind: DocumentKind | "email";
  title: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  /** Content hash: how Keystone tells which files are already on both sides. */
  sha256: string;
  source: "homebase" | "archive";
  createdAt: string;
  createdBy?: string;
  download: string;
}

export interface ActivityRow {
  id: string;
  type: string;
  direction?: string | null;
  on: string;
  who?: string | null;
  subject: string;
  details?: string | null;
  owner?: string | null;
}

/** BCC this and Homebase files the email to the job. */
export function intakeAddress(jobNumber: number): string {
  return `office+${jobNumber}@forefrontteam.com`;
}
