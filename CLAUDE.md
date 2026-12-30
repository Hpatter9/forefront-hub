# Keystone: notes for Claude

- **Before changing an area, read its section in `docs/how-it-works-2026-12.md`** (cards, email, state files, server
  guard, hand-off, texts, updater, phone, scanner, iPhone sending). Where it differs from a line below, it is right.
- TypeScript (ESM, Node 22), run with `tsx`; `npm test` (vitest) and `npm run typecheck` must pass before pushing.
- Every outside system lives in `src/connectors/<name>` behind a small interface with a mock. Nothing outside a
  connector imports a live client directly; use `makeHub()` / the `Hub` object.
- Never add estimating logic here. Scoping, pricing, customer wording, the email voice and the photo report rules
  live in the `forefront-estimate` skill in the Hpatter9/estimator repo (`skill/forefront-estimate`). Keystone runs
  its scripts or lets the agent load the skill.
- Keystone never sends email; Gmail is drafts-only. Homebase writes and estimate overwrites go through
  `hub.approver.confirm`. Homebase's proposal amount and date are written together, and only after an estimate has
  actually been sent: by `sync` for send-off drafts, by `src/workflows/proposalSent.ts` for any other way it went out
  (or by an explicit, confirmed request). `proposalSent` looks through Sent mail (after every send from Keystone and
  with each inbox check) for an email from Hunter to anyone but the office logging copy (customer, adjuster, or a
  coworker for their customer), on one job, with an estimate / proposal / agreement PDF (or an estimate email with a
  PDF, for Xactimate exports named like "YOUNG-COSPRINGS-RC.pdf"); the amount is read from the PDF that went out (saved to <job>/estimate/sent, `pdfTotal`:
  "Total Job Price (Base Scope)" / "Total Agreement Amount" / Xactimate "Total Estimate"), else the estimate on file; it asks once per email on a card (a typed amount replaces it), then
  writes amount + date and moves the job to Proposal Submitted. At Proposal Submitted it only refreshes the amount;
  past it, nothing. Handled emails are remembered in `.hub/proposals-sent.json`.
- Test data is fictional (fixtures/). Don't commit real customer data, Homebase snapshots, `.env` or `auth/`.
- Real job information is NOT in this repo (it's code only). Asked about a job (texts, emails, notes, estimates,
  access codes), look in Hunter's Google Drive with the Drive connector: "Keystone/Jobs/<job# name>/" (job-card.md
  first, then notes/texts.md, email/, estimate/), "Keystone/Jobs/keystone-jobs.json" (every open job) and
  "Keystone/Jobs/Texts/". Never answer from fixtures/: those jobs are made up.
- DocuSketch's .ESX is encrypted and nothing reads it: Keystone never asks for, attaches or mentions an ESX. Room
  measurements come from DocuSketch's floor plans (its PDF and measurement images) and the walk transcript.
- Tests expect the estimator repo at `../estimator` (or `ESTIMATOR_DIR`) and `python3` with reportlab, pdfplumber
  and Pillow.
