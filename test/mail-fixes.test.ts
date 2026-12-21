import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GoogleGmail } from "../src/connectors/gmail/google.js";
import { addressList, buildMime, emailOf, htmlToText, splitAddresses, uniqueNames } from "../src/connectors/gmail/mime.js";
import { composeFiles, discardCompose, draftFilesDir, fetchedAttachment, saveCompose } from "../src/workflows/compose.js";
import { jobConversation, threadForAi } from "../src/workflows/conversation.js";
import { templateDraft } from "../src/workflows/emailTemplates.js";
import { createGeneratedDraft, generatedDrafts, openGeneratedDrafts } from "../src/workflows/generated.js";
import { autoFile, dismissUnfiled, fileMessage, inboxState, matchJob } from "../src/workflows/inbox.js";
import { allSigns, belongsToJob, jobOfMail } from "../src/workflows/jobMail.js";
import { checkReplies, justThanks, replyKey } from "../src/workflows/replyCheck.js";
import { testHub } from "./helpers.js";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const leaf = (mimeType: string, o: { text?: string; file?: string; id?: string; headers?: Record<string, string> } = {}) => ({ mimeType, filename: o.file ?? "", headers: Object.entries(o.headers ?? {}).map(([name, value]) => ({ name, value })), body: { ...(o.text !== undefined ? { data: b64(o.text) } : {}), ...(o.id ? { attachmentId: o.id } : {}), size: 10 } });
const multi = (kind: string, ...parts: any[]) => ({ mimeType: `multipart/${kind}`, filename: "", headers: [], body: { size: 0 }, parts });

/** A real GoogleGmail on made-up threads: nothing leaves the test. */
function gmailWith(threads: Record<string, any[]>) {
  const g = new GoogleGmail({ address: "hunter@forefrontteam.com" } as any);
  (g as any).signature = { html: "", from: "Hunter <hunter@forefrontteam.com>" };
  const users: any = { threads: { list: async () => ({ data: { threads: Object.keys(threads).map((id) => ({ id })) } }), get: async ({ id }: any) => ({ data: { messages: threads[id] } }) } };
  (g as any).api = { users };
  return { g, users };
}
const gmsg = (id: string, h: Record<string, string>, payload: any = {}, labelIds: string[] = ["INBOX"], snippet = "") => ({ id, internalDate: String(Date.parse("2026-12-10T10:00:00Z")), labelIds, snippet, payload: { mimeType: "text/plain", filename: "", body: {}, ...payload, headers: [...Object.entries(h).map(([name, value]) => ({ name, value })), ...(payload.headers ?? [])] } });
const read = async (payload: any, h: Record<string, string> = { From: "Pat <pat@example.com>", To: "hunter@forefrontteam.com" }) => (await gmailWith({ t: [gmsg("m1", h, payload)] }).g.getThread("t")).messages[0];

