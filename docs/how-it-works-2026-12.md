# How it works since the December 2026 fixes

By area. Where this differs from an older line in CLAUDE.md, this is right.

## Homebase amounts, cards, send-offs, hand-offs

Replace or add in CLAUDE.md:
- Proposal cards (proposalSent, proposalRefresh, sync): one open card per job (`claimCard`), all jobs asked side by side, each answer saved at once. A typed answer counts only when it reads as an amount (`typedAmount`, `askAmount`); unclear or far-off answers are asked again. Homebase is read again after the answer: past Proposal Submitted nothing is written, and a changed amount brings a fresh card. Older estimate emails on a job are 'superseded' once the newest is dealt with. An amount not read from the PDF that was sent is labelled so on the card.
- Send-offs: `checkProposalsSent` calls `sync(hub, n, { auto: true })` as soon as Sent mail shows one went out, so the Homebase card (in To review) comes without the brief or AI. A No is remembered (`sendoffNo` in proposals-sent.json). Past Proposal Submitted it is only marked logged.
- proposalRefresh: each total is asked about once, here or on the 'Estimate sent' card (`job.proposalRefresh.key` ends in the total).
- Job totals: use `hub.skill.jobTotal(estimate.json)` (base scope, or all units added up when "units": true). Never fall back to `job.estimate.total` when an estimate.json exists.
- Cards: `confirmOrReply` returns `expired: true` when nobody answered. That is not a No and must never be saved as one. Answering a card that is gone returns HTTP 410 {error}.
- Typed job names on cards go through `src/workflows/jobPick.ts` (label, number or name). If any part isn't understood or fits two jobs, write nothing and ask again.
- Homebase team: jobs skipped or refused are remembered per job (`skipped` in team-fix.json) until their team changes.
- Project hand-off: tracked by job (office+<job#> copy, else Keystone's draft record). The customer's address counts only when it can't be another of their jobs (replaces "never repeated, by the homeowner's address"). Unclear ones and drafts Hunter deleted are made only from 'Draft it now' (POST /api/handoffs/check {job}). If Gmail can't be searched, nothing is drafted.
- DocuSketch links need the job's house number in the project name. Access codes cleared in Homebase clear here too. The access notes are written as `accessNotes` and read back as `otherAccessNotes` (`accessOf`, `readField`, app.js `ACCESS_AS`); they show under Site access, on the job card and on the phone.
- Homebase API: every proposal or stage write has its own Idempotency-Key, reused only for a retry of the same write within 10 minutes of getting no answer.

## Email

- Which emails need no answer: `justThanks` (`src/workflows/replyCheck.ts`) counts only a thank-you or okay with no request in it and at most a name left over; everything else goes to the AI check. `phone/assets/app.js` has the same rule word for word (a test compares them): change both.
- Gmail connector: `search()` describes a thread by its newest real email (no unsent drafts, no office+ log copies); a query with in:draft still finds drafts. `toMessage` joins text written around photos, numbers repeated attachment names, and returns `replyTo` and `inline` (pictures by Content-ID). Read addresses with `emailOf` / `splitAddresses` (mime.ts), not a new pattern.
- Pictures inside emails: the page swaps `cid:` for the picture to show it (`picsIn`) and back before saving (`picsOut`); the compose body's `inline` list sends them along. png/jpg/gif/webp/bmp only, never SVG.
- The Gmail list refreshes (`freshenMail` in ui.html) every minute while it's on screen, compose window open or not, and at once on coming back to the tab or window. Drafts shows every Gmail draft, office+ ones too; AI drafts only those Keystone made, and says so.
- Draft attachments are kept in `draft-attachments/<draftId>`, with `.message` naming the Gmail version they came from; a different version means they're fetched fresh. Call `forgetDraftFiles` after a draft is sent or deleted.
- Auto-filing (`autoFile`): change inbox.json only through `change()` (re-reads it first). An email that fails 3 checks goes to Emails to file with `why`. An email naming several open jobs is never filed automatically. `lastChecked` is set only after a complete check; `threadsSince` looks back 3 to 30 days through every page (Selections too).

## Server and state files

Add:
- Keystone's own JSON state files go through `src/core/jsonFile.ts`: `readJson(path, fallback)` (missing = fallback; damaged = put back from `<name>.bak`, or kept as `<name>.damaged-<time>`) and `writeJson(path, value, indent?)` (temp file + rename, retries while Drive locks it, keeps the .bak). Never `try { JSON.parse } catch { return {} }` followed by a plain write. job.json has the same protection inside `JobStore` (`job.json.bak` follows about 10 s after a change); one bad job.json leaves out only that job and is said once (`onProblem`, `problems()`).
- The local server (`src/server/guard.ts`) refuses requests whose Host isn't this computer on its port, or whose Origin / Sec-Fetch-Site is another website. The Claude app's helper sends neither header and passes. The front page can be opened from a link, never inside another site's frame.
- Every file sent to the browser goes through `sendFile` (`src/server/sendFile.ts`): PDFs, common images, audio and plain text/JSON open; everything else, .html and .svg above all, only downloads (nosniff + sandbox). Never write a Content-Disposition or pipe a file by hand.
- Wrap a new timer in main.ts in `safely("name", fn)`. Once running, uncaught errors are logged and Keystone keeps going.
- POST /api/approvals/:id returns 410 `{error}` when that card is no longer open; the page shows the text.
- `test/server.test.ts` starts the real server (HUB_PORT=0 picks a free port, printed on the "running at" line).
Change, in the phone notes on Connect phone:
- `Connect phone` hands the locked setup only to the one device Hunter answers Y to in its window, at most 5 times (a mistyped code asks again), says who asked, and closes 3 minutes after the last fetch or at 15 minutes. The code stays 6 digits (the phone app checks for exactly 6); the rounds (2,000,000) travel with the package.

## Desktop page

Add:
- Typed text on the desktop page (`ui.html`): anything that redraws a part with boxes in it goes through `keepTyped(root, draw)` (or `takeTyped` when it waits for data). The open job is redrawn by `refreshJob()`, which waits while he's typing. Notes, replies and logged calls are kept per job (`keepNote` / `postNote`, localStorage `noteText`) until their task is done and not `declined`; the Estimator note is kept in `hoNotes` until Send to AI is done. `whenDone(taskId, fn)` runs when a task ends.
- An email Gmail won't save is kept in localStorage `mailUnsaved` and comes back on screen or behind the "Email not saved (n)" chip (`putUnsaved`, `bringBack`).
- Dialogs: Cancel and Delete are `type="button" data-close="..."`, so Enter always presses the real button. A failed save calls `reopenBox`.
- Dashboard "Finished, not sent" (`finishedNotSent`) has Send, which opens the send-off. Follow-up rows and Waiting on insurance open his email templates (`openTemplate`), never the AI.
- `test/desk-page.test.ts` runs the page in Chromium against a mock server; it is skipped with a warning when no Chromium is installed. `DESK_UI=<file>` tries another copy of the page.
Change:
- Activity box: folded by default. When folded, a problem with something he pressed also shows as a notice.
- Top menu: one line, icons only when narrow (`fitMenu`). Colors, Menu, text size and Game mode are behind the Settings button (the Game mode line that says "switch in the corner controls" is now "under Settings").
- "Waiting on insurance ... Nothing is drafted": still nothing automatic, but "Write check-in" opens his own template.

## Send to AI, walks, price lists

Drive hand-off (replace the matching parts of the Drive hand-off and Estimator tab notes):
- `drive-handoff.json` keeps per job what was sent (`sent`, `seen`) and what is `pending`. Files, texts and notes sent count as "Sent before, not repeated" only once estimate.json has changed since; until then every send repeats them. Older records are judged by the estimate's date against `sentAt`.
- Keystone checks every 2 minutes, but in the background waits until from-claude has been quiet 5 minutes (`SETTLE_MS`); "Get what the AI made" doesn't wait. One card per job; an open card never holds up other jobs, and state is re-read and merged for that job after an answer. An expired card is asked again (`askCard`: yes / no / expired).
- With the job folders in Drive, every open job's from-claude is watched, sent from this PC or not. Leftovers there on the first run aren't asked about; the button still brings them in.
- The request names only what's really attached. Convert sends the Xactimate PDFs in files/; Revise / Add / Agreement send the estimate PDFs when there's no estimate.json. Newest iPhone scan and scope walk PDF go first; the brief lists everything left out.
Photo sheets (jobDigest.ts): 96 photos at most, IMPORTANT first, then phone photos, then the rest; a phone photo also in CompanyCam shows once. Sheets are made without the AI too (`described: false`), and the brief says how many didn't fit.
Estimate check (estimateCheck.ts): the facts come from the skill's own check_estimate.py (`hub.skill.checkEstimate`); Keystone adds only the ITEL reports, repeated lines and the count of matching prices, so nothing is said twice. Without Python or with an older skill it falls back to its own `checkFacts`. An ITEL line may be the report's price alone or plus the list's install-only item ("... per specs from ind..."), SF or SY. WRONG lines set `blocked`: Hunter gets a notice that the documents can't be made yet. The newest check is shown in full under the hand-off steps on the Estimator tab (`showEstCheck`). An estimate.json coming back over the one on the job is checked first, and its WRONG lines are on the "Claude finished" card.
In that fallback, a "... Labor Minimum" below the list is right when its note reads "$<list minimum> less $<labor>" and adds up; Keystone only checks the sum, the rule is the skill's. The price book's old "<trade> labor minimum" is a "look" when the list has its own. An ITEL report not summarised yet is a "look", not "missing".
Supplement: "compare with the carrier's estimate" is a hand-off choice. It sends the carrier's PDF (files/, email/ or sketch/, by name; never our own Xactimate layout, an invoice or a report), our estimate, supplement.json and the last Supplement Request, and doesn't count as a new estimate. Only that request mentions supplements. Every request that prices or builds asks the price-changing questions first.
Price lists (priceUpkeep.ts): only the newest month per market is offered, never paired with another month's components or trade summary. Marked loaded only after it loads; a failure shows on screen and is offered again a day later. Between lists the skill itself raises list prices 0.2% a month (its price_lookup.py; never here), and `correctFromNewerEstimates` runs `newer-prices <jobs folder>` weekly in the background: Xactimate PDFs on a newer month of a loaded list, agreed by two jobs, into the skill's price_updates.csv (PC only). `checkFacts` accepts anything from the printed price to that raised one (`raisedBy`).
Walk recordings (walks.ts): same-minute recordings get "(2)" names. ffmpeg runs in the background, and the trim always starts from the original recording (an already cut copy only loses silences). The list is re-read before each save, so what Hunter does meanwhile stands. A used-up Gemini limit waits for the reset and doesn't count toward the six tries; finished pieces wait in `<stateDir>/walks/pieces` for up to 14 days.
Homebase files that share a name each keep their own file: the date in front, then "(2)".
`hub.notice?.(msg)` shows a message on screen; `hub.say` only reaches the activity log.

## Dashboard, texts, calendar, tasks, CompanyCam

Replacement / added notes:
- Dismissed (`dismissed.ts`): a reply's key also has the email's time (kind:job:title|at), so a newer email in the same conversation shows again. Older saved keys hide what had arrived by the time of the X. The phone gets `repliesGoneAt` on the job card, never a bare "reply" in `dismissed`.
- Waiting on Hunter (`waitingOn`, `pulse` in reminders.ts): cleared only by Hunter's own note/call/email, a coworker's email to that same person, or a text to that same person (`texts.toWhom`). `texts.waitingAll` holds one unanswered text per conversation, one dashboard row each. Thanks/OK, emoji and reactions need no answer (`textNeedsNoAnswer`).
- Texts: each sync reads 90 days but nothing older is removed; job files and <Jobs>/Texts keep earlier texts, and an empty or new phone erases nothing. Group texts (`JobText.group`, `nums`) are one conversation, with a "Group - ..." file. Jobs closed over 30 days don't take part in filing texts or in "shared address" checks.
- Codes in texts (`src/workflows/textCodes.ts`, after each sync, plain rules, no AI): `codesIn` finds lockbox, door, gate and alarm codes (also a bare number answering "what's the code?") and hidden keys in the last 14 days of texts; the job is the one the text names, else the sender's. Codes already on the job in Homebase are never asked about; the rest go on one To-review card and are saved to `lockboxCode` / `gateCode` / `alarm`, with the text quoted in `accessNotes` (an old code moves there). Each text is asked about once (`text-codes.json` in stateDir). Sign-in codes are never touched. No job named: a notice only.
- Finished, not sent: `finishedNotSent(hub.jobs)` = open jobs with a customer estimate PDF in estimate/ and no sign it went out (sendoff.sentAt, estimate/sent, proposal state). Dashboard data `finishedNotSent`; reminder kind `send` is for the brief only.
- Calendar: only events on Hunter's OWN calendar say what he did or will do, or move a job (`myEvents`; Hunter 2026-12: a coworker's walk was taken for his, because Google's `self` guest is the owner of the calendar read, not Hunter). Never use `hub.calendar.events()` for that. Walks follow the calendar inside the days read (moved or cancelled = `walkedAt` cleared, logged); older ones stay. If his own calendar can't be read, nothing changes. "Scope" alone in a title isn't a walk.
- Streets: always compare addresses with `streetKey` / `onStreet` (`src/core/street.ts`; small copy in phone/assets/app.js, keep the two alike).
- Task clean-up card: `readKeep` reads "keep 2 and 3" / "keep Morris and Belvill" / "keep 2-4" / "keep all"; anything unmatched changes nothing and says so. An expired card is not a No. One background card at a time.
- Covering for the PM: only production stages; Qualify through Proposal Submitted and Supplement are always Hunter's.
- CompanyCam upload: outages (5xx, 401/403/408/429, network) never use up tries; only other 4xx refusals count (`refused`, 3). The relay copy is recorded before use and deleted on failure; strays over a day old are swept daily. Same photo = same `-id<8 hex>`, else same content or same scan name without " (1)"; once per job.
- Job cards: rewritten only when something besides the sync time changed; times are Denver.

## Updater and Gemini

Gemini bullet, add: Only a model that really can't answer is rested (`blameFor`): no internet rests nothing and stops at once ("Couldn't reach Google", retried by llm.ts); a blocked, too-long or cut-off request goes to the next model without resting this one. A stream with an error event or no finishReason is a failure (`joinStream`); any finish other than STOP with text is `truncated`. An unreadable model list is asked for again after 5 minutes.

Updates bullet, add: `installLibraries` in update.mjs checks package.json + package-lock.json against `.hub/libraries.json` (hash and commit of the last install that worked) at every start, online or not, and runs npm install when they differ. If a new version's libraries won't install it goes back to that commit (`git reset --keep`) and tries again next start. Nothing in the updater may stop Keystone from starting.

Prices bullet, add: when a skill update changes price_book.csv, common_items.md or price_book_info.json, the updater clears `refreshedAt` in `.hub/price-upkeep.json`, so they're rebuilt after the next sync; a price book with no now_price column is rebuilt early too (at most monthly).

AI tools, add: `inbox_file_email` asks first (it writes to Homebase). `slim` tells the AI when a list was shortened ("…15 more not shown (55 in all)"); `job_list` is open jobs unless `includeClosed`.

Data in Google Drive bullet, add: running the move again lists files newer on this PC and asks before switching; replaced Drive copies stay as `<name>.drive-copy-<stamp>`.

## Phone screens

Replace the 'Answered on the phone first (1.4.0)' part's calendar and matching details with:
- `quickCalendar` answers only a plain question about his own calendar on ONE day; any other word (a name, 'note', 'this week') returns null for the AI. `findTime` / `parseBooking` read ranges and lengths and skip house numbers. Jobs match on word starts (words of 4 letters or fewer must match whole). 'Which one?' keeps the request (`pending`, 3 min) so the next words answer it; quick answers go into the AI's history (`K.remember`).

Add to the phone notes:
- Waiting to send (`save` / `flush` in app.js, key 'outbox'): every note, call and calendar event he said Yes to goes on the phone first, then out. No signal or a server error waits and retries (app open, onForeground, 'online', every minute); a refusal waits for him in the list. Each item keeps one id (Homebase Idempotency-Key, Google event id); after a try whose answer was lost, Homebase's notes/activity are checked before re-sending. `addNote`, `logCall` and `calendarCreate` all go through it and return { sent } / { waiting, problem } / { refused, problem }; ask first, then call them.
- Job page: drawn at once from `K.savedJob(n)` (Drive card or last Homebase read, whichever is newer; last 40 kept in 'jobPages'), codes on top with their age, then refreshed. Add a note / Log a call / Schedule are editable Yes/No cards with no AI ('Tidy it up' is optional).
- Drive cards: the saved copy answers at once and refreshes behind it; a card synced over 3 hours ago gives Homebase 4 seconds first, then answers with 'as of <date>'.
- Home: `warm()` re-reads on show, onForeground, signal back and a new day; `dayData.note` ('No signal', "Couldn't read your...") replaces 'clear'. Notices come from Native.get('expires') and Native.get('unsent') and window.onUnsent, all optional.
- An AI reply to an email line carries the thread (`reply` in `K.ask` options). If the AI fails after a write, `ask` says what was saved.
- Tests: test/phone.test.ts, test/phoneFixes.test.ts (logic), test/phoneScreens.test.ts (screens in Chromium at iPhone sizes).

## iPhone scanner

In the KeystoneScan notes:
- Replace 'Finish also saves the CapturedRooms (house-rooms.json) and the ARWorldMap (house.worldmap) in the job's scan folder' with: 'Each whole-house visit is a HouseSet (`JobScan.houses`; files in <job>/houses/<id>/rooms.json + place.worldmap, `Keeping.swift`). "Start fresh" or a new house scan makes a new set and never replaces an older one; "Keep scanning" carries on with the newest set that has a map; removing a room takes it out of its set and `rebuildHouses` makes the model again. Older house-rooms.json / house.worldmap are converted on first use.'
- Add: 'Every finished part and its photos are written at once to <job>/unfinished/<start>/ (`ScanKeeper`) and cleared only after `ScanStore.save` succeeds; leftovers show as "wasn't finished: Recover it" (`LeftoverCard`).'
- Add: 'Parts the scanner split itself (`CapturedPiece.continues`) whose floors overlap on the same level are joined into one room by `Spaces.merge` (floor, walls, doors and fixtures seen twice counted once). When parts disagree, or separate rooms overlap, the room carries `check` lines ("Check this size...") on screen, in the scope walk, the floor plan and the JSON; "I checked it" sets `checked`. Sloped ceilings are flagged and the real SF can be typed (`setCeilingArea`).'
- Add: 'Spaces.swift is deliberately plain loops and arrays: test/scan-spaces.test.ts turns it into JavaScript and runs it. Keep that style when editing it.'
- Levels (Hunter, 2026-12-30: each level starts fresh). `RoomScan.level` / `HouseSet.level` / `SavedPart.level`. "Scan a level" asks which; New level while scanning finishes that visit (`CaptureResult.nextLevel`) and `upNext` offers the next one as a scan of its own: no tracking on the stairs. "Keep scanning: <level>" carries on with that level's newest visit. Two levels named differently are never the same floor (`Spaces.sameLevel`). Rooms list, totals, summary and scope walk go level by level (`JobScan.levels`, `on(_:)`, `listed`); older rooms have none and can be given one (room page, or the menu for all of them).
- One plan per level: `Levels.plans` puts rooms of one visit and level on one drawing in their real places (`FloorPlan.drawPlan`), turned square to the page (`Levels.turn`, `FloorPlan.spun`); a room scanned on its own is drawn alone. The whole picture is `room-scan-<job>-<stamp>.png`; with several levels there is also `...-<Level>.png` for each, and claudeHandoff sends every picture with the newest stamp. 3D models: `...-level-<level>.usdz` (`whole-house` when there's no level).
- Sizes put right by hand (`Fixes.swift`, `FixForms.swift`): wall length (the room stretches at that wall's far end), wall height, doors/windows/openings, ceiling height (a slope stays). `RoomScan.fix` keeps the scanner's sizes in `scanned` and a line per change in `fixed`; "Go back to the scanner's sizes" undoes them.
- Cabinets are automatic (`Levels.cabinets`, from the scanner's storage boxes and how high they hang, `Thing.bottomFt`): base, upper and full-height LF and countertop SF, worked out in `refreshChecks`; only in rooms that look like a kitchen, bath or laundry. Older scans have no heights, so no cabinets. `typed` = he corrected them.
- Closets: "Add a closet to this room" scans it on its own and sets `partOf`; its numbers stay its own and the room shows both together.
- Turned down by Hunter: numbered walls with an exterior switch, tapping walls to mark them wet, flooring type per room.
- Levels.swift and Fixes.swift are plain arithmetic too (test/scan-levels.test.ts, through test/swift-plain.ts).
- Add: 'After a call or app switch the scan is only marked "check this size"; re-finding the position is not built (needs a phone test).'

## iPhone shell and sending

In the Keystone for iPhone notes, replace the parts about how Send and Add photos upload with:

- Sending from the iPhone goes through `Outbox.swift`. Every file is saved in Documents/outbox first (a hard link when it's already on the phone) and dropped only once it has arrived. Homebase and Drive run separately, 3 misses in a row or a refused sign-in ends that pass, and it retries on launch, on return, and after 30 s up to 10 min while open. `OutRecord` per job keeps the stamp (`yyyyMMdd-HHmmss`), the scan's signature (SHA256 of the JSON without the photos' `sent` marks) and what went where: an unchanged scan reuses its names, a changed one goes as a new set. "✓ Sent" only when everything went. Never save a scan copy taken before an upload; use `ScanStore.markSent`.
- 3D models (.usdz) go to the job's Google Drive folder only, never Homebase (`Outbox.driveOnly`; Hunter, 2026-12-29). Their `homebase` flag starts true, and `skipHomebaseForModels` clears ones an earlier version left waiting. With no Google sign-in they stay on the phone.
- Photo names: `field-photo-scan-<job>-<unix time>-<Room>[-IMPORTANT]-<n>-id<8 hex>.jpg` and `field-photo-<ms>-<n>-id<8 hex>.jpg`. A photo keeps its first name even if the room is renamed. Same-named rooms' models are numbered (Bedroom, Bedroom-2).
- Add photos: the page passes the job as a 5th value on iPhone only (Android's bridge takes 4), so it works with no signal. The sign-in is never stored with a photo; it's read at send time.
- Shell and page: `Native.get("expires")` (from embedded.mobileprovision, "" if none), `Native.get("unsent")` ([{kind, job, name, count}], job 0 = not on a job yet), `window.onUnsent()`, `window.onForeground()`. Call ids carry a tag per page load, so answers to an earlier load are dropped; `webViewWebContentProcessDidTerminate` reloads with fresh settings. A quiet notification goes out at 6 pm the evening before the app expires.
- Speech uses the on-phone recognizer when available, with one fallback to Apple's online one.
- `test/ios-shell.test.ts` runs the `window.Native` script straight out of Shell.swift; keep it as one `return """ ... """` block.
- Untested on a phone when written.

## Skill PDFs

No CLAUDE.md in the estimator repo. For Keystone's CLAUDE.md:
- The skill's four PDFs share one total: tax_pct is included in all of them, and the Xactimate PDF's Total Estimate is the base scope only (options are listed after it, not in it). Older Xactimate PDFs still have the options added in, so keep the with-options check in proposalSent.
- When a customer picks a package, estimate.json gets accepted_options (option names, [] = base only) and owner_doing (owner_can_do labels); re-rendering makes every PDF for that package. render.py then prints only 'Base Scope' for the picked package.
- PDF names: file_name in estimate.json, else a company's whole name, else the last name (scripts/file_names.py). Find files by their ending, not by last name.
- Contract words live in both assets/company.json and estimator/company_defaults.json: change both.
- If Hunter's PC has a data/company.json that overrides agreement_terms or waivers, the old contract words stay there until it is changed too.

- What a file is comes from its name, in one place (`src/core/estimateNames.ts`): the customer's documents; the carrier's copy ("<Last> - For Insurance - Itemized Estimate.pdf", goes to the adjuster, never read as the customer's price; the send-off card warns when it is older than the estimate); "<Last> - Supplement Request <n>.pdf" with supplement.json (Homebase kind other, attached by the supplement email, never the job's amount); "<Last> - Production Handoff.txt" (Homebase kind scope). `pdfTotal` refuses a supplement's text.
- estimate.json fields Keystone doesn't use are kept as they are. `material` and `checked` are left out of anything that must not show a price (`withoutPrices`).

## Skill scripts

For Keystone's CLAUDE.md (the estimator repo has none):
- Skill price lookup: a `now` price marked * means that copy of the price book has no current prices (the GitHub copy); the PC's refreshed copy has them. With --list, that list's items come first and old labor minimums are folded into the list's line.
- Converted Xactimate PDFs: read_xactimate.py writes each line's `printed` O&P and the job's `printed_total`. render.py keeps the printed O&P until the line changes (other lines round O&P once), and warns (on stderr) when the total moved. read_xactimate.py is generated: edit estimator/ingest/xactimate_pdf.py and skill_build.py, then run skill_build.regenerate_scripts().
- `src/agent/skillScripts.ts` lists the scripts the Gemini writer and the Claude app bridge may run, where each writes (`outputs`) and the shared rules (`SCRIPT_RULES`). Results stay in the job folder and never land on estimate.json or supplement.json. A new script in SKILL.md goes on that list (a test compares them).
- render.py exits 1 with WRONG lines and writes nothing. `hub.skill.totals` then throws `EstimateWrong` with those lines (the send-off stops, estimate_status says so); a writer's re-render is checked before Hunter is asked to overwrite. Go by the exit code; read_xactimate.py's JSON is not to be used after exit 1.
- read_scan.py prints the scanner's per-room `check` warnings under "CHECK THESE SIZES" lists rooms level by level with each level's totals, and prints closets, cabinets and sizes put right by hand.

## Reviewer additions

- A new send-off marks earlier drafts `logged` when the previous one is already in Homebase; only `unlogged(job.sendoff)` drafts can raise the send-off card.
- `mergeAccess` (phone) keeps codes a Homebase read does not mention, with their old date. `readAgain()` marks Home and My day old without emptying them; never set dayData or glance to null after a write.
- Calendar: a title starting with "Scope" is a walk unless it is desk work (due, review, call, revision).
- The text-summary card waits in To review.