- Keystone for iPhone is Hunter's one phone app now (he retired the Samsung/Android app: don't bump its version or
  build it again unless he asks). `ios/KeystoneScan` (still that name so it installs over Keystone Scan) bundles
  `phone/assets` (index.html + app.js, shared with Android) and runs them in a WKWebView (`Sources/Shell.swift`):
  `window.Native` is injected at document start (get from a copy of the settings, set → UserDefaults "kv.*", "setup"
  in the Keychain), and http / pair / listen (Speech framework, `Listen.swift`) / speak (AVSpeechSynthesizer) /
  addPhotos (camera or PHPicker, 2000px JPEG to Homebase Documents) / open / scan answer through nativeDone like the
  Java bridge did, plus JS alert/confirm. `Native.scan(job)` (the job page's "Measure rooms", shown only when
  `Native.scan` exists; `{jobNumber: 0}` from the Jobs screen's "Scan rooms (no job yet)" opens `DraftsView`: scans kept under
  a negative number until "Put it on a job" (`JobPicker`, `ScanStore.move`) moves rooms and models onto the job) opens `ScanViews.swift`, styled
  like the web screens (`Theme.swift`: K colors, KScreen/KCard/KButton/KRow): rooms list, whole-job totals, menu (copy/share text,
  ft-in or decimal, remove all; no floor plan screen, Hunter uses the 3D model), room detail (every wall, doors/windows with their wall, fixtures, baseboard, drywall,
  volume, editable ceiling height via `RoomScan.setCeiling`, notes), the 3D model (USDZ from
  `CapturedRoom.export`) in a plain SceneKit viewer (`Viewers.swift` `ModelViewer`: no AR; Angled / From above / Front), and
  `FloorPlan` (the sketch png sent to Homebase, also shown by the Floor plan button in `FloorPlanViewer`) drawn like a sketch (1 ft grid, door swings, windows,
  fixtures to size). Send uploads json + png to Homebase (each room's usdz goes to Google Drive only); the laptop files them into <job>/sketch.
  While scanning (`Capture.swift`), the controller is also the RoomCaptureSession delegate: a live card (timer, walls /
  doors / windows / fixtures found with a haptic tap on each new one, floor SF and ceiling as they fill in via
  `Measure.room` on each update), coaching from the session's instructions (no floor plan while scanning), and a
  summary with "Use this room" / "Throw away" once Apple has processed the room.
  Whole house (`CaptureMode.house`, "Scan the whole house"): one ARSession through `RoomCaptureView(frame:arSession:)`,
  "Next room" = `captureSession.stop(pauseARSession: false)` then run again, "Finish" stitches the rooms with
  `StructureBuilder` into `JobScan.houseModel` (usdz, "Whole house in 3D", sent to Google Drive too); rooms are named from Apple's
  room sections (`Measure.roomType`). A house of any size (Hunter: it "stops working and expanding the scan after a
  bit", and a restart lost the positions): RoomPlan stops adding to one room past ~30 ft / a few minutes, so
  `watchScan` ends the piece itself (210 s, 550 SF or 26 ft across) and carries on in the same ARSession; an empty
  piece is dropped and the scan goes on; "Lost my place" shows when tracking drops. Finish also saves the
  `CapturedRoom`s (house-rooms.json) and the ARWorldMap (house.worldmap) in the job's scan folder; "Keep scanning
  this house" (`HouseResume`, `findPlace`) relocalizes in that map before scanning, and the house model is rebuilt
  from old + new rooms. Untested on a phone when written. No microphone in the scanner: Hunter records the whole walk separately (he
  turned "talk while you scan" down).
  Levels, one plan per level, sizes fixed by hand, automatic cabinets and closets (2026-12-30): see "iPhone scanner" in
  docs/how-it-works-2026-12.md. Each level is a fresh scan. Untested on a phone when written.
  Photos while scanning: `CaptureController` takes a still from the scan's own camera (`arSession.currentFrame`,
  turned upright, JPEG) on the shutter button and on tap to mark. Automatic stills (every ~1.5 m moved or ~40° turned)
  are OFF (`autoPhotos`, Hunter 2026-12: they didn't work well; he takes photos in CompanyCam after the scan); kept per room (`RoomScan.photos`, Documents/scans/<job>/photos/, shown on the
  room screen). Send uploads each once to Homebase Documents (kind photo) as
  `field-photo-scan-<job>-<unix time>-<Room>-<n>.jpg`. On the PC the file sync puts them in <job>/photos/field and
  `src/workflows/companycamUpload.ts` (after each sync) sends every new field photo to the job's CompanyCam project:
  CompanyCam's API only takes a photo by web address, so a copy goes to Drive "Keystone CompanyCam relay" with an
  anyone-with-link address and is deleted once CompanyCam has processed it. Only photos arriving after its first run;
  each once (`companycam-uploads.json` in stateDir); COMPANYCAM_UPLOAD=off turns it off.
  Tap to mark (`markTapped`): a tap on the picture while scanning takes a photo with a red ring where he tapped
  (`Photo.important`, tapX/tapY) and raycasts to the thing's spot (markX/markZ): red pin + diamond on the sketch,
  "Marked important" on its page, file name `...-<Room>-IMPORTANT-<n>.jpg`, CompanyCam tag "Important". The screen
  stays awake while scanning (`isIdleTimerDisabled`).
  Photo walkthrough (`Walkthrough.swift`, instead of 360 photos, which Hunter turned down as extra steps): each
  photo keeps where the phone stood and which way it faced (scan's own frame, same as the room's outline), so each
  room's sketch shows numbered pins, a cone for the camera's direction and the path walked. `Walkthrough.pdf` makes a
  linked PDF (cover -> room sketch -> tap a pin -> photo page with a small sketch marking the spot, Back/Next/Room);
  That PDF is now the scope walk document (Hunter: "a document that sits in Homebase and can be pulled by mit if
  they need measurements or a sketch"): every room, with or without photos. Cover = whole-job totals and a table of
  rooms; each room page = its sketch with the sizes beside it (floor, walls, ceiling, perimeter, baseboard, each
  wall, doors/windows, fixtures, extras, notes). "Scope walk document" on the job's scan screen shows it (PDFKit);
  Send uploads it as `scope-walk-<job>-<stamp>.pdf` (the file sync files it in <job>/sketch).
  Straight to Drive (`Drive.swift`, `toDrive` in ScanViews): Send also puts the json, png, 3D models (usdz) and scope walk PDF in the
  job's Drive folder <job>/sketch and every scan photo in <job>/photos/field, with the phone's Google sign-in from
  Connect phone, so Claude can estimate from the field with the PC off. The folder is the job card's `folder` in
  keystone-jobs.json, else one starting with the number, else a new "<number> <name>". Adds only; a name already
  there is skipped (the PC's file sync skips existing names too, so no doubles).
- `phone/` is the Android app (a WebView shell in Java plus `assets/index.html` and `assets/app.js`; no Gradle, built
  by `phone/build.sh` with Google's build-tools). It works without the laptop: it calls Homebase, Google and Gemini
  itself with keys handed over once by `Connect phone` (`src/workflows/phone.ts`). Same rules as here: writes ask
  first, email is drafts only. `phone/keystone.apk` is the built app. Its signing key is `phone/signing/keystone.jks`,
  kept in the repo at Hunter's request so every update installs over the last one: always build with it, and raise
  `versionCode` in `phone/AndroidManifest.xml` with each release.
  Field photos (1.3.0): "Add photos" on a job opens the camera or gallery (`Bridge.addPhotos` in MainActivity.java),
  shrinks each to 2000px JPEG, turns it upright and posts it to Homebase Documents (kind photo, "field-photo-*.jpg");
  the laptop's file sync also copies those into <job>/photos/field so the estimator's photo digest sees them. Voice
  notes are "Add a note" (speech to text). Build here with the build-tools and platform zips in /opt/android
  (ANDROID_TOOLS=/opt/android/android-15 ANDROID_JAR=/opt/android/android-35/android.jar; the build lands in
  phone/build/keystone.apk, copy it over phone/keystone.apk).
  Answered on the phone first (1.4.0): every request goes through `quick(text)` in app.js before Gemini. It handles,
  with plain rules and one or two direct lookups: booking a time ("schedule a scope walk with Forbes Thursday at 10":
  `parseDay`/`parseTime`, job address as location, Yes/No card, no invites), reading the calendar for a day, tasks due,
  contact numbers/emails (`quickContact`, from the phone's contacts copy as of the last Connect phone, then Homebase),
  and job facts (lockbox/gate/alarm/parking/pets from `platform.access`, address with a maps link, stage, claim,
  carrier, amounts, PM, adjuster, homeowner). Several matching jobs get "Which one?"; anything with an action verb,
  missing a day/time, or matching no job returns null and goes to the AI as before.
- `ios/KeystoneScan` is Keystone Scan, the iPhone room-measuring app (Swift, Apple RoomPlan; project generated by
  XcodeGen from project.yml). It pairs through `Connect phone` like the Android app (same locked /pair handover,
  decrypted with CommonCrypto PBKDF2 + CryptoKit AES-GCM, kept in the Keychain), lists open recon jobs from Homebase,
  scans a room at a time (`Measure.room`: feet, floor SF from RoomPlan's floor polygon, wall SF gross and net,
  perimeter, ceiling height, doors/windows/openings, fixtures, outline) and uploads `room-scan-<job>-<stamp>.json`
  + `.png` (floor plan drawn by `FloorPlan`) to Homebase Documents (kind scope). The laptop's file sync copies them
  into <job>/sketch; the skill's `read_scan.py` reads them and SKILL.md uses them before DocuSketch's floor plans.
  `.github/workflows/ios-scan.yml` compiles it on GitHub's Macs on every push; run by hand with the Apple secrets
  (APPLE_TEAM_ID, ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8) it signs and uploads to TestFlight. No Swift compiler here:
  check a change by pushing and reading that run (mcp github actions tools).
- Walk recordings (`src/workflows/walks.ts`, Walks tab): with ffmpeg, a recording over 9 minutes is cut into 8-minute
  mono pieces (`audioParts`, 10 s overlap, in the OS temp folder, never beside the recording) and each is transcribed on
  its own with `maxOutputTokens` 65536 (one request for an hour came back short); "[Left out]" times are shifted back
  (`shiftLeftOut`). Spanish is kept word for word with "[English: ...]" on the line; leaving out is only for stretches
  surely not about the property. A piece cut off (`truncated`, finishReason MAX_TOKENS) or answered by a Lite model is
  flagged at the top of the transcript. Gemini marks stretches that aren't the walk as
  "[Left out 12:30-18:45: ...]" (`splitLeftOut` returns the `cuts` in seconds); after filing, `trimWalkAudio` cuts
  those and every silence over 4 s (kept to 1.5 s) out of the JOB's copy with ffmpeg (FFMPEG in .env or on the PATH;
  no ffmpeg means the copy stays whole and that's said). The original in the recordings folder is never touched.
  "Remove this recording" (`removeWalk`, POST /api/walks/remove) takes its notes and audio copies out of the job and
  keeps it off the list for good (works on untranscribed ones by file name too); "Trim the audio" re-runs the cut.
- Proposal amount follows the newest estimate (`src/workflows/proposalRefresh.ts`, started after each sync, not
  awaited): for jobs at Proposal Submitted, the newest estimate/agreement PDF on the job in Homebase (Documents,
  `homebase/index.json` now keeps `createdAt`) or sent to the customer (`estimate/sent`) is read with `pdfTotal`;
  if it differs from Homebase's amount (or what Keystone last wrote) a To-review card offers to update it (typed amount
  wins), asked once per file (`job.proposalRefresh`). Past Proposal Submitted nothing changes.
- Keeping prices current (`src/workflows/priceUpkeep.ts`, after each sync; only the Estimator's own commands): monthly
  `python -m estimator refresh-prices` in ESTIMATOR_DIR rebuilds the skill's price book from data/library.db (recent
  price, last used, `now_price` raised by Forefront's own yearly increase; the skill prices from `now`); a new Xactimate
  rate sheet in Downloads (`PRICELIST_<MARKET>...pdf` + its `..._COMPONENTS_...pdf` + its `..._TRADE_SUMMARY...pdf`) is
  offered on a To-review card and loaded with `import-pricelist` (the trade summary becomes labor hours / material per
  unit in references/trade_summary.csv; the market's older month is dropped). The updater keeps the PC's
  xactimate_prices.csv / component_costs.csv / trade_summary.csv through skill updates (they're to come off GitHub). The free estimate check accepts `now_price` or the median.
- The shop's overstock is the newest `.xlsx` in `inventory/` on the PC (git-ignored: its notes can name customers),
  read by `src/workflows/inventory.ts`. Keystone only reminds (job page card, `shop_stock` tool, a line in the AI's
  instructions); it never puts stock on an estimate itself.
- The Estimator can be written by Claude (Agent SDK + the skill) or, as a trial, by Gemini (`src/agent/geminiEstimator.ts`):
  Gemini gets SKILL.md word for word plus narrow tools (read/list/view/write in the job folder, run the skill's own
  scripts). No estimating rules live in Keystone either way; the same overwrite guard applies to both.
- The sub work order (`src/workflows/subReport.ts`, laid out by `scripts/sub_report.py`) is written by the everyday
  AI (Gemini) from the estimate with prices stripped, the walk transcripts, notes and photos. It never shows a price,
  and anything the sources don't settle (which walls, color) is printed as NOT SETTLED and returned as a question.
- Keeping Claude cheap and estimates right: `job_review` (`src/workflows/dossier.ts`) hands the estimator a digest made
  by Gemini (`src/workflows/jobDigest.ts`: emails/texts boiled down, a line per photo plus saved contact sheets) instead
  of every original, falling back to originals if Gemini fails. After any estimate change, `src/workflows/estimateCheck.ts`
  checks it without Claude (prices vs the skill's price files, quantities vs room sizes, Gemini read-through vs sources).
  New everyday features go to Gemini; only writing the estimate itself may use Claude.
- Hunter's Claude subscription can't run inside Keystone (Agent SDK apps need the API). The subscription route is the
  hand-off to the Claude app (`src/workflows/claudeHandoff.ts`): Keystone fills `<job>/for-claude/` with a job brief
  and the files, he drags them into Claude, and drops the results back. It's the Estimator's default "Written by".
  Better still, `Keystone for Claude.mcpb` (packed from `mcpb/` by `scripts/build-mcpb.py`; rebuild after editing) installs
  `mcpb/server/index.cjs` as a local MCP server in the Claude desktop app (`Connect Claude app` writes the config file too); it
  proxies tool calls to the running Keystone (`src/server/claudeBridge.ts`), so Claude reads the job, runs the skill's
  scripts and saves results itself. Bridge tools are estimating only; the Claude app's tool prompt is the approval.
  `.mcp.json` offers the same helper to Claude Code sessions opened on this folder (the desktop app's Code tab doesn't
  load extensions).
- Updates on Hunter's PC: `scripts/update.mjs` runs first in `npm run app` (so it runs however Keystone is launched),
  fast-forwards to origin/main, keeps hand edits that don't clash and stashes ones that do, and never blocks the start.
  It then does the same for the Estimator folder
  (`ESTIMATOR_DIR`), following GitHub's default branch, so skill changes reach the PC (a downloaded, non-git folder is
  turned into a git copy, with changed files stashed and `data/` left alone). It only acts on Windows (or `KEYSTONE_UPDATE=1`), so a developer's copy is left alone. The estimator repo is public; new
  Xactimate rate sheets are loaded on the PC from Downloads (priceUpkeep.ts) and stay off GitHub (Hunter's choice). If
  the repo is ever made private, the PC signs in once with `Connect GitHub.bat` (`scripts/connect-github.mjs`, Git
  Credential Manager); without it the updater says so and keeps the local copy. The app shows the running
  version and an "Update ready" chip (`src/server/version.ts`); exit code 75 means "restart me" to `Start Keystone.bat`.
- Automatic email drafting is OFF (Hunter, 2026-12: the free Gemini key was used up or busy when he needed it).
  `draftsOn()` in autopilot.ts: only HUB_AUTOPILOT_DRAFTS=on brings it back. With it off the autopilot asks the AI
  nothing; it still closes tasks whose email he already answered. Tasks made from new emails (`src/agent/emailTasks.ts`)
  are off the same way (HUB_EMAIL_TASKS=on brings them back). The Gmail one-line summaries stay on: he likes them. Don't add new automatic Gemini work without asking.
- Estimate file names are read in one place, `src/core/estimateNames.ts`: the customer's documents, the carrier's own copy
  ("... - For Insurance - ..."), "<Last> - Supplement Request <n>.pdf" (never the job's amount) and "<Last> - Production
  Handoff.txt". The skill's scripts an AI may run are in `src/agent/skillScripts.ts`. render.py makes nothing when it finds
  something WRONG: show Hunter its lines, never report the old PDFs as new. `estimateCheck.ts` uses the skill's
  check_estimate.py, and its own copy only when that can't run.
- The skill's fourth PDF, "<Last> - Itemized Estimate.pdf" (Forefront's own line-item layout, which replaced the
  Xactimate Estimate in emails), is tracked like the other estimate files (files.ts, studio.ts DOCS, guard,
  driveHandoff). Since 2026-12 (Hunter) it is what adjusters get: send-off and the supplement template attach `lineItems` (Itemized, else Xactimate for older jobs); `pdfTotal` reads its "Total Estimate <amount> <O&P> <total>" line by the last figure.
- Before every brief, `src/workflows/autopilot.ts` does what Keystone can itself (Gemini only, draft-only tools):
  closes tasks already done, drafts ONLY replies to emails waiting on Hunter and email-only tasks (no unasked-for
  follow-ups/check-ins/walk emails; Hunter found ~50 drafts a day far too many), at most HUB_AUTOPILOT_MAX (3) a day
  across all briefs and never a second one for a job with an unsent Keystone draft, and queues Homebase steps as
  Yes/No cards; the brief lists only what's left, grouped. The brief itself never drafts (`createGeneratedDraft`
  refuses "Morning brief" / "Plan my day"), and its "On the calendar" lines are information, with no tick box. Task titles are "Job name - what to do"
  (`src/workflows/taskTitle.ts`, job number in the notes). A brief line that is a Google Task takes its ticked state
  from Google, so a tick anywhere shows everywhere.
- Task check (`src/workflows/taskCheck.ts`): before each brief and from "Check my tasks" (POST /api/tasks/check),
  every open Google Task is matched to its job (number in notes/title, or the "Name - ..." prefix) and judged:
  rules for closed/retired jobs and duplicates, then Gemini with each job's facts (stage, PM/estimator from Homebase,
  estimate sent, last contact, recent log) for done / not_mine (PM's production work once won) / outdated / fix.
  Changes come as ONE card (To review when automatic; typed "keep Morris" or "keep 2" spares some); closing only ticks
  the task off with the reason in its notes, never deletes. Kept tasks aren't asked about again until they change;
  flagged tasks are left out of the brief until answered. Email-made tasks (`src/agent/emailTasks.ts`) are only for
  asks put to Hunter himself, and not production work on a won job unless he's named.
- ITEL reports (`src/workflows/itel.ts`): the job review searches the job's email for them, saves PDFs to
  `files/ITEL/` with a Gemini summary (material, rooms, matched product, unit price, installed or not), and the
  estimators are pointed at the skill's "ITEL pricing" rule (in the skill, not here). The free check validates
  `price_source: "itel"` lines against the reports.
- API budget (`src/workflows/spend.ts`; its chip at the top of the page is switched off, `SHOW_BUDGET_CHIP`, at Hunter's request): every Claude run's `total_cost_usd`
  is tallied per month in `.hub/spend.json` (Gemini is free, so it isn't on the budget any more); Hunter sets a
  monthly budget and sees what's left. No API reports prepaid credit
  left. With `ANTHROPIC_ADMIN_KEY` the panel also shows Anthropic's own month-to-date cost
  (`src/connectors/anthropicCost`, cost analytics API) and uses the larger figure. Past the Claude budget, the
  Estimator asks before a paid Claude run. Record the cost of any new Claude or Gemini call path the same way.
- The Gmail tab's compose box (`mkEditor` in `src/server/ui.html`, `src/workflows/compose.ts`) is one editor used three
  ways, as in Gmail: the New Message window, a reply typed at the bottom of the conversation, and a draft opened again
  (a draft inside a conversation opens where it sits; a draft on its own opens in the window). Recipients are chips,
  the body is formatted HTML (`DraftInput.html` / `quoteHtml`; `messageHtml` puts the signature above the quoted
  original), files come from the job folder or the PC (POST /api/mail/upload). It saves itself as a Gmail draft two
  seconds after typing stops and on close (POST /api/mail/compose/save, same draft updated each time); Send asks on a
  card at once while the draft is saved behind it (skipped when it's `unchanged` since the last save), then sends that
  draft (POST /api/mail/compose/send). Saves don't emit "mail changed", and the reader
  isn't redrawn while a reply is being typed (`readerBusy`).
- Job page "Email ▾" menu (`emailMenu` in ui.html, `src/workflows/emailTemplates.ts`, GET /api/jobs/:n/templates and
  /template/:id): Blank, the skill's send-off dialog, and everyday emails filled in from the job in Hunter's wording
  (hand-off via `handoffBody`, scope walk, homeowner and adjuster follow-ups, ask for the approved estimate, supplement,
  agreement + deposit), stage-fitting ones first; adjuster emails follow the carrier rules; the estimate folder's PDFs are
  attached. Opens in the compose window as a draft. Rewordable in <data>/email-templates.json ({first}, {street}...).
- Homebase log copies (a message sent only to office+<job#>, no Cc: `isLogCopy` / `isHomebaseLog` in
  `src/workflows/inbox.ts`) are left out of every Gmail tab list (pages topped up from the next one) unless the search
  names "office"; inside a conversation the thread is summarised by its real emails (`GoogleGmail.summary`), the Sent
  list drops threads that are there only because of a copy, and the reader doesn't show the copies.
- Drafts open in Keystone: a draft made for something Hunter pressed (Send-off, Estimator: `OPENS` in generated.ts,
  `hub.onDraft` -> "draft-open" event -> `openMadeDraft`; the Ask box's in `onAnswer`) opens in the compose window via
  `reviewDraft` (one at a time; the rest wait in AI drafts with a notice). Background drafts don't pop up. The
  dashboard's draft rows open AI drafts in the Gmail tab, never gmail.com.
- Every Estimator writer can make Gmail drafts (never send): Claude through the hub tools, Gemini via
  `gmail_create_draft` in `HUB_TOOLS`, the Claude app via `keystone_create_draft` on the bridge.
- Proposal Submitted status (`src/workflows/statusUpdates.ts`): the "Proposal Submitted Notes" card on a recon job's
  Dashboard is Homebase's hold-notes (`GET/POST /projects/:id/hold-notes`; its own list, not job notes; POST only on a
  Reconstruction job at Proposal Submitted). Keystone ADDS a dated one- or two-sentence current status there for
  coworkers and never deletes or edits older notes (Hunter's call). Gemini writes it from the job's timeline, only when
  something new happened; one card OKs every job's note ("Williams: new text" / "skip Williams" in the reply box).
  Runs a few minutes after the first start of the day and after the morning brief; also the Dashboard's Update
  Homebase notes button, the `homebase_status_updates` / `homebase_set_status_update` tools and POST
  /api/status-updates. The older field-based path stays only for a Homebase connection without the card.
- Project hand-off (`src/workflows/contractSigned.ts`, with each inbox check and the dashboard's "Check now"): drafted
  once a job is SIGNED (Homebase's "Your signed ... agreement — <address>" confirmation from office@, a signed date
  in the Homebase job, or the job at Job Prep or later) AND the DEPOSIT IS PAID (`job.contract.depositPaid`, read at
  each pull by `contractOf` in the Homebase API connector, which searches the job for deposit/signed fields and keeps
  what it read in `contract.fields`; or Job Prep or later). Only jobs in `REVIEW_STAGES` (Proposal Submitted, Job
  Won, Waitlist, WA/Contract Sent, Job Prep) are drafted for. It goes to the signer (else the customer) with the
  job's PM from Homebase copied (else HANDOFF_PM_NAME / HANDOFF_PM_EMAIL; another PM is first@forefrontteam.com and
  named instead of "she/her"), Hunter's own wording (`handoffBody`, ending "Thank you,"), never sent. Hand-offs
  already in Gmail (sent or drafted, by the homeowner's address) are never repeated. `handoffReview` feeds dashboard
  card 05 "Hand-offs to the PM" (sent / draft waiting / ready / waiting on deposit / not signed) and reminder kind
  `handoff` in the brief until it's sent. State in `.hub/contract-signed.json` (first run reads a year back).
- Calendar event Location autofill (`src/workflows/places.ts`, GET /api/places, the drop-down under `#ev-loc`):
  job addresses first (found by street, job name or number), then locations used on recent events, then map
  addresses from Photon (`TravelClient.suggest`; Nominatim forbids type-ahead use). No key, no AI.
- The calendar is worked by hand like Google Calendar (pointer handlers on `#cal-body` in `src/server/ui.html`):
  drag across empty time to make an event that long, drag an event to another time or day, drag its bottom edge to
  resize, drag a chip to another day in Month; 15-minute steps. A move saves at once (PATCH) with Undo in the notice;
  a plain click still opens the event. Events on calendars that aren't writable don't drag.
- Speed with the jobs in Drive: `JobStore` (src/core/job.ts) remembers the root listing (5 s) and each parsed job.json
  (re-read only when its mtime changes, checked at most every 2 s; its own writes update it) and hands out copies.
  Opening an email (`mailThread` in main.ts): contacts are saved after the reply, Homebase's job lookup is remembered per
  thread and never waits over 2.5 s; the Gmail list starts loading a thread when the mouse rests on it (`threadFetch`).
- Jobs closed in Homebase drop out after `RETIRE_DAYS` (30): the sync stamps `closedSince` on a local job Homebase no
  longer lists as open (cleared if it reopens); `hub.jobs.active()` (used by the sync, reminders, dashboard, mail By
  job, places, travel, inbox matching) leaves retired ones out. The folder stays; `jobs.list()` still has them.
- "Fix in Homebase" (`homebaseFixes` in `src/workflows/reminders.ts`, reminder kind `fix`): an insurance job with no
  adjuster email (or one only Keystone found in the emails), a proposal sent while the stage is still pre-proposal,
  a signed agreement on a job not yet Job Won. Every item has a "Fix it" button: wrong-stage items carry `toStage` (the
  stage route, which asks first); adjuster items carry `fix: "adjuster"` (POST /api/jobs/:n/fix-adjuster,
  `src/workflows/adjusterFix.ts`: the job's threads plus emails naming the claim number, `guessAdjuster` (claim number,
  carrier domain, or an insurer / adjusting-firm domain, `INSURER`), phone from their own signature
  (`signaturePhone`), then `setAdjuster`'s Yes/No card, which reads the job back from Homebase to confirm). Whether the
  item shows is decided by `job.homebaseAdjuster` (what Homebase itself has, set at each pull and after a confirmed fix),
  not the job's own `adjuster` (that can come from the emails). Not found: a notice says so and ✕ removes the item.
- CompanyCam link (`pickProject` / `projectConflicts` in src/connectors/companycam): the job's street (house number +
  street word, the unit when a building has several) decides; a project named for the job number counts only when it
  isn't at another street (a bare number can be someone's street: "Huffor - 3270 Centennial Blvd" isn't job #3270).
  Each pull re-checks a saved link and drops one at another address; "Wrong CompanyCam?" on the job page (POST
  /api/jobs/:n/companycam) sets it by hand, `companycamPinned`, never changed after.
- Pop-ups (question cards, the notice at the bottom left, game toasts) name the job, not its number: `jobNames` in
  `src/server/ui.html` turns "#3212 Gorrell" and a bare "#3212" into "Gorrell" (the number stays only when two jobs
  share a name or Keystone doesn't know the job). Write messages with `#<number>` as before; the page swaps it.
- Job labels (`src/core/jobLabel.ts`, `label` on GET /api/jobs, `jobLabel()` in ui.html): a property-management job or a
  customer with more than one open job reads "LCP Development: 5925 E Evans" / "McCandless: 19 Foxtail" (street type
  dropped), plus "#302" when two share a street, plus the job number only if still tied. Menus and pop-ups use it;
  `job.name` (folders, matching, emails) is unchanged.
- Cards from background work wait in "To review" instead of popping up: code run inside `asLater()`
  (`src/core/approval.ts`) asks with `later: true` and a 3-day wait instead of 15 minutes. Wrapped: the proposal
  check, auto-run Proposal Submitted Notes, the brief's Homebase steps, Claude's results from Drive. The page shows a
  "To review (n)" chip (once a day a notice says so); clicking goes through them, Later (or Esc) puts the rest back.
  Cards from something Hunter pressed still pop up at once. New background card sources: wrap them in asLater.
- Question cards take a typed answer as well as Yes/No (`#ap-reply`). `confirm` treats a typed answer as no and the
  page sends it to the Ask box as an instruction; callers that can use it call `confirmOrReply` (e.g. the status
  card: "Williams: new text" or "skip Williams").
- Game mode (switch in the corner controls; per browser, `localStorage hub:game:*`): `src/server/game.js` restyles
  the page (pixel fonts, starfield, RPG dialogs, tabs renamed HQ/Quests/World Map/The Forge/...), adds a HUD, a Quest
  Board on the dashboard, a World Map level path on jobs, pop-ups, level-up/boss screens and optional WebAudio sounds
  (off by default). Icons/badges are hand-drawn text grids inside game.js; the builder, bosses, town buildings and town
  music come from Hunter's Little Town game (only its own art) via `scripts/build-game-art.py` into `src/server/game-art/`
  (served at /game-art/, credits in its CREDITS.md). The town grows one building per level. Scoring is
  `src/workflows/game.ts` via GET /api/game: XP only from what Keystone already records (job log lines matched by
  `RULES`, estimate PDFs rendered, brief ticks), each event counted once by id into `.hub/game.json`, with daily caps;
  quests, a boss (longest-waiting job; actions on it are hits; beaten when it leaves the waiting list), badges,
  streak. It never changes what Keystone does. New kinds of work: add a RULES line for the job-log text they write.
- iPhone auto-backup (`src/workflows/autoBackup.ts`, `src/connectors/iphoneBackup`; after a backup the texts are read at once with `syncTexts`, and if the backup Keystone reads is still the old one that is said with both folders; `findBackup` on one phone's folder also reads its dash/no-dash twin beside it): every 5 minutes, if a phone is
  plugged in by cable and the newest backup is over 3 hours old, Keystone runs `pymobiledevice3 backup2 backup` (a
  private venv in `.hub/iphone-tools`, installed on first use) into the folder Apple Devices uses. Clicking the Texts
  chip does it now (POST /api/texts/backup). IPHONE_AUTO_BACKUP=off turns it off. Untested against a real phone on
  Windows when written: failures are said once and retried hourly; Apple Devices' Back Up Now is the fallback.
- Drive hand-off (`src/workflows/driveHandoff.ts`, `src/connectors/drive`): for writing estimates in a Claude chat that
  can't see the PC (Claude Code on the web). "Send to Claude chat" on the Estimator's hand-off panel uploads the
  hand-off package plus Request.md to Google Drive "Keystone hand-off/<job# name>/for-claude"; Claude saves PDFs and
  estimate.json in ".../from-claude"; Keystone checks every 2 minutes (or "Get what Claude made"), asks before
  replacing an estimate (old one to estimate/revisions) and runs the free check. The root folder lives in Hunter's
  personal Drive and is shared with Keystone's Google account, hence the full `drive` scope (re-run Connect Gmail).
  When the job folders themselves are in Google Drive (`jobsInDrive`: JOBS_ROOT under "My Drive"/"Shared drives", or
  JOBS_IN_DRIVE=on), nothing is uploaded: the package and Request.md go in <job>/for-claude, Claude saves in
  <job>/from-claude, and Keystone picks them up from the synced folder (Tracked.mode "local"; no Drive permission needed).
- Data in Google Drive (`src/cli/driveData.ts`, `Move data to Google Drive.bat`): Google Drive for desktop syncs a
  "Keystone" folder; JOBS_ROOT points at Keystone/Jobs and HUB_DATA_DIR at Keystone/Data (`cfg.stateDir`). Keys and
  logins (.env, auth/) and machine-only files (`cfg.localDir` = .hub: iphone-tools, update.json) never go to Drive.
  The move copies file by file without replacing anything already in Drive and deletes nothing; names Drive's G:
  drive refuses (trailing dot/space, device names) get a safe one and a failing file is listed, not fatal (over 20
  failures and it doesn't switch). Every file/folder name Keystone makes goes through `safeFileName`
  (`src/core/fileName.ts`) for the same reason. `src/workflows/inUse.ts` stamps
  keystone-in-use.json so a second PC opening Keystone on the same data gets a warning (one PC at a time).
- Drive as the shared job database (`src/workflows/jobCards.ts`): each pull saves the job's access codes, team, money
  and people into job.json (`accessOf` in the Homebase API connector); after every sync `writeJobCards` writes
  <Jobs>/keystone-jobs.json (every open job's card in one file) and <job>/job-card.md (for Claude), only when changed,
  and `readPhoneInbox` logs each new <job>/phone/*.json once. The phone (1.5.0) reads keystone-jobs.json from Drive
  with its Google login (`driveCards`, kept 10 min), answers from the card first and asks Homebase only when the card
  lacks it, and saves every note and call it makes as a new file in <job>/phone/ (`phoneSave`), never editing.
  Needs the Keystone folder shared with Keystone's Google account (it is) and the token's drive scope; without
  them the phone quietly uses Homebase. Homebase stays the official record.
- Dashboard clean-up: "Needs you" is `dashboardItems` (the brief's own filter, minus "stale", "log" and "upload") minus
  what Hunter took off with ✕ (`src/workflows/dismissed.ts`, key kind:job:title, also left out of the brief; a new
  title is a new item), five rows a group with "Show more". Rows carry a doing button (Reply, Book the walk opens a
  prefilled calendar event, Start estimate, Review & send opens a draft in the compose window via `reviewDraft`, Move
  to ...). The calendar (`src/workflows/calendarJobs.ts`, after each sync) matches Hunter's events to jobs (#number,
  street, name): a past walk sets `calendar.walkedAt` (logged once; no more "set up the walk"; "Fix in Homebase:
  walked, stage still Lead → Estimating"), any past event counts as contact, a booked one is `calendar.nextAt`.
  `src/workflows/replyCheck.ts` drops waiting emails that need no answer (thanks/OK, automatic and automated mail by
  rule, the rest by the free AI once per email, kept in `job.replyCheck`). Tasks show overdue, today and this week;
  later and undated fold away; tasks the task check flagged are left out. The Hand-offs card's rows have Review & send
  / Draft it now.
- Ten days and it's off the list (`SIT_DAYS`, HUB_SIT_DAYS, in reminders.ts): unsent send-off drafts leave the brief and
  dashboard, a text waiting on an answer stops counting, tasks due 10+ days ago (or undated and untouched 10 days,
  `sittingDays` in taskCheck.ts) leave the dashboard, brief, autopilot and phone and the task check offers to tick them
  off (its one card); Keystone's own reply drafts unsent 10 days are deleted from Gmail after each sync
  (`clearOldDrafts` in generated.ts; hand-offs, send-offs and the Estimator's drafts are kept, his own never touched).
- Waiting on insurance (`waitingOnInsurance` in `src/workflows/reminders.ts`, dashboard card 03): every claim job whose
  estimate is with the adjuster (`adjusterReview`), quietest first, with the adjuster's phone/email. Nothing is drafted
  (the automatic adjuster check-in emails stay off). The job cards carry `insurance.waitDays` for the phone.
- Covering for the PM (`src/workflows/covering.ts`, GET/POST /api/covering, dashboard card 04 "Covering for Shannon"
  with Turn on / She's back): while on, her jobs (Homebase PM = HANDOFF_PM_NAME, or won with no PM) are listed with
  who's waiting first; `coverNote` tells the task check and email tasks her production work is Hunter's for now, and
  `briefItems(..., { coveringPm })` keeps those follow-ups in the brief. Never writes to Homebase on its own.
- Texts (`src/workflows/texts.ts`, work phone: every text is work): each sync reads 90 days from the iPhone backup,
  files job texts to <job>/notes/texts.json + texts.md (readable, a heading per day; job-card.md points at it), and
  writes EVERY conversation as one file per person in <Jobs>/Texts/ with Texts/README.md (newest first, number, jobs),
  so any Claude chat that sees the Drive folder can read them. Only rewritten when changed.
- Phone My day has the dashboard's clean-up (`dayList` in app.js): leads walked or booked (the job card's `calendar`,
  or a today/tomorrow event naming the job) and email needing no answer (`noReply`: the same plain rules, then the card's
  `replyCheck`) drop off; ✕ takes a line off for good (`removeItem`, "dayRemoved", 60 days; a changed line comes back);
  kinds taken off on the laptop ride along in the card's `dismissed` (cards are rewritten on each ✕ there).
- Phone home (1.6.0): `homeSummary` adds an at-a-glance strip under the greeting: next appointment with a Map button,
  the top three of My day, and claims quiet 7+ days (from the Drive job cards) with a tap-to-call for the adjuster.
- Keystone Scan without a paid Apple account: every push to main builds an unsigned KeystoneScan.ipa onto the GitHub
  release "keystone-scan" (public repo; https://github.com/Hpatter9/forefront-hub/releases/tag/keystone-scan). Hunter
  installs it from Windows with Sideloadly and his own Apple ID; Apple limits such installs to 7 days (re-install or
  Sideloadly's auto-refresh). The TestFlight path stays for if he ever gets the developer account.
- Gemini runs on ONE key, the free one (GEMINI_FREE_API_KEY; GEMINI_API_KEY only when there's no free one, flagged in
  the status line). `FreeGemini` (`src/connectors/gemini`) reads Google's model list for the key once a day, ranks it
  best first (`rankGeminiModels`: Gemini 4 / Pro class, then Flash newest first, then Flash-Lite; no speech, image or
  agent models) and every request walks down it: a model over its free limit, busy, silent for 60s, retired or not on
  the free tier is skipped and left resting (`restFor`: until the daily reset at midnight Pacific, minutes when only
  busy). A request whose model name contains "lite" is a quick job and uses the Flash-only ladder. No paid key, no
  models picked by name, no Gemini spending (the budget panel is Claude only).
- Homebase team (`src/workflows/teamFix.ts`, Hunter's rule): every open recon job has Hunter (`cfg.homebase.me`) as
  Estimator and Shannon (`cfg.handoff.pmName`) as PM. After each sync `fixTeams` lists the jobs that differ on ONE
  To-review card ("skip <name>" spares some; a No isn't asked again until the list changes, `.hub team-fix.json` in
  stateDir), then `updateFields` sets only the wrong fields and reports any Homebase refuses. Dashboard "Homebase team"
  group / POST /api/team/fix asks at once. Proposal Submitted Notes cover jobs where Hunter is in any role or the
  estimator is blank (some had none, so they were skipped).
- Estimator tab = the Drive hand-off only (Hunter's call): job picker, documents, "What Claude gets", and one panel:
  1. DocuSketch files (dropped on the tab or "Add DocuSketch files": POST /api/studio/:n/upload with `x-place: sketch`
  → `addFile(..., { docusketch: true })` puts PDFs/images/zips in sketch/, Keystone's own estimate files still go to
  estimate/), 2. what he wants (`HANDOFF`) + a note, 3. Send to Claude chat / Get what Claude made. The in-app writers
  (Claude API, Gemini) and the manual copy-and-drag steps are gone from the page (their server code still exists).
  Request.md and the skill tell Claude: results go to the job's Drive folder (from-claude), never committed or pushed.
  The buttons say "Send to AI" / "Get what the AI made" (Hunter also uses ChatGPT and Antigravity with the same skill;
  folder names for-claude/from-claude stay). "Add to the estimate" (and "Revise") on a job that already has an
  estimate send only what's new: `drive-handoff.json` keeps every file handed over (path -> sha1, `sent`), the
  package skips unchanged ones (estimate.json and the estimate's sketch pages always go), the brief keeps only items
  dated since the last send, and Request.md lists what was sent before ("Sent before, not repeated").