describe("reading an email", () => {
  it("shows all the text of an iPhone email written around a photo", async () => {
    const m = await read(multi("alternative", leaf("text/plain", { text: "Here is the kitchen:\n\nPlease also add the hallway." }), multi("mixed", leaf("text/html", { text: "<div>Here is the kitchen:</div>" }), leaf("image/jpeg", { file: "IMG_1.jpeg", id: "a1" }), leaf("text/html", { text: "<div>Please also add the hallway.</div>" }))));
    expect(m.html).toContain("Here is the kitchen");
    expect(m.html).toContain("Please also add the hallway");
    expect(m.body).toBe("Here is the kitchen:\n\nPlease also add the hallway.");
    const plain = await read(multi("mixed", leaf("text/plain", { text: "Kitchen\n" }), leaf("image/jpeg", { file: "IMG_1.jpeg", id: "a1" }), leaf("text/plain", { text: "Call me before Friday" })));
    expect(plain.body).toBe("Kitchen\n\nCall me before Friday");
    expect(plain.html).toBeUndefined();
  });

  it("takes one version of an alternative, and no text from a forwarded email or a text file attached to it", async () => {
    const m = await read(multi("mixed", multi("alternative", leaf("text/plain", { text: "Hi" }), leaf("text/html", { text: "<p>Hi</p>" })), leaf("text/plain", { text: "file text", file: "notes.txt", id: "a1" }), { mimeType: "message/rfc822", filename: "old.eml", headers: [], body: { attachmentId: "a2" }, parts: [leaf("text/plain", { text: "an old email" })] }));
    expect(m.body).toBe("Hi");
    expect(m.html).toBe("<p>Hi</p>");
    expect(m.attachments.map((a) => a.filename)).toEqual(["notes.txt", "old.eml"]);
  });

  it("keeps names with commas whole, and the sender's Reply-To", async () => {
    const m = await read(leaf("text/plain", { text: "x" }), { From: "Claims <no-reply@claims.example>", "Reply-To": "Pat O'Brien <pat.o'brien@claims.example>", To: '"Smith, John" <john@c.example>, hunter@forefrontteam.com', Cc: "a@b.example" });
    expect(m.to).toEqual(['"Smith, John" <john@c.example>', "hunter@forefrontteam.com"]);
    expect(m.replyTo).toBe("Pat O'Brien <pat.o'brien@claims.example>");
    expect(threadForAi({ id: "t", messages: [m] }).messages![0]).toMatchObject({ replyTo: m.replyTo });
    expect((await read(leaf("text/plain", { text: "x" }), { From: "Pat <pat@example.com>", "Reply-To": "pat@example.com" })).replyTo).toBeUndefined();
  });

  it("leaves style code and comments out of the text of an HTML-only email", async () => {
    expect((await read(leaf("text/html", { text: "<html><head><title>T</title><style>p.Mso{margin:0}</style></head><body><!-- x > y --><p>Please call me</p><script>go()</script></body></html>" }))).body).toBe("Please call me");
    expect(htmlToText("<header>Hi</header>")).toBe("Hi");
  });

  it("numbers attachments with the same name, and lists the pictures shown inside the text", async () => {
    const m = await read(multi("related", leaf("text/html", { text: '<img src="cid:x1@a"><img src="cid:x2">' }), leaf("image/png", { file: "image.png", id: "a1", headers: { "Content-ID": "<x1@a>" } }), leaf("image/png", { file: "image.png", id: "a2" }), leaf("image/gif", { text: "GIF", headers: { "Content-Id": "<x2>" } }), leaf("image/svg+xml", { id: "a3", headers: { "Content-ID": "<x3>" } })));
    expect(m.attachments.map((a) => [a.id, a.filename])).toEqual([["a1", "image.png"], ["a2", "image (2).png"]]);
    expect(m.inline).toEqual([{ cid: "x1@a", mimeType: "image/png", name: "image.png", id: "a1" }, { cid: "x2", mimeType: "image/gif", name: "picture.gif", data: Buffer.from("GIF").toString("base64") }]);
    expect(uniqueNames(["a.pdf", "A.pdf", "a (2).pdf", "x"])).toEqual(["a.pdf", "A (2).pdf", "a (2) (2).pdf", "x"]);
  });
});

describe("a search result", () => {
  const from = { From: "Pat <pat@example.com>", To: "hunter@forefrontteam.com", Subject: "Photos" };
  const mine = { From: "Hunter <hunter@forefrontteam.com>", To: "pat@example.com", Subject: "Re: Photos" };
  it("is the newest real email: not his unsent draft, not a copy for Homebase's log", async () => {
    const { g } = gmailWith({
      a: [gmsg("1", from, {}, ["INBOX"], "Can you send the photos?"), gmsg("2", { ...from, From: "Hunter <hunter@forefrontteam.com>", To: "office+3212@forefrontteam.com" }, {}, ["SENT"], "Fwd"), gmsg("3", mine, {}, ["DRAFT"], "Hi Pat")],
      b: [gmsg("4", mine, {}, ["DRAFT"], "only a draft")],
    });
    expect(await g.search("photos")).toMatchObject([{ id: "a", from: "Pat <pat@example.com>", snippet: "Can you send the photos?", messageCount: 1 }]);
    // Looking for drafts still finds them (the hand-off check does).
    expect((await g.search('subject:"Photos" (in:sent OR in:draft)')).map((t) => [t.id, t.labelIds?.includes("DRAFT")])).toEqual([["a", true], ["b", true]]);
    expect((await g.search("photos -in:drafts")).map((t) => t.id)).toEqual(["a"]);
  });

  it("a draft-only conversation at the top doesn't crowd out the email that was wanted", async () => {
    const { g, users } = gmailWith({ d: [gmsg("1", mine, {}, ["DRAFT"])], a: [gmsg("2", from)], b: [gmsg("3", from)] });
    const list = users.threads.list;
    users.threads.list = async (o: any) => { const r = await list(); return { data: { threads: r.data.threads.slice(0, o.maxResults) } }; };
    expect((await g.search("pat", 1)).map((t) => t.id)).toEqual(["a"]);
  });
});

