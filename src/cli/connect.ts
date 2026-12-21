import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadConfig } from "../core/config.js";
import { GoogleGmail, openBrowser } from "../connectors/gmail/google.js";

/** Guided set-up for Gmail and CompanyCam: opens the right pages, takes the values, saves them to .env, tests them. */

function envPath() {
  return path.join(loadConfig().hubRoot, ".env");
}

export function setEnv(values: Record<string, string>, file = envPath()) {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
  writeFileSync(file, lines.join("\n").replace(/\n*$/, "\n"));
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
}

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

/** Asks for something secret: what's typed isn't shown. */
async function askHidden(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write(q);
  (rl as any)._writeToOutput = () => {};
  const a = await rl.question("");
  rl.close();
  process.stdout.write("\n");
  return a;
}

function step(n: number, text: string) {
  console.log(`\n${n}. ${text}`);
}

/** Google's "Download JSON" for a Desktop client lands in Downloads as client_secret_<id>.json. */
function findClientJson(): { id: string; secret: string; file: string } | null {
  const dl = loadConfig().docusketch.downloadsDir;
  if (!existsSync(dl)) return null;
  const files = readdirSync(dl)
    .filter((f) => /^client_secret_.*\.json$/i.test(f))
    .map((f) => path.join(dl, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const file of files) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      const c = j.installed ?? j.web;
      if (c?.client_id && c?.client_secret) return { id: c.client_id, secret: c.client_secret, file };
    } catch {
      /* not one of Google's files */
    }
  }
  return null;
}

export async function connectGmail() {
  const cfg = loadConfig();
  console.log("Connecting Gmail (hunter@forefrontteam.com) for Keystone's Mail tab: reading, drafts, archive/labels, and sending when you press Send.");
  if (!cfg.gmail.clientId) {
    console.log("Google needs a one-time 'app' entry for Keystone. Each page opens in your browser; sign in as hunter@forefrontteam.com.");
    step(1, "Create a project named Keystone (Create).");
    openBrowser("https://console.cloud.google.com/projectcreate");
    await ask("   Press Enter when it's created... ");
    step(2, "Make sure Keystone is the selected project at the top, then click Enable on the Gmail API.");
    openBrowser("https://console.cloud.google.com/apis/library/gmail.googleapis.com");
    await ask("   Press Enter when it says API enabled... ");
    step(3, "Click Get started: app name Keystone, your email, Audience = Internal, your email again, agree, Create.");
    console.log("   (If Internal is greyed out, pick External and add hunter@forefrontteam.com as a test user.)");
    openBrowser("https://console.cloud.google.com/auth/overview");
    await ask("   Press Enter when it's done... ");
    step(4, "Create client: Application type = Desktop app, name Keystone, Create. Then click Download JSON.");
    openBrowser("https://console.cloud.google.com/auth/clients/create");
    await ask("   Press Enter once the JSON file is downloaded (or if you'd rather paste the ID and secret)... ");

    let creds = findClientJson();
    if (creds) console.log(`   Found ${path.basename(creds.file)} in Downloads.`);
    else {
      const id = await ask("   Paste the Client ID: ");
      const secret = await ask("   Paste the Client secret: ");
      if (!id || !secret) throw new Error("No client ID / secret; run Connect Gmail again when you have them.");
      creds = { id, secret, file: "" };
    }
    setEnv({ GOOGLE_CLIENT_ID: creds.id, GOOGLE_CLIENT_SECRET: creds.secret });
  }

  // Calendar and Tasks are APIs of their own: each needs one Enable click in the same Google project.
  step(5, "Turn on the Google Calendar API and the Google Tasks API: click Enable on each page that opens (check Keystone is the project at the top).");
  openBrowser("https://console.cloud.google.com/apis/library/calendar-json.googleapis.com");
  openBrowser("https://console.cloud.google.com/apis/library/tasks.googleapis.com");
  await ask("   Press Enter when both say API enabled (or Manage)... ");

  step(6, "Sign in to Google in the browser window that opens and click Allow (Gmail, Calendar and Tasks).");
  const c = loadConfig();
  const gmail = new GoogleGmail({ clientId: c.gmail.clientId, clientSecret: c.gmail.clientSecret, tokenFile: c.gmail.tokenFile, address: c.gmail.address });
  await gmail.login();
  const sent = await gmail.search("in:sent", 1);
  console.log(`\nGmail is connected. Latest sent email: "${sent[0]?.subject ?? "(none)"}".`);
  const { GoogleCalendar } = await import("../connectors/calendar/index.js");
  const { GoogleTasks } = await import("../connectors/tasks/index.js");
  const { GoogleAuth } = await import("../connectors/google/auth.js");
  const auth = new GoogleAuth({ clientId: c.gmail.clientId, clientSecret: c.gmail.clientSecret, tokenFile: c.gmail.tokenFile, address: c.gmail.address });
  try {
    const cals = await new GoogleCalendar(auth).calendars();
    console.log(`Google Calendar is connected (${cals.length} calendar${cals.length === 1 ? "" : "s"}).`);
  } catch (e) {
    console.log(`Google Calendar didn't answer: ${(e as Error).message}\n  If it says the API isn't enabled, enable it (step 5) and run Connect Gmail again.`);
  }
  try {
    const lists = await new GoogleTasks(auth).lists();
    console.log(`Google Tasks is connected (${lists.map((l) => l.title).join(", ")}).`);
  } catch (e) {
    console.log(`Google Tasks didn't answer: ${(e as Error).message}\n  If it says the API isn't enabled, enable it (step 5) and run Connect Gmail again.`);
  }
  console.log("Restart Keystone (close its window, open the desktop icon) to use it.");
}