describe("sending", () => {
  it("tries once more through Gmail's upload address when the email is refused as too big, and only then", async () => {
    const { g, users } = gmailWith({});
    const calls: any[] = [];
    let err: any = Object.assign(new Error("Request Entity Too Large"), { code: 413 });
    users.messages = { send: async (a: any) => { calls.push(a); if (!a.media && err) throw err; return { data: { id: "x", threadId: "t" } }; } };
    const d = { to: ["a@b.example"], bcc: [], subject: "Big", body: "B", attachments: [], threadId: "t" };
    await g.send(d);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ requestBody: { threadId: "t" }, media: { mimeType: "message/rfc822", body: expect.stringContaining("Subject: Big") } });
    err = Object.assign(new Error("Invalid To header"), { code: 400 });
    await expect(g.send(d)).rejects.toThrow("Invalid To");
    expect(calls).toHaveLength(3);
  });

  it("puts pictures shown in the text beside it, under the same Content-ID, and drops the ones no longer used", () => {
    const f = path.join(mkdtempSync(path.join(os.tmpdir(), "pic-")), "pic.png");
    writeFileSync(f, "PNG");
    const mime = buildMime({ from: "h@x.example", messageId: "<m@x>", to: ["a@b.example"], bcc: [], subject: "S", body: "B", html: "<div>B</div>", quoteHtml: '<img src="cid:x1@a">', attachments: [], inline: [{ file: f, cid: "x1@a", mimeType: "image/png" }, { file: f, cid: "gone", mimeType: "image/png" }] });
    expect(mime).toMatch(/multipart\/related/);
    expect(mime.match(/Content-ID: .*/g)).toEqual(["Content-ID: <x1@a>"]);
    expect(mime).toContain("Content-Disposition: inline");
  });

  it("reads addresses with an apostrophe, a quoted name or quote marks around them", () => {
    expect(emailOf("Pat O'Brien <pat.o'brien@carrier.example>")).toBe("pat.o'brien@carrier.example");
    expect(emailOf("'john@x.example' <john@x.example>")).toBe("john@x.example");
    expect(emailOf("'john@x.example'")).toBe("john@x.example");
    expect(addressList(["'john@x.example'"])).toBe("john@x.example");
    expect(splitAddresses('"Smith, John" <j@x.example>; b@x.example')).toEqual(['"Smith, John" <j@x.example>', "b@x.example"]);
  });

  it("the page reads them the same way, and answers go to the Reply-To", () => {
    const ui = readFileSync(new URL("../src/server/ui.html", import.meta.url), "utf8");
    const line = (n: string) => ui.match(new RegExp(`^const ${n} = .*$`, "m"))![0];
    const page = new Function(`${line("ADDR_RE")}\n${line("addrOf")}\n${line("answerTo")}\n${line("splitAddrs")}\nreturn { addrOf, answerTo, splitAddrs };`)() as any;
    for (const s of ["Pat O'Brien <pat.o'brien@carrier.example>", "'john@x.example'", "a@b.example"]) expect(page.addrOf(s)).toBe(emailOf(s));
    expect(page.answerTo({ from: "no-reply@x.example", replyTo: "real@x.example" }, "me@x.example")).toBe("real@x.example");
    expect(page.answerTo({ from: "form@x.example", replyTo: "me@x.example" }, "me@x.example")).toBe("form@x.example");
  });
});

describe("a draft's attachments", () => {
  /** A mailbox where, like Gmail's, every save makes the draft a new message with its own copy of the files. */
  function draftBox(hub: any) {
    let v = 1, files: { name: string; bytes: string }[] = [];
    hub.gmail.draftIdFor = async (id: string) => (id === `v${v}` ? "d1" : null);
    hub.gmail.getThread = async () => ({ id: "t", messages: [{ id: `v${v}`, from: "", to: [], cc: [], date: "", subject: "", body: "", labelIds: ["DRAFT"], messageIdHeader: "<h@x>", attachments: files.map((f, i) => ({ id: `v${v}a${i}`, filename: f.name, mimeType: "" })) }] });
    hub.gmail.attachment = async (_m: string, id: string) => { const [, ver, i] = id.match(/^v(\d+)a(\d+)$/)!; if (Number(ver) !== v) throw new Error("gone"); return Buffer.from(files[Number(i)].bytes); };
    hub.gmail.updateDraft = async (_id: string, d: any) => { files = d.attachments.map((f: string) => ({ name: path.basename(f), bytes: readFileSync(f, "utf8") })); return { messageId: `v${++v}` }; };
    return { set: (f: typeof files) => { files = f; v++; }, files: () => files, id: () => `v${v}` };
  }
  const PDF = "Sample - Reconstruction Estimate.pdf";

  it("a replaced estimate stays replaced when the draft is opened again", async () => {
    const { hub } = testHub();
    const g = draftBox(hub);
    g.set([{ name: PDF, bytes: "OLD" }]);
    const base = { threadId: "t", header: "<h@x>", to: "a@b.example", subject: "S" };
    let r = await saveCompose(hub, { ...base, draftMsgId: g.id(), body: "1", keep: [PDF] });
    r = await saveCompose(hub, { ...base, draftId: r.draftId, draftMsgId: r.messageId, body: "2", keep: [PDF] });
    expect(g.files()[0].bytes).toBe("OLD");
    mkdirSync(hub.jobs.path(9001, "estimate"), { recursive: true });
    writeFileSync(hub.jobs.path(9001, "estimate", PDF), "NEW");
    await saveCompose(hub, { ...base, draftId: r.draftId, draftMsgId: r.messageId, body: "3", keep: [], attachments: [{ job: 9001, path: `estimate/${PDF}` }] });
    r = await saveCompose(hub, { ...base, draftMsgId: g.id(), body: "4", keep: [PDF] });
    expect(g.files()).toEqual([{ name: PDF, bytes: "NEW" }]);
    // Swapped in Gmail itself, then opened here.
    g.set([{ name: PDF, bytes: "NEWEST" }]);
    r = await saveCompose(hub, { ...base, draftMsgId: g.id(), body: "5", keep: [PDF] });
    expect(g.files()[0].bytes).toBe("NEWEST");
    // The page is a version behind (it never got the last save's answer): still the draft's own file.
    await saveCompose(hub, { ...base, draftId: r.draftId, draftMsgId: "v2", body: "6", keep: [PDF] });
    expect(g.files()[0].bytes).toBe("NEWEST");
    hub.gmail.deleteDraft = async () => {};
    await discardCompose(hub, { draftId: "d1" });
    expect(existsSync(draftFilesDir(hub, "d1"))).toBe(false);
  });

  it("never saves over a draft's own picture it couldn't fetch, and keeps showing one after the draft moved on", async () => {
    const { hub } = testHub();
    const saves: any[] = [];
    hub.gmail.draftIdFor = async () => "d1";
    hub.gmail.updateDraft = async (_id: string, d: any) => { saves.push(d); return { messageId: `v${saves.length + 1}` }; };
    let up = false;
    hub.gmail.attachment = async (msg: string) => { if (!up || msg !== `v${saves.length + 1}`) throw new Error("not found"); return Buffer.from("PIC"); };
    const inline = [{ cid: "p1", mimeType: "image/png", name: "image.png", msg: "v1", id: "A" }];
    const b = { to: "a@b.example", subject: "S", header: "<h@x>", threadId: "t", inline };
    await expect(saveCompose(hub, { ...b, draftMsgId: "v1", html: '<img src="cid:p1">' })).rejects.toThrow("Couldn't keep the picture");
    expect(saves).toHaveLength(0);
    up = true;
    // Taken out, saved, then put back with undo: the first version of the draft is gone from Gmail by then.
    let r = await saveCompose(hub, { ...b, draftMsgId: "v1", html: "<p>x</p>" });
    expect(saves[0].inline).toBeUndefined();
    r = await saveCompose(hub, { ...b, draftId: r.draftId, draftMsgId: r.messageId, html: '<img src="cid:p1">' });
    expect(saves[1].inline).toMatchObject([{ cid: "p1" }]);
    expect(String(fetchedAttachment(hub, "v1", "A"))).toBe("PIC");
    expect(fetchedAttachment(hub, "v1", "B")).toBeNull();
  });

  it("two pictures with the same name stay two when forwarded, and an email's inline pictures go with its quote", async () => {
    const { hub } = testHub();
    hub.gmail.attachment = async (_m, id) => Buffer.from(`content ${id}`);
    const files = await composeFiles(hub, [{ msg: "m1", id: "A", name: "image.png" }, { msg: "m1", id: "B", name: "image.png" }]);
    expect(files.map((f) => readFileSync(f, "utf8"))).toEqual(["content A", "content B"]);
    const r = await saveCompose(hub, { to: "a@b.example", subject: "Fwd", body: "x", quoteHtml: '<img src="cid:p1"><img src="cid:p2">', inline: [{ cid: "p1", mimeType: "image/png", name: "image.png", msg: "m1", id: "A" }, { cid: "p2", mimeType: "image/svg+xml", name: "x.svg", msg: "m1", id: "B" }] });
    const d = (hub.gmail as any).drafts().find((x: any) => x.ref.id === r.draftId);
    expect(d.input.inline).toMatchObject([{ cid: "p1", file: files[0] }]);
  });
});