export async function connectCompanyCam() {
  console.log("Connecting CompanyCam.");
  step(1, "In CompanyCam (signed in as an admin) open the menu > Company Settings > Integrations (or Access Tokens / API).");
  console.log("   Create a new access token named Keystone and copy it.");
  console.log("   If there's no such page on your plan, ask CompanyCam support for 'a v2 API access token'.");
  openBrowser("https://app.companycam.com/");
  const token = await ask("\n2. Paste the token here and press Enter: ");
  if (!token) throw new Error("No token; run Connect CompanyCam again when you have one.");
  const res = await fetch("https://api.companycam.com/v2/users/current", { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`CompanyCam didn't accept that token (${res.status}). Check you copied all of it and try again.`);
  const me: any = await res.json();
  setEnv({ COMPANYCAM_TOKEN: token });
  console.log(`\nCompanyCam is connected as ${[me.first_name, me.last_name].filter(Boolean).join(" ") || me.email_address || "you"}.`);
  console.log("Restart Keystone (close its window, open the desktop icon) to use it.");
}

/** Gemini as Keystone's AI (a free key from Google AI Studio): saves GEMINI_FREE_API_KEY and HUB_AI=gemini in .env. */
export async function connectGemini() {
  console.log("Connecting Gemini (Google's AI) to run Keystone's AI features: email summaries, tasks from email,");
  console.log("the daily brief, drafts and Ask. The Estimator tab still needs Claude.");
  step(1, "On the page that opens, sign in with your Google account and click Create API key. Copy the key.");
  console.log("   Free keys work. On the free tier Google may use what Keystone sends (customer emails, job details)");
  console.log("   to improve its products.");
  openBrowser("https://aistudio.google.com/apikey");
  console.log("\n   Use a FREE key (a project without billing). Keystone uses only that key, picks the best Gemini model");
  console.log("   it answers on, and steps down to the next one when a model is at its free limit. Nothing is ever charged.");
  const key = (await ask("\n2. Paste the free key here and press Enter: ")).trim();
  if (!key) throw new Error("No key; run Connect Gemini again when you have one.");
  const { LiveGemini } = await import("../connectors/gemini/index.js");
  const cfg = loadConfig();
  const r = await new LiveGemini(key)
    .generate({ model: cfg.ai.geminiFastModel, fallbackModels: [cfg.ai.geminiModel, ...(cfg.ai.geminiFallbacks ?? [])], contents: [{ role: "user", parts: [{ text: "Reply with just: OK" }] }] })
    .catch((e: Error) => {
      throw new Error(/key/i.test(e.message) ? "Google didn't accept that key. Copy it again (all of it) and run Connect Gemini again." : e.message);
    });
  setEnv({ GEMINI_FREE_API_KEY: key, HUB_AI: "gemini" });
  console.log(`\nThe free Gemini key is saved and working (test answer: ${r.text.slice(0, 20) || "OK"}).`);
  console.log("Restart Keystone (close its black window, then open the Keystone icon) to use it.");
}

/**
 * iPhone texts: checks the phone's backup on this PC can be read, shows how many texts belong to people on jobs,
 * and turns the feature on (IPHONE_TEXTS=on in .env). Nothing is changed on the phone or in the backup.
 */
export async function connectTexts() {
  console.log("Connecting your iPhone's texts to Keystone.");
  console.log("Keystone reads the iPhone backup on this PC, files texts with people on your jobs into each job,");
  console.log("and keeps every conversation in the Texts folder of your Keystone jobs (this is a work phone).\n");
  const { IphoneBackupTexts, backupRoots } = await import("../connectors/texts/index.js");
  const cfg = loadConfig();
  let client = new IphoneBackupTexts(cfg.texts.backupDir || undefined, cfg.texts.password);
  let st = client.status();
  let newPassword = "";
  // An encrypted backup (work-managed phones force it): read it with the backup password, typed here only.
  for (let tries = 0; st.encrypted && tries < 3; tries++) {
    if (!st.connected || tries > 0) {
      console.log(tries ? "" : "This iPhone's backup is encrypted. Keystone can read it with the BACKUP password:");
      if (!tries) console.log("the one typed into Apple Devices (or iTunes) when the encrypted backup was first set up.\nIt is not your phone passcode or Apple ID password. It's saved only in Keystone's .env file on this PC.\n");
      newPassword = await askHidden("Backup password (it won't show as you type), then Enter: ");
      if (!newPassword) return console.log("\nNo password typed. Run Connect iPhone texts again when you have it.");
      client = new IphoneBackupTexts(cfg.texts.backupDir || undefined, newPassword);
    }
    console.log("\nUnlocking the backup (this can take up to a minute)...");
    try {
      await client.messages(new Date(Date.now() - 864e5));
      st = client.status();
      break;
    } catch (e) {
      const msg = (e as Error).message;
      const wrong = /password/i.test(msg);
      console.log(wrong
        ? (newPassword ? "  That password didn't open this iPhone backup." : "  The backup password saved earlier doesn't open this iPhone's backup any more (the password was changed, or this is a new backup).")
        : `  ${msg}`);
      if (wrong && tries < 2) console.log("  Type the BACKUP password below (the one set in Apple Devices when \"Encrypt local backup\" was turned on).");
      if (wrong && tries === 2) console.log("\n  Forgot it? On the iPhone: Settings > General > Transfer or Reset iPhone > Reset > Reset All Settings clears the backup\n  password (your photos, apps and texts stay; Wi-Fi passwords and settings are reset). Then in Apple Devices turn\n  \"Encrypt local backup\" on with a new password, click Back Up Now, and run Connect iPhone texts again.");
      if (!wrong || tries === 2) return console.log("\nNot connected. Run Connect iPhone texts again to retry.");
      st = { ...st, connected: false };
    }
  }
  if (!st.connected) {
    console.log(`Not ready yet: ${st.problem}\n`);
    console.log("How to make the backup:");
    step(1, "Install \"Apple Devices\" from the Microsoft Store (free), and open it.");
    step(2, "Plug the iPhone into this PC with its cable. On the phone, tap Trust and enter your passcode.");
    step(3, "In Apple Devices, click your iPhone, then General.");
    step(4, "Under Backups: choose \"Back up all of the data on your iPhone to this computer\". (\"Encrypt local backup\" can stay checked: Keystone will ask for the backup password.)");
    step(5, "Click Back Up Now and wait for it to finish (the first one can take a while).");
    step(6, "Optional: under Options, check \"Show this iPhone when on Wi-Fi\" and click Apply, so later backups happen without the cable.");
    step(7, "Double-click Connect iPhone texts again.");
    console.log(`\n(Keystone looked in: ${backupRoots().join("; ")})`);
    return;
  }
  console.log(`Found a backup from ${new Date(st.backupAt!).toLocaleString()}.`);
  const { makeHub } = await import("../hub.js");
  const hub = makeHub(cfg);
  hub.texts = client;
  hub.say = () => {};
  const { syncTexts } = await import("../workflows/texts.js");
  const r = await syncTexts(hub);
  setEnv({ IPHONE_TEXTS: "on", ...(newPassword ? { IPHONE_BACKUP_PASSWORD_B64: Buffer.from(newPassword, "utf8").toString("base64") } : {}) });
  console.log(`Read the last 60 days: ${r.matched} text${r.matched === 1 ? "" : "s"} with people on ${r.jobs.length} job${r.jobs.length === 1 ? "" : "s"} (the other ${r.read - r.matched} were left alone).`);
  if (!r.matched) console.log("None matched yet. That's normal if the job folders haven't synced on this PC, or the phone numbers aren't in Homebase.");
  console.log("\niPhone texts are on. Restart Keystone (close its black window, then open the Keystone icon).");
  console.log("Keystone reads the newest backup each time it syncs. The phone backs up on its own when it's charging");
  console.log("on the same Wi-Fi as this PC with Apple Devices open, or any time you click Back Up Now.");
}

/**
 * Walk recordings: tells Keystone which folder on this PC the phone's recordings arrive in (Google Drive for
 * desktop), and from when (so years of old voice memos aren't transcribed).
 */
export async function connectWalks() {
  const { existsSync, readdirSync } = await import("node:fs");
  const pathMod = await import("node:path");
  console.log("Connecting walk recordings to Keystone.");
  console.log("Recordings you make on your watch reach your phone, the phone uploads them to Google Drive, and Google");
  console.log("Drive for desktop puts them in a folder on this PC. Keystone watches that folder.\n");
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const guesses = ["G:\\My Drive\\Voice Recorder", "G:\\My Drive\\Walk recordings", pathMod.join(home, "My Drive", "Voice Recorder"), pathMod.join(home, "Google Drive", "Voice Recorder")].filter((d) => existsSync(d));
  if (guesses.length) console.log(`Found: ${guesses[0]}`);
  const typed = (await ask(`Folder the recordings arrive in${guesses.length ? " (Enter to use the one found)" : ""}: `)).trim().replace(/^"|"$/g, "");
  const dir = typed || guesses[0] || "";
  if (!dir) return console.log("\nNo folder given. Run Connect walk recordings again once Google Drive for desktop shows the folder.");
  if (!existsSync(dir)) return console.log(`\nThat folder isn't on this PC: ${dir}\nCheck the path in File Explorer (click the address bar and copy it), then run this again.`);
  const audio = readdirSync(dir, { recursive: true }).filter((f) => /\.(m4a|mp3|wav|aac|ogg|3gp|amr)$/i.test(String(f))).length;
  setEnv({ WALK_RECORDINGS_DIR: dir, WALK_RECORDINGS_SINCE: new Date().toISOString() });
  console.log(`\nWalk recordings are on. Folder: ${dir}`);
  console.log(`${audio} recording${audio === 1 ? " is" : "s are"} already in it; those are left alone. Only recordings made from now on are transcribed.`);
  console.log("Restart Keystone (close its black window, then open the Keystone icon). New recordings are picked up at each sync.");
}

/** Shows the address and code for the Keystone phone app, and serves its install file, for 15 minutes. */
export async function connectPhone() {
  const { makeHub } = await import("../hub.js");
  const { lanAddress, servePairing } = await import("../workflows/phone.js");
  const hub = makeHub();
  const ip = lanAddress();
  if (!ip) return console.log("This computer isn't on a network right now. Connect to your Wi-Fi and try again.");
  if (!hub.cfg.homebase.apiToken) return console.log("Homebase isn't connected in Keystone yet, so there's nothing to give the phone.");
  let s;
  try {
    s = await servePairing(hub, {
      say: (m) => console.log(m),
      approve: async (device) => {
        console.log(`\nA device on this Wi-Fi (${device}) is asking to connect.`);
        return /^y/i.test(await ask("Is that your phone, right now? Type Y and press Enter (or N if it isn't): "));
      },
    });
  } catch {
    return console.log("The Connect phone window is already open somewhere. Close the other one and try again.");
  }
  console.log("Connect your phone to Keystone\n");
  console.log("Do this at home or the office, with the phone on the SAME Wi-Fi as this computer.");
  console.log("If Windows asks whether to allow Node.js on the network, click Allow (private networks).\n");
  console.log("iPhone: open Keystone (installed with Sideloadly). Android (retired): open Keystone, or get the app at");
  console.log(`  http://${ip}:${s.port} in Chrome.\n`);
  console.log("In the app (Settings > Connect to the laptop again, or the first screen), type these two things");
  console.log(`  Address:  ${ip}:${s.port}`);
  console.log(`  Code:     ${s.code.slice(0, 3)} ${s.code.slice(3)}\n`);
  console.log("Then tap Connect on the phone, and answer Y here when this window asks if it's your phone.");
  console.log("(If the phone gave up waiting, answer Y anyway and tap Connect again.)\n");
  console.log(`What the phone gets: Homebase${hub.cfg.ai.geminiKey ? ", the AI (Gemini)" : " (no AI key yet: connect Gemini first)"}${existsSync(hub.cfg.gmail.tokenFile) ? ", your Google calendar and Gmail drafts" : " (no Google yet: connect Gmail first)"}, and a copy of your contacts.`);
  console.log("The keys are saved only on the phone. This window stops offering them 3 minutes after your phone has them,");
  console.log("in 15 minutes, or when you close it.");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([s.done, new Promise((r) => { timer = setTimeout(r, 15 * 60_000); })]);
  clearTimeout(timer);
  s.server.close();
  s.server.closeAllConnections();
  process.stdin.unref?.(); // a question still open doesn't keep the window
  console.log("\nDone offering. Double-click Connect phone again if you need more time.");
}

/** Where the Claude desktop app keeps its settings on this computer (every place it might be). */
export function claudeAppConfigFiles(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string[] {
  const out: string[] = [];
  if (platform === "win32") {
    if (env.APPDATA) out.push(path.join(env.APPDATA, "Claude", "claude_desktop_config.json"));
    // The Microsoft Store version keeps its own copy of AppData.
    const pk = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Packages") : "";
    // (That copy is the one the Store version actually reads, so it's listed first.)
    if (pk && existsSync(pk)) for (const d of readdirSync(pk).filter((x) => /^(Claude_|AnthropicPBC\.Claude|Anthropic\.Claude)/i.test(x))) out.unshift(path.join(pk, d, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"));
  } else if (platform === "darwin") out.push(path.join(env.HOME ?? "", "Library", "Application Support", "Claude", "claude_desktop_config.json"));
  else out.push(path.join(env.XDG_CONFIG_HOME ?? path.join(env.HOME ?? "", ".config"), "Claude", "claude_desktop_config.json"));
  return out;
}

/** Adds (or refreshes) Keystone in one Claude app settings file, leaving everything else in it alone. */
export function addKeystoneToClaudeApp(file: string, hubRoot: string, port: number, node = process.execPath): { added: boolean; backup?: string } {
  let cfg: Record<string, any> = {};
  let backup: string | undefined;
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    try { cfg = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new Error(`${file} isn't valid JSON, so it was left alone. Fix or delete it, then run this again.`); }
    backup = `${file}.before-keystone`;
    if (!existsSync(backup)) writeFileSync(backup, raw);
  }
  const want = { command: node, args: [path.join(hubRoot, "mcpb", "server", "index.cjs")], env: { KEYSTONE_URL: `http://127.0.0.1:${port}` } };
  const had = JSON.stringify(cfg.mcpServers?.keystone) === JSON.stringify(want);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}), keystone: want };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return { added: !had, backup };
}

export async function connectClaudeApp() {
  const cfg = loadConfig();
  const port = Number(process.env.HUB_PORT) || 4317;
  const files = claudeAppConfigFiles();
  // The ordinary install has a Claude folder; the Microsoft Store one has a package folder (its Claude folder may not exist yet).
  const there = files.filter((f) => existsSync(path.dirname(f)) || (/[\\/]Packages[\\/]/.test(f) && existsSync(path.resolve(path.dirname(f), "..", "..", ".."))));
  console.log("The surest way is the extension file: in the Keystone folder, double-click  Keystone for Claude.mcpb  and press Install.");
  console.log("(If double-clicking doesn't open Claude: in the Claude app, Settings > Extensions > Advanced settings > Install Extension, and pick that file.)");
  console.log("This window also adds Keystone to the Claude app's settings file, which works on some installs:\n");
  console.log("Connect the Claude app to Keystone\n");
  console.log("This lets the Claude desktop app write estimates with Keystone's job files and price book,");
  console.log("on your Claude subscription. Nothing here uses the paid API.\n");
  if (!there.length) {
    console.log("I couldn't find the Claude desktop app's settings on this computer.");
    console.log("1. Install the Claude desktop app from https://claude.ai/download (the app, not the website).");
    console.log("2. Open it and sign in once.");
    console.log("3. Double-click Connect Claude app again.");
    return;
  }
  for (const f of there) {
    try {
      const r = addKeystoneToClaudeApp(f, cfg.hubRoot, port);
      console.log(`${r.added ? "Added Keystone to" : "Keystone was already in"} ${f}`);
    } catch (e) {
      console.log((e as Error).message);
    }
  }
  console.log("\nNow:");
  console.log("1. Quit the Claude app completely: right-click its icon by the clock (bottom right) and choose Quit.");
  console.log("   Closing the window isn't enough.");
  console.log("2. Open the Claude app again.");
  console.log("3. Start a new chat. Click the tools button under the message box: Keystone should be in the list.");
  console.log("4. With Keystone open on this computer, say:  New estimate for job 1234   (use a real job number or name)");
  console.log("5. The first time, Claude asks whether it may use each Keystone tool. Choose Always allow.");
  console.log("\nKeystone must be open whenever you use it from Claude. The PDFs land in the job's estimate folder by themselves.");
}