describe("filing emails to jobs", () => {
  const mail = (id: string, body: string, o: any = {}) => ({ id, from: "Pat <pat@example.com>", to: ["hunter@forefrontteam.com"], cc: [], date: new Date(Date.now() - 60_000).toISOString(), subject: `Email ${id}`, body, attachments: [], ...o });
  function setup(messages: any[], o: { pages?: number } = {}) {
    const t = testHub();
    t.hub.jobs.upsert(9001, { name: "Alpha", address: "1 First St, Denver, CO" });
    t.hub.jobs.upsert(9002, { name: "Bravo", address: "2 Second St, Denver, CO" });
    const queries: string[] = [], sent: any[] = [];
    t.hub.gmail = {
      kind: "google", fullAccess: () => true,
      listThreads: async (q: any) => { queries.push(q.q); const per = Math.ceil(messages.length / (o.pages ?? 1)), at = Number(q.pageToken ?? 0); return { threads: messages.slice(at, at + per).map((m) => ({ id: `t-${m.id}` })), nextPageToken: at + per < messages.length ? String(at + per) : undefined }; },
      getThread: async (id: string) => ({ id, messages: messages.filter((m) => `t-${m.id}` === id) }),
      attachment: async (m: string, id: string) => Buffer.from(`${m}/${id}`),
      send: async (d: any) => { if (/too big/.test(d.body)) throw new Error("Message too large"); sent.push(d); return { id: "s", threadId: "s", messageId: "s" }; },
    } as any;
    mkdirSync(t.hub.cfg.stateDir, { recursive: true });
    const state = (s: any) => writeFileSync(path.join(t.hub.cfg.stateDir, "inbox.json"), JSON.stringify({ filed: {}, unfiled: [], since: "2026-01-01T00:00:00Z", ...s }));
    state({});
    return { ...t, queries, sent, state };
  }

  it("asks which job when an email names two", async () => {
    const { hub } = setup([]);
    expect(await matchJob(hub, mail("m", "Can you send estimates for #9001 and #9002?"))).toEqual({ candidates: [{ jobNumber: 9001, name: "Alpha" }, { jobNumber: 9002, name: "Bravo" }] });
    expect((await matchJob(hub, mail("m", "#9001, I mean job 9001"))).jobNumber).toBe(9001);
    // Another job's number only in the earlier emails quoted below doesn't make it unclear.
    expect((await matchJob(hub, mail("m", "Photos for job 9001 attached.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Kari wrote:\n> and #9002 too"))).jobNumber).toBe(9001);
    expect((await matchJob(hub, mail("m", "See below.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Kari wrote:\n> this is #9002"))).jobNumber).toBe(9002);
  });

  it("one email Gmail refuses doesn't stop the rest, and after three tries it's listed with the reason", async () => {
    const { hub, sent } = setup([mail("bad", "job 9001 too big"), mail("good", "job 9002"), mail("both", "#9001 and #9002")]);
    expect(await autoFile(hub)).toMatchObject({ filed: [{ jobNumber: 9002 }], unfiled: 1, stuck: [] });
    expect(inboxState(hub).lastChecked).toBeUndefined();
    await autoFile(hub);
    expect((await autoFile(hub)).stuck).toEqual([{ subject: "Email bad", why: "Message too large" }]);
    expect(inboxState(hub).unfiled.find((u) => u.messageId === "bad")).toMatchObject({ candidates: [{ jobNumber: 9001, name: "Alpha" }], why: expect.stringContaining("Message too large") });
    expect((await autoFile(hub)).stuck).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(inboxState(hub).lastChecked).toBeTruthy();
  });

  it("looks back to the last complete check, through every page", async () => {
    const { hub, queries, state } = setup([mail("a", "job 9001"), mail("b", "job 9002"), mail("c", "job 9001")], { pages: 3 });
    state({ lastChecked: new Date(Date.now() - 8 * 864e5).toISOString() });
    expect((await autoFile(hub)).filed).toHaveLength(3);
    expect(queries).toHaveLength(3);
    expect(queries[0]).toMatch(/^newer_than:9d /);
    await autoFile(hub);
    expect(queries.at(-1)).toMatch(/^newer_than:3d /);
    state({ lastChecked: "2026-01-02T00:00:00Z" });
    await autoFile(hub);
    expect(queries.at(-1)).toMatch(/^newer_than:30d /);
  });

  it("an email dismissed while the check runs stays dismissed", async () => {
    const { hub, state } = setup([mail("x", "nothing about a job")]);
    state({ unfiled: [{ messageId: "old", threadId: "t", from: "", subject: "", at: "", snippet: "s", candidates: [] }] });
    const get = hub.gmail.getThread;
    hub.gmail.getThread = async (id) => { dismissUnfiled(hub, "old"); return get(id); };
    await autoFile(hub);
    expect(inboxState(hub).unfiled).toEqual([]);
    expect(Object.keys(inboxState(hub).filed).sort()).toEqual(["old"]);
  });

  it("files each email's own pictures, whatever they're called", async () => {
    const two = [{ id: "A", filename: "image.png", mimeType: "image/png" }, { id: "B", filename: "image.png", mimeType: "image/png" }];
    const { hub } = setup([mail("m1", "x", { subject: "Photos", attachments: two }), mail("m2", "x", { subject: "Photos", attachments: two })]);
    const read = (f: string[]) => f.map((x) => readFileSync(x, "utf8"));
    expect(read(await fileMessage(hub, "t-m1", "m1", 9001))).toEqual(["m1/A", "m1/B"]);
    expect(read(await fileMessage(hub, "t-m2", "m2", 9001))).toEqual(["m2/A", "m2/B"]);
    expect(readdirSync(hub.jobs.path(9001, "email", "attachments"))).toHaveLength(2);
  });
});

describe("which emails need no answer", () => {
  const no = ["Thanks!", "Thanks so much!", "Thank you Hunter! Dana Forbes", "Sounds good, see you Thursday. Dana", "Got it, thank you. Sent from my iPhone", "👍", "OK thanks", "Perfect, have a great weekend!"];
  const yes = ["Thanks Hunter. Please send the agreement over so we can sign.", "Great, we’d like to move forward. Send me the contract.", "Received. The total doesn't match our estimate, please revise and resend.", "OK but the hallway flooring is missing from the estimate", "OK, go ahead", "Great, approved", "Got it, too expensive", "Sounds good. Can you come Tuesday?", "Received, $4,200 is over limits", "OK. PRICE TOO HIGH", "Thanks. Cancel.", "Hi Hunter"];
  it("only a thank-you with nothing else in it", () => {
    for (const s of no) expect([s, justThanks(s)]).toEqual([s, true]);
    for (const s of yes) expect([s, justThanks(s)]).toEqual([s, false]);
  });
  it("the phone's copy of the rule is word for word the same", () => {
    const grab = (f: string) => { const t = readFileSync(new URL(f, import.meta.url), "utf8").replace("(text: string): boolean", "(text)"); const a = t.indexOf("const OPENER"), b = t.indexOf("function justThanks"); return t.slice(a, t.indexOf("&& /^\\p{Lu}/u.test(w));", b)).replace(/^export |^ +/gm, ""); };
    const pc = grab("../src/workflows/replyCheck.ts");
    expect(pc.length).toBeGreaterThan(500);
    expect(grab("../phone/assets/app.js")).toBe(pc);
  });
  it("an email hidden by the old rule comes back", async () => {
    const { hub } = testHub();
    const waiting = { from: "Dana", subject: "Re: Estimate", at: new Date().toISOString(), threadId: "t", snippet: "Great, send me the contract." };
    hub.jobs.upsert(9001, { name: "Alpha", stage: "Proposal Submitted", pulse: { waiting } as never, replyCheck: { key: replyKey(waiting), needsReply: false, why: "just a thank-you or an okay" } });
    hub.gemini = { generate: async () => { throw new Error("busy"); } } as never;
    await checkReplies(hub);
    expect(hub.jobs.get(9001).replyCheck.needsReply).toBe(true);
  });
});

describe("By job and matching", () => {
  it("has the whole of a long email behind Show all, and says when even that stops short", async () => {
    const { hub } = testHub();
    hub.jobs.upsert(9001, { name: "Sample", address: "123 Main St, Denver, CO 80211" });
    const real = hub.gmail.getThread.bind(hub.gmail);
    let body = `123 Main St\n${"x".repeat(5000)} PLEASE REVISE LINE 9`;
    hub.gmail.getThread = async (id) => { const th = await real(id); return { ...th, messages: [{ ...th.messages[0], body }] }; };
    const one = async () => (await jobConversation(hub, 9001)).items.find((x) => x.kind === "email")!;
    let x = await one();
    expect(x.body).toHaveLength(4000);
    expect(x.full).toMatch(/PLEASE REVISE LINE 9$/);
    expect(x.cut).toBeUndefined();
    body = `123 Main St ${"x".repeat(30_000)}`;
    x = await one();
    expect(x.cut).toBe(true);
  });

  it("19 Foxtail isn't 219 Foxtail", () => {
    const { hub } = testHub();
    hub.jobs.upsert(9001, { name: "Alpha", address: "19 Foxtail Ln, Parker, CO" });
    hub.jobs.upsert(9002, { name: "Bravo", address: "219 Foxtail Ln, Parker, CO" });
    const all = allSigns(hub, true);
    expect(belongsToJob(all, 9001, "Water loss at 219 Foxtail Lane", []).belongs).toBe(false);
    expect(jobOfMail(all, "Water loss at 219 Foxtail Lane", [])).toBe(9002);
    expect(jobOfMail(all, "Loss at 19 Foxtail, Parker", [])).toBe(9001);
    expect(jobOfMail(all, "19 Foxtails", [])).toBeNull();
  });
});

describe("AI drafts and starters", () => {
  it("a draft made while the list is being checked stays on it", async () => {
    const { hub } = testHub();
    const draft = (subject: string) => createGeneratedDraft(hub, { to: ["a@b.example"], bcc: [], subject, body: "B", attachments: [] });
    await draft("one");
    hub.gmail.draftStatus = async () => { await new Promise((r) => setTimeout(r, 60)); return { state: "draft" }; };
    const checking = openGeneratedDrafts(hub);
    await draft("two");
    expect((await checking).map((g) => g.subject)).toEqual(["two", "one"]);
    expect(generatedDrafts(hub).map((g) => [g.subject, !!g.checkedAt])).toEqual([["one", true], ["two", false]]);
  });

  it("greets a management company with no contact name with Hello", async () => {
    const { hub } = testHub();
    const c = { name: "Westward 360", company: "Westward 360", attention: "", email: "ap@westward.example", phone: "" };
    hub.jobs.upsert(9001, { name: "Westward 360", stage: "Job Won", address: "1 First St, Denver, CO", customer: c });
    for (const id of ["homeownerFollowup", "agreement", "handoff"]) expect(templateDraft(hub, 9001, id).body).toMatch(/^Hello,\n/);
    hub.jobs.upsert(9001, { customer: { ...c, attention: "Dana Reed" } });
    expect(templateDraft(hub, 9001, "handoff").body).toMatch(/^Hi Dana,\n/);
    const { cleanDraftBody } = await import("../src/workflows/generated.js");
    expect(cleanDraftBody("Hi Westward,\n\nX", { companies: ["Westward 360"] })).toBe("Hello,\n\nX");
    // A person who shares the company's first word keeps their name.
    expect(cleanDraftBody("Hi Perry,\n\nX", { companies: ["Perry Property Management"], people: ["Perry Jones"] })).toBe("Hi Perry,\n\nX");
  });
});
