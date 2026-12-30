# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Note: comments and console output in this codebase are in Polish. Match that when editing existing files.

## What this is

"Scyzoryk Projektowy" is a local-only (127.0.0.1) Windows toolbox for automating office/document work
(PDF generation from Word/Excel, PDF stamping, print queuing, Ecodan report generation, etc). It is a
Node.js **process supervisor + panel**, not a monolith: `server.js` at the repo root spawns one child
`node server.js` process per tool in `apps/*`, each on its own port, and proxies nothing — the panel just
links to each child's own port.

## Commands

Run from the repo root (PowerShell). There is no build step (JS = CommonJS or ESM per-app, no bundler).
There **is** a real automated test suite — do not assume otherwise: 21+ groups under `test/group*.test.js`
(plain Node `node:test`, no jest/mocha) auto-discovered and run by `scripts/run-regression-tests.js`, plus
`drukarka-projekty`'s own pinned fixture suite and a Pester suite for the print engine (all three run
together by `npm run test:regressions`, see below).

- `npm start` / `node server.js` — start the panel (port 3000) and all child apps. On startup it
  auto-detects missing `node_modules` in each `apps/*` and runs the installer for you (skip with
  `SCYZORYK_SKIP_AUTO_INSTALL=1`).
- `npm run install-all` / `node scripts/install-all.js` — install dependencies for every app under
  `apps/*` (uses `npm ci` when a clean lockfile exists, else `npm install`; always forces the public npm
  registry, since some machines have a broken internal registry configured). Also installs the Playwright
  Chromium browser for `formularze-ecodan`.
- `npm run check` / `node scripts/check-project.js` — syntax-only pass: walks the whole repo (skipping
  `node_modules`, `uploads`, `output`, `tmp`, `data`, `logs`, `bin`, `obj`) and runs `node --check` on
  every `.js` file and a PowerShell parser check on every `.ps1` file. Catches syntax errors, **not**
  logic/behavior bugs — always follow it with `npm run test:regressions` before considering a change done,
  don't treat `check` alone as sufficient verification.
- `npm run test:regressions` / `node scripts/run-regression-tests.js` — the real test suite: auto-discovers
  and runs every `test/group*.test.js` file (no manual list to maintain — adding `test/group22-foo.test.js`
  is picked up automatically), then `drukarka-projekty`'s pinned fixture suite and the print-engine Pester
  suite. Run this before every commit/push, and always after touching `apps/drukarka-projekty/src/folderMatch.js`
  (see the pinned-fixture note below) or any shared file under `lib/`. Individual groups are also runnable
  directly, e.g. `npm run test:group11` (see `package.json` for the full list) or
  `node --test test/group11-karty-katalogowe.test.js`, for a faster loop while iterating on one area.
- `npm run security-smoke` / `node scripts/security-smoke-test.js` — smoke-tests a **running** instance:
  starts every child app on demand (same `POST /api/apps/:slug/start` the panel UI uses — see lazy-start
  below), waits for each to answer its health endpoint, then verifies that a mutating POST without the
  `X-Scyzoryk-Request` header is rejected with 403. Requires `node server.js` already running.
- `STARTUJ-SCYZORYK.cmd` — the normal "just run it" entry point for end users: kills stray `node.exe`,
  installs deps, runs the check, starts the server.
- `NAPRAW-ZALEZNOSCI.cmd` — nuclear dependency reset: deletes `node_modules` and `package-lock.json` in
  every app and reinstalls from scratch. Only reach for this when dependency state is actually broken.
- Per-app: each `apps/<name>` is an independent npm package with its own `package.json`/`start` script
  (`node apps/<name>/server.js`) and its own `node_modules`. `formularze-ecodan` additionally has
  `node src/doctor.js` (diagnostics: checks deps, Chromium install, write access to `output`/`uploads`).
  `drukarka-projekty` has `npm test` (`node test-sorting-regression.js`) — a regression suite (plain
  Node `assert`, no framework) pinning the exact output of `src/folderMatch.js`'s document
  classification/ordering against a frozen real-world fixture (`test/fixtures/kolektory-zarnow-41/`,
  filenames only, no client document content). This is the single most business-critical piece of logic
  in the repo (deterministic print/merge order for a project's documents) — run this after touching
  `folderMatch.js` and update the pinned expectations deliberately, not accidentally, if behavior changes.
- Single-file syntax check while iterating: `node --check <file>.js` (this is literally what
  `check-project.js` automates across the whole tree).
- Test isolation (audit 2026-10-20): any test file that loads a server or touches printing/"Zapisz jako
  PDF" must set its own `SCYZORYK_DATA_ROOT` (temp dir) **before** requiring app modules — group17 used to
  archive the real user's "Zapisane PDF" folder. Do not set one shared data root for the whole run (panel
  single-instance tests in different files collide). The runner has `--test-timeout` (10 min) and a
  per-step `spawnSync` timeout (30 min) because a test process occasionally stayed alive after all tests
  passed; `--test-force-exit` is not an option (crashes Node on Windows, libuv `UV_HANDLE_CLOSING`).

## Architecture

### Root supervisor (`server.js`)

- Defines the `apps` registry: slug, display name, directory, port, and a `healthPath` used for liveness
  checks. Ports are configurable via env vars (`DRUKARKA_PORT`, `PIECZATKI_PORT`, `FORMULARZE_PORT`,
  `SERYJNE_PORT`, `WNIOSKI_PORT`, `KARTY_PORT`, `DRUKARKA_PROJEKTY_PORT`, `OCR_AUDYTOW_PORT`), default
  `PORT=3000` for the panel itself.
- **Lazy-start** (since 2026-08-21, audit — resting RAM/CPU footprint): apps are **not** spawned at panel
  boot. Each child process (`spawn(process.execPath, ['server.js'], { cwd: app.dir, ... })`) starts only
  on demand, via `ensureChildStarted()` / `POST /api/apps/:slug/start` — the same route the panel UI's
  tool links call before navigating (it polls `/api/apps` until `running` flips true, then
  redirects) and the one `apps/pipeline/src/childAppClient.js#ensureChildAppRunning` calls before every
  cross-app HTTP request, since Pipeline itself drives other child apps' APIs and can't assume the user
  ever opened them by hand. `startChild()` captures stdout/stderr into prefixed log lines and auto-restarts
  crashed children with backoff (capped at 30s), tracking restart/failure counts per app — unchanged once
  a child has actually been started. `SCYZORYK_SKIP_CHILD_START=1` still suppresses this entirely
  (real tests use it so panel-route tests never spawn real children).
- Serves the static panel (`public/index.html`) and admin page (`public/admin.html`), plus JSON endpoints
  `/api/apps` (aggregated health/status of every child) and `/api/admin/logs` (tail of
  `logs/children.jsonl`). It does **not** proxy requests to child apps — the browser talks to each child
  app's own port directly.
- All child apps are added to the root's `dependencyChecks` list so the auto-installer knows which deps
  each one needs; when adding a new app under `apps/`, register it in both the `apps` array and
  `dependencyChecks` array (and mirror it in `scripts/install-all.js`).

### Child apps (`apps/<name>/`)

Each is a standalone Express app with its own `server.js`, `public/`, and (for the more complex ones)
`src/` for logic split out of the route handlers. Current apps:

- `drukarka` — print queue manager (uploads → prints via SumatraPDF/Ghostscript in order).
- `drukarka-projekty` — same idea but driven by an investment/project Excel sheet (`src/excelInvestment.js`,
  `src/folderMatch.js`, `src/printEngine.js`).
- `pieczatki-pdf` — stamps PDFs with a positioned watermark/stamp image (uses `pdf-lib` + `pdfjs-dist` for
  preview).
- `formularze-ecodan` — the most complex app: drives a real Chromium browser via **Playwright** to fill an
  external web form from Excel data, in batches. Logic lives in `src/` (`jobs.js` orchestrates job/batch
  state, `src/automation/{session,steps,product}.js` drive the browser, `excel.js`/`rules.js` parse and
  validate input, `telemetry.js`/`debug.js` for diagnostics). ESM (`"type": "module"` in its
  `package.json`), unlike the other apps which are CommonJS.
- `dokumenty-seryjne` — Word+Excel mail-merge: produces one PDF per address/row **without Word** —
  `server.js` spawns `Scyzoryk.DocumentEngine.exe mail-merge` via `lib/documentEngine.js#spawnMailMerge`
  (the old `scripts/mailmerge-to-pdf.ps1` Word COM script was deleted 2026-09-28; the engine speaks the same
  JSON-lines stdout protocol, so `parseJsonLines`/`handlePowerShellEvent` are unchanged).
  UI: `public/index.html` + `public/inline-1.js` (`/api/upload`, `/api/generate/:jobId`, `/api/images/*`).
  The old unreachable "folder mode" (`src/folderRoutes.js`, `folderGeneration.js`, `templateScan.js`,
  `scripts/scan-placeholders.ps1`, `/api/folder-*`) was **deleted 2026-09-28**.
  - **Photos (reworked 2026-09-28, `test/group30-zdjecia-e2e.test.js` = real engine E2E)**: upload keeps
    each file's `folderPath` (all folders between the picked root and the file); frontend uploads in
    batches of 100 (`/api/images/:id?append=1`, the old single request hit multer's 400-file limit).
    `src/imageMatching.js#matchPhotoFolders` assigns photo folders to sheet rows **for the whole sheet**
    (stable labels/conflicts regardless of selection): word-set equality with numbers kept in order
    (`Kamion 5/3` ≠ `Kamion 3/5`, `ul.`/`nr` ignored, `5 A` = `5A`), plus explicit variants: leading
    LP number (`2.Wierzchlas 12`), trailing description after the house number (`Kamion 5 - zdjęcia`),
    Excel address up to the first comma. The shallowest path segment matching an address becomes the
    folder label (so a whole investment tree works). Two folders auto-matching one address → `conflict`,
    nothing used until the user picks. Manual choices: `POST /api/images/:id/assign {folder, address}`
    (`''` = ignore, `null` = back to auto) → `job.photoOverrides` (persisted). At generation
    `writeEffectivePhotoManifest` writes `images-manifest.effective.json` with each file's
    `addressFolder` rewritten to its row's address, so the engine's exact per-address lookup
    (`PhotoGallery.FindPhotosForAddress`) needs no change. `resolveAddressColumn` (UI choice > Kreator
    manifest `addressColumn` > guess) is shared by summary, upload/sheet responses and generation.
  - Real templates fill placeholders via **table-cell position**, not text search: the engine's
    `Merge/LegacyFillers.cs` (port of the old `Fill-HighlightedTableCells`) reads the yellow-highlighted table cell's value and looks at the
    **previous cell in the same row** as the field label (e.g. `"Uczestnik projektu:"` → next cell is
    the name). This label vocabulary is consistent across investments/document types (verified against
    real data from 4 investments × 3 doc types) — see the label→Excel-column table in `LegacyFillers.cs`.
    This runs automatically for every generated document; no user configuration needed. Apply detected
    fills in a separate pass, never mutate cell text while still iterating the table.
  - Polish "ł" doesn't decompose under Unicode NFD the way ą/ę/ć/ń/ś/ź/ż do, so the shared `Normalize-Name`
    helper (now `Merge/TextNormalize.cs`, and `src/imageMatching.js#normalizeAddress` on the Node side)
    must map it explicitly — any new ASCII label/column candidate containing "ł" needs that.
  - **Smart Template mode** (added with `kreator-wzorow`, below): a DOCX built by the Kreator carries an
    embedded manifest (Custom XML Part, `apps/dokumenty-seryjne/src/smartTemplate.js#readSmartTemplateManifest`
    detects it at upload time). When present, `server.js` takes a **separate** code path from legacy —
    skips `groupMailMergeTemplates`/`validateReferenceColumns` (smart templates need `addressColumn` +
    `collectRequiredColumns(manifest)` from `lib/smartTemplateRules.js` instead), and before spawning
    the engine, augments every selected row via `evaluateSmartRecord(manifest, row)` (adds synthetic
    `SCY_F_xxx` merge-field properties + `_scyBlocksJson`) and preflights **all** selected rows — any
    row with a blocking error refuses the whole batch rather than generating some documents with silently
    wrong content. With `smartTemplateMode: true` the engine skips the legacy fillers (smart templates'
    colored marks are Kreator fields/blocks, not legacy label-cells) and applies smart blocks
    (`Merge/SmartBlockApplier.cs`) right before merge-field substitution. Legacy templates
    (no manifest) are completely unaffected — same fillers, same validation, same everything.
  - Word is now only a **fallback PDF renderer** (machine without ONLYOFFICE x2t, see "Document engine"
    below). Only then (`documentEngine.engineUsesWord()`) is the engine spawn wrapped in
    `lib/wordAutomationCoordinator.js#withWordAutomationLease` (cross-process lock shared with
    `kreator-wzorow`, `wnioski-powykonawcze` and the printers' DOCX→PDF, `SCYZORYK_WORD_LOCK_TIMEOUT_MS`,
    default 60 min).
  - `/api/images/:jobId` (photo folders): the browser sends `encodeURIComponent(webkitRelativePath)`,
    the server decodes, NFC-normalizes and rejects `.`/`..` segments (`parseImageRelativePath`). Address
    folder = 2nd segment for `Root/<adres>/file`, 1st for `<adres>/file` (user picked one address folder);
    a bare file name has no address folder and is skipped — the response carries `skipped` + `warning`,
    shown by `inline-1.js` in the upload status.
    Verified 2026-09-28 with a real HTTP test (group5) — Polish folder/file names (NFC and NFD) arrive
    intact.
- `wnioski-powykonawcze` — converts DOCX "wniosek materiałowy" files into "dokumentacja powykonawcza" PDFs,
  without Word: `runConvertScript` → `documentEngine.convertWniosekMaterialowy` → engine command
  `convert-wm` (`Wnioski/ConvertWmCommand.cs`, port of the deleted `scripts/convert-wm.ps1`; same
  input.json/result.json shape). `job.child` is the engine process, so "Przerwij" still kills it.
- `karty-katalogowe` ("Przypisywanie plików do folderów") — matches a UID column in an Excel sheet to product spec-sheet files and copies them
  into per-client folders. Folder by LP (`znajdzFolderKlientaPoLp`, 2026-09-28): prefix `N - `/`N.`/`N_`/`N)`,
  leading zeros ignored; several folders with one LP → the single one matching the address wins; no LP
  folder → message suggests folders matching the address by name. The address check compares the folder
  name **without** its LP prefix (`nazwaFolderuBezId`) and a folder with a *different* house number fails
  (`12 - Polna 1` ≠ `Polna 12`); address-only matching prefers exact numbers (`Kamion 5` over `Kamion 5A`).
  Same LP-prefix fix in `drukarka-projekty` (`nazwaFolderuBezLp`, leading zeros, `suggestions`).
- `ocr-audytow` — OCR for scanned audit PDFs (incl. Polish handwriting): extracts form-field values into a
  reviewable table (optionally exported to Excel) and splits multi-address bundled files into one PDF per
  address after a user-reviewed confirmation screen (never auto-splits silently). Output PDFs are plain
  `pdf-lib` page copies of the original scan (`copyPages`, no rasterization) — stamps and handwritten notes
  are untouched. Field extraction goes through a small provider router, `src/aiProvider.js` (added
  2026-08-19), which every other module (`server.js` included) calls instead of a concrete engine, so
  switching providers never touches call sites: **Google Gemini** (`src/geminiFieldEngine.js`) and
  **OpenAI** (`src/openaiFieldEngine.js`, Responses API + Structured Outputs, added 2026-08-19 as a
  second engine after Gemini's free-tier quota — 20 requests — proved too small for real batches) share
  prompt/schema logic via `src/aiEngineShared.js` and differ only in API shape; a third, key-less
  **`manual`** mode (also 2026-08-19) is a no-op handled inline in `aiProvider.js` (no separate engine
  file) — every field comes back empty/`needsReview`, and the user reads values off the page preview and
  types them in by hand, fully offline. The active provider is persisted in
  `%LOCALAPPDATA%\Scyzoryk\ai-provider.json`; each AI engine's own key lives in its own
  `%LOCALAPPDATA%\Scyzoryk\{gemini,openai}-api-key.json` (or `GEMINI_API_KEY`/`OPENAI_API_KEY` env var) —
  saving a key auto-activates its provider. This replaced an earlier **Google Cloud Document AI** engine
  (removed 2026-08-12, `OCR_DOCAI_*` env vars and the GCP-service-account-key installer variant are gone
  entirely — nothing left to bake into a build) after a comparison test on real audits found it left 76%
  of fields empty and could silently place a value in the wrong field (its geometric "nearest label"
  matching), against ~18% empty for Gemini with no mismatch class of bug; each engine's model instead gets
  a whole address block as a PDF in one request and assigns values to the field schema
  (`src/fieldExtraction.js`'s `FIELD_DEFS`) semantically, with no geometric label→value matching of its
  own. That same migration also dropped the invisible, searchable text layer the old pipeline used to
  assemble by hand via `pdf-lib` + `@pdf-lib/fontkit` (`buildOcrPdf`, since deleted) — output PDFs are
  scan-quality copies only, not searchable. **No automatic page-rotation detection/correction** — this was
  deliberately removed 2026-07-24 (was ~40% of total pipeline time on a real 20-page file, ~54s of ~134s,
  from physically re-rotating each page image via Jimp) after the owner judged it not worth the cost: a
  physically upside-down/sideways scan is trivial for a person to fix before upload, so the tool no longer
  tries to guess/correct it — pages must be uploaded already right-side-up, or field previews/manual marks
  on that page will be wrong. Each engine's own request has a 90s timeout (`OCR_GEMINI_TIMEOUT_MS`/
  `OCR_OPENAI_TIMEOUT_MS`, both in their respective engine files) — without it, one network-stuck request
  would hang the whole block's analysis forever, since neither client library has a timeout of its own.
  This is also the only child app in the repo that makes outbound network calls, and only when Gemini or
  OpenAI is the active provider — `manual` mode and every other app are deliberately offline/
  `127.0.0.1`-only end-to-end.
- `kreator-wzorow` ("Kreator wzorów seryjnych", port 3016 / `KREATOR_WZOROW_PORT`) — turns a plain,
  colour-marked DOCX + a sample XLSX into a **Smart Template** for `dokumenty-seryjne` (see that app's
  entry above for the consuming side). **Colour has no business meaning** — the tool inventories every
  highlight/shading colour actually used in the document first and only asks the user which colours are
  actually "working marks" before doing anything else; deselected colours (table headers, decorative
  shading) are never touched.
  - **Scan and build run entirely through `lib/documentEngine.js` → `Scyzoryk.DocumentEngine.exe`
    (Open XML SDK, no Word/COM at all)** — see "Document engine (Open XML, no Word COM)" under Shared code
    below for the architecture. `server.js`'s `/scan-markings`, `/scan` and `/build` routes call
    `documentEngine.scanTemplatePalette`/`scanTemplateCandidates`/`buildSmartTemplate` directly; none of
    them take a `withWordAutomationLease` lock any more (nothing to lock — no Word process involved).
  - Each candidate gets one of six user decisions (constant / Excel column / lookup-or-composed variant /
    conditional block / left untouched for the designer / photo gallery) — `src/templateManifest.js`
    assembles these into the manifest shape `lib/smartTemplateRules.js#validateManifest` checks, generating
    the synthetic `SCY_F_<hex>` merge-field and `SCYB_<hex>` bookmark names itself (the client never invents
    these). **Photo gallery** (added 2026-09-21, user request: "same photo handling as Dokumenty seryjne")
    is the one exception to the synthetic-name rule: it deliberately inserts a real MERGEFIELD with the
    fixed literal name `Zdjecia_pomontazowe` (`BuildTemplateCommand.cs`'s `PhotoGalleryMergeFieldName`,
    mirrored in `templateManifest.js`'s `PHOTO_GALLERY_MERGE_FIELD_NAME`) instead of a random `SCY_F_<hex>`
    one — that literal name is exactly what `dokumenty-seryjne`'s photo gallery
    (`tools/Scyzoryk.DocumentEngine/Merge/PhotoGallery.cs`, formerly `Replace-PhotoGalleryMergeField`)
    already searches for and fills with the address-matched photo folder, so this needed **zero** changes
    in `dokumenty-seryjne` — it's the same mechanism as if a user had typed the mail-merge field into Word
    by hand. Like `constant`, it needs no manifest entry at all (no value/runtime rule to compute — see
    `setCandidatePhotoGallery`'s comment). Caveat: Kreator's own single-record `/preview` has no photo folder in that context, so the preview never shows a real photo — only real
    generation in `dokumenty-seryjne` does.
    `src/candidateConfig.js#validateOverlaps` (Range.Start/.End-based) is **not currently wired into
    `runPreflight`** post-migration — the new candidate identity (`partUri`/`ordinal`/`structuralPath`,
    no comparable numeric position across mechanisms) doesn't fit its input shape 1:1; the common
    "field fully inside a block" case still works correctly by construction (the build command mutates
    direct OpenXmlElement references, not coordinates), but a genuinely conflicting configuration (two
    blocks partially overlapping) no longer gets an early, dedicated error. Known gap, not yet closed.
  - **Never computes engineering values** (voltage drops, loads, snow/wind, cable sizing, PV string config,
    …) — that's explicitly out of scope; anything of that nature is meant to be left as a manual region, not
    modelled as a rule.
  - Preview (`POST /api/jobs/:id/preview`) doesn't reimplement rendering — it calls
    `evaluateSmartRecord()` (same function `dokumenty-seryjne` uses at generation time) for one record, then
    runs the **same engine command** as real generation (`documentEngine.runEngineCommand('mail-merge',
    { smartTemplateMode: true, ... })`), so a preview can never silently diverge from what real generation
    later produces. `withWordAutomationLease` only when PDF falls back to Word. **Since 2026-09-28 the
    preview first builds the current draft into `<previewDir>/wzor-podglad.docx`
    (`documentEngine.buildSmartTemplate`) and merges that** — previously it merged the raw, unbuilt source
    DOCX, so fields/blocks were never actually visible in the preview. Returns `{hasDocx, hasPdf}`;
    `GET .../preview/:file?inline=1` serves the PDF inline for the "Otwórz PDF" button.
  - **UX pass 2026-09-28** (`test/group28-kreator-wzorow-ux.test.js`): the UI is a 4-step flow
    (Pliki → Oznaczenia → Konfiguracja → Sprawdź i zbuduj) with a sticky stepper; steps 1–2 collapse once
    done; step 3 is a candidate list + side config panel (card-style type choice, keyboard nav,
    "auto-next unresolved"); step 4 auto-validates, previews a non-sample row, builds + downloads.
    Last job id is kept in `localStorage` (`kreator-wzorow.lastJobId`) and offered for resume. No `alert()`.
    Backend additions: `PUT /api/jobs/:id/fields/:fieldId` and `PUT .../blocks/:blockId` (edit in place,
    keep `SCY_F_`/`SCYB_` names — `tm.updateField`/`tm.updateBlock`),
    `POST .../candidates/:cid/assign-block` (`tm.assignCandidateToExistingBlock`),
    `POST .../condition-preview` (live "matches N of M rows" via `evaluateCondition`).
    `buildManifestFromDraft` now drops **orphan** fields/blocks/variant groups no candidate references
    any more (they used to fail validation after a user changed a decision). Auto-config gained two
    review-only suggestion kinds (never auto-applied): `constant` for a column with one uniform value
    (`CONSTANT_UNIFORM_COLUMN`) and `block` (`detectBlockCandidate` — threshold phrases like
    "poniżej 6,5 kWp" against a numeric column, or exactly one category value of a 2–6-value column
    appearing in a ≥40-char paragraph). `PaletteScanner` marks a colour used only in table header rows
    `suggested:false` (`headerRowCount`), so the palette leaves header shading unchecked by default.
  - **Excel numbers → text** (both Kreator and `dokumenty-seryjne`): `lib/excelCellText.js#excelCellText`
    is the single cell→text formatter — fractions get a Polish decimal comma (`4.32` → `"4,32"`) with
    float noise removed (12 significant digits), integers stay ungrouped (NIP/phone/postcode untouched),
    dates `dd.mm.rrrr`. `parseSmartNumber` accepts the comma, so block conditions are unaffected
    (`test/group29-excel-liczby.test.js`).
  - **Migration status (Word COM → Open XML): complete as of 2026-09-28** (branch
    `feat/bez-worda-open-xml`). Kreator scan/build/preview, Dokumenty seryjne (legacy + Smart Template +
    photo gallery), Wnioski powykonawcze and the printers' DOCX→PDF all go through
    `Scyzoryk.DocumentEngine.exe`; PDF is rendered by ONLYOFFICE x2t. The old Word COM scripts
    (`mailmerge-to-pdf.ps1`, `convert-wm.ps1`, `lib/printing/docx-to-pdf.ps1`,
    `apps/kreator-wzorow/scripts/{scan,build}-template.ps1`, `test-word-com.ps1`, `lib/wordSmartTemplate.ps1`,
    `npm run test:kreator-word`) and the `SCYZORYK_DOKUMENTY_ENGINE=word` switch were **deleted** — git
    history (before commit that removed them) is the reference if a Word-behaviour question comes up.
    Remaining Word COM: only `Pdf/PdfRenderers.cs#WordPdfRenderer` (save-as-PDF fallback, no x2t) and
    printing legacy `.doc` files (`Invoke-PrintWithWordCom` in `lib/printing/PrintEngine.psm1`) — `.docx`
    is printed via PDF (see Shared code → printing). The "Widoczny Word" (`visibleWord`) options are gone.
  - **Auto-configuration (added 2026-09-14, `PROMPT_CLAUDE_AUTO_KONFIGURACJA_KREATORA.md`)** — a local,
    deterministic (zero AI/network) heuristic engine that proposes a decision for most scanned candidates
    instead of forcing the user to classify every single one by hand. `POST /api/jobs/:id/auto-configure/analyze`
    runs `apps/kreator-wzorow/src/autoConfigurator.js#analyzeAutoConfiguration` (profiles every Excel column,
    builds a value index, tries to detect a "sample row" the template's placeholder text was likely copied
    from, then scores each candidate against every column using weighted signals — exact value match,
    context/header token similarity, a small domain-concept alias dictionary (`src/domainAliases.js`),
    a local mapping-memory prior, type compatibility, uniqueness — with explicit `reasons[]` per suggestion)
    and stores the (small, capped-to-5-reasons-per-candidate) result on the job. Three tiers:
    `auto` (≥95% confidence *and* a ≥15-point margin over the runner-up column — both required, since a
    high score alone doesn't rule out two equally-plausible columns), `review` (≥75%), `unresolved`
    (everything else, unchanged manual flow). `POST .../apply` (`{applyHighConfidence:true}` or explicit
    `suggestionIds`) applies accepted suggestions through the **same** `templateManifest.js` (`tm.*`)
    helpers the manual panel already uses (`src/autoConfigApply.js` — never duplicates draft-mutation
    logic), and only then records acceptance into `src/mappingMemory.js`
    (`<data>/auto-config-memory.json` — context/concept/column names and accept/reject counters *only*,
    atomic tmp+rename write like `jobStore.js`, corrupted file → backed up and reset, never a crash;
    **never** record values or PII). `POST .../reject` records rejection feedback only, never touches the
    draft. The candidate DTO carries six extra structural-context fields for this
    (`paragraphText`/`paragraphPrefix`/`paragraphSuffix`/`tableRowText`/`leftCellText`/`rightCellText`,
    computed in `MarkScanner.PopulateExtendedContext`, always `""` when not applicable — never `null`, so
    JS-side checks stay simple and older scanned jobs without them don't crash). Priority baked into every
    threshold in this feature: **zero wrong auto-applies matters far more than coverage** — conservative by
    design, matching the source prompt's own stated preference for "25 correct auto + 12 review + 6 manual +
    0 errors" over "40 auto + 3 wrong". **Deliberately out of scope for this pass** (disclosed, not
    forgotten): variant/category detection, lookup detection, numeric-threshold/condition detection (all
    higher-risk pattern-matching that would touch document generation directly), automatic working-colour
    preselection, `nearestHeading`/`headingLevel`/`aboveCellText`/`belowCellText` context fields (fragile
    under `vMerge`/`gridSpan` — no existing precedent to build the column-alignment logic on), full bulk UI
    actions beyond "apply all high-confidence" (multi-select accept/reject, bulk-mark-as-manual/constant),
    an "undo auto-configuration" action, a downloadable debug report, and any validation against real
    customer documents (no such files available in this environment — validated against synthetic
    `FixtureBuilder`/`test/group26-kreator-wzorow.test.js` fixtures only).
  - **Audit 2026-09-10 ("0 kandydatów" in production, commit `6a7705e`)** — history, superseded by the Open
    XML migration above, kept because it explains *why* Word COM automation for this kind of structural
    scan/mutate work turned out to be so fragile (the actual motivation for migrating away from it, not just
    "Word is slow"). The first version of the scan/build pipeline shipped *never* having actually run
    `-Mode candidates` or `build-template.ps1` against live Word, and it turned out to be almost entirely
    broken, catching zero of it because every failure mode silently degraded to "0 candidates" instead of an
    error. Root causes, all confirmed by hand against a real Word COM session:
    - `Find.Font.HighlightColorIndex` and bare `Find.Shading` **don't exist** as properties on Word's `Find`
      object — both threw `ArgumentException`, swallowed by a blanket `catch { break }` around `Find.Execute()`.
    - `Find.Highlight = $true` itself returned **false-positive matches** (a "ghost" of the last real match)
      once genuine highlights were exhausted in a story — worse than merely not finding anything.
    - `StoryRanges.NextStoryRange` chains multiple instances of the *same* story type (e.g. per-section
      headers) — it does **not** cross from `main` into `header`/`footer`.
    - `Document.Range(start, end)` addresses **only** the `main` story — every other story (header/footer/
      footnote/textframe) has its own Start/End numbering from zero, and two different shapes' TextFrames can
      report *identical* Start/End despite being physically unrelated.
    - `Documents.Open(...)`'s **document-level** `Visible` parameter (12th positional arg) — distinct from
      `Application.Visible` — had to be `$true`, or `Shape.TextFrame` never fully initialized.
    - A table cell's trailing paragraph-mark + end-of-cell-marker (`Chr(13)` + `Chr(7)`) collapsed into a
      **single** position in Word's Range addressing even though `.Text` reported them as two characters.
    - Replacing a shape's text could make Word **delete the shape outright** if it was anchored to a
      paragraph that got mutated first elsewhere in the same build.
    - Unrelated finding, not a code bug: that session's dev/test machine had a broken `ConvertFrom-Json`
      for arrays of complex objects (collapses N objects into 1 with space-joined property values) after an
      OS reset — reproducible with a trivial 3-object array, nothing to do with Kreator code. Not routed
      around in the (now-superseded) shipped code; flagged here in case it recurs on that machine again.

Each app's `data/`, `logs/`, `uploads/`, `output/`, `tmp/` directories are runtime state (uploads, job
data, generated output), not source — they're excluded from `scripts/check-project.js` and should not be
treated as reference material.

### Security posture (applies uniformly, replicate when adding an app)

Every app's `server.js` independently sets up the same pattern near the top of the file — when adding a
new app, copy this rather than inventing a new one:

- A fixed `SECURITY_HEADERS` object (CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, locked-down `Permissions-Policy`) applied to every response.
- A same-origin-only mutation guard: any non-`GET`/`HEAD`/`OPTIONS` request must carry
  `X-Scyzoryk-Request: 1` or gets a 403. Front-end JS (`public/*.js`) must set this header on every
  fetch that isn't a plain GET. `scripts/security-smoke-test.js` asserts this behavior.
- `express-rate-limit` on API routes.
- `multer` disk storage with sanitized filenames (strip accents/diacritics, whitelist
  `[a-zA-Z0-9._-]`, random-prefixed) and MIME/extension allowlists per upload field.
- Everything binds to `127.0.0.1` only (`SCYZORYK_HOST` env var) — this is explicitly a local-only tool,
  not meant to be exposed on the network.
- **Host header allowlist** (audit 2026-10-20, DNS rebinding): `lib/localRequestSecurity.js#isAllowedHost`
  (127.0.0.1, localhost, `*.localhost`, ::1, `SCYZORYK_HOST`) runs inside `applySecurityHeaders` (every
  child app) and at the top of the panel's `http.createServer` handler — any other `Host` gets 403. Without
  it a malicious page re-pointing its domain to 127.0.0.1 was "same origin" and could send
  `X-Scyzoryk-Request`. `scripts/security-smoke-test.js` now checks all 14 tools + panel (health, 403 without
  the header, 403 for a foreign Host).
- Rate limits: general `apiLimiter` never counts GETs (UIs poll/refresh constantly) and is ~600/15 min;
  only `heavyJobLimiter` throttles real work. Note `req.path` inside `app.use('/api', limiter)` has **no**
  `/api` prefix (Kreator's skip regex silently never matched → 429 mid-configuration). Dokumenty seryjne's
  photo batches (100 files each) use their own `imageBatchLimiter` — they used to exhaust the heavy limit
  (10) for folders >~900 photos.

### Shared code

- `lib/hardening.js` — shared root-level utilities required by every child app via a relative path
  (`../../lib/hardening`): `setupProcessDiagnostics` (crash/uncaughtException logging to
  `logs/<app>.jsonl` + Node diagnostic reports), `applyHttpTimeouts`, `runPowerShell` (spawns PowerShell
  with UTF-8 output forced, since Windows PowerShell 5.1's pipe encoding mangles Polish characters),
  `scheduleCleanup`/`cleanupOldFiles` (periodic sweep of upload/output/tmp dirs), `createSerialQueue`,
  JSON-line log helpers. Treat this file as the one place to fix cross-cutting infra behavior.
- `shared-styles/theme.js` (loaded blocking in `<head>` of every page, incl. pomoc pages) — besides the dark-mode
  toggle it now (UX pass 2026-09-29, `test/group31-ux-przeglad.test.js`) stores the theme in a **cookie**
  (`scyzorykTheme`, port-independent, so one choice applies to all tools; localStorage is only a fallback),
  exposes `window.ScyzorykUI = { plural, escapeHtml, friendlyError }` (Polish plural forms; raw
  `Failed to fetch`/`EBUSY`/`EPERM`/`ENOENT`/multer texts → Polish with a next step) and installs a global
  guard so a file dropped *outside* a drop zone no longer navigates the browser away from the tool
  (native `<input type=file>` untouched). Server-side counterpart: `lib/uploadErrors.js#polishErrorMessage`.
  Same pass, notable behaviour changes: Varmero no longer remembers gmina/kod/strefa/nazwa inwestycji and
  refuses a second concurrent batch (409 + UI re-attaches to the running job after F5, also in Ecodan);
  both formularze previews are outside `heavyJobLimiter`; Ecodan clears the address list when the Excel/
  location changes; drukarka keeps unsent files in the queue after a print/save error and remembers
  printer settings; drukarka-projekty disables printing after any change made after "Zatwierdź"
  (`markQueueStale`); pieczątki autosave the current stamps (`pieczatki.biezace`); OCR shows status/errors
  in the active step and warns before unload; nazywarka turns "/" into "-" and has "Zmień folder";
  pipeline rejects ticked steps without their folder (client + server) and shows `bladOgolny`;
  tworzenie-folderow reports per-folder failures and lets simple mode finish a partially created set;
  the panel explains why a tool failed to start (`describeChildProblem`, e.g. EADDRINUSE).
  Follow-up (same day, `test/group32-poprawki-ux.test.js`): "Zapisz jako PDF" in both printers no longer
  deletes earlier saves — `lib/printing.js#archivePreviousSaveAsPdf` moves them to
  `poprzednie zapisy/<YYYY-MM-DD HH.MM.SS>` and keeps the newest 5 sets; wnioski folder mode
  (`POST /api/wm-folder/convert`) validates synchronously, returns 202 `{jobId,total}` and runs in the
  background (`GET /api/wm-folder/jobs/:id`, `POST .../cancel`; client resumes via sessionStorage
  `wnioski.wmFolderJob`); pieczątki keep their own `selectedPdfs` list (append in batches, ✕ per file);
  OCR stores `{analysisId, table settings}` in sessionStorage `ocr.session` and after F5 restores steps 3/3b
  from `GET /api/ocr/analysis/:id` (manual field edits are not restored). Document engine:
  `Merge/ImageCompressor.cs` (called from `TemplateCleaner.CleanTemplate`) downsamples template images to
  220 ppi of their displayed size and recompresses heavy JPEGs (q85/q80); `PhotoGallery.PrepareImage` also
  recompresses unresized heavy JPEGs. Real Wierzchlas PDF 11.2 MB → 6.95 MB (Word: 4.96 MB). Disable with
  `SCYZORYK_NO_IMAGE_COMPRESSION=1`.
- `shared-styles/` (`tokens.css` → `components.css` → the app's own `app.css`, plus `icons.svg`, `theme.js`)
  is served by the panel and every app under `/shared` and **is** the single source of truth for looks:
  one edit changes all 14 tools. Read `docs/UI-DESIGN-SYSTEM.md` first. Since the 2026-12-30 refresh:
  neutral header bar everywhere (`--bg-header`), action colour is **navy** (`--brand-*`; the owner rejected an all-red UI — red is reserved
  for the small logo (`--logo-bg`) and errors/deletion (`--danger-*`)), the panel is a side
  menu (one `.view` per kind of work, `#hash` routed in `public/inline-1.js`) whose default view is the ordered
  "krok po kroku" list, tool pages start with `.tool-intro` (no more `.hero`/`.kicker`,
  enforced by `test/group21-shared-ui.test.js`), `theme.js` wraps every plain `<input type=file>` in
  `.file-picker`, and `.path-row` inputs suggest recently used folders shared across tools via a cookie
  (opt out with `data-no-path-history` — Nazywarka's scanner path is deliberately never remembered).
  A file input that JS clears (`value = ''`) must not be `required`: the browser then silently blocks every
  submit (this broke Pieczątki PDF completely in v1.7.0–1.8.2).
- Printing apps (`drukarka`, `drukarka-projekty`) share printing logic via `lib/printing.js` +
  `lib/printing/print-file.ps1` (+ vendored `SumatraPDF.exe` and `lib/printing/ghostscript/`) —
  consolidated 2026-07-15 from two bit-identical per-app copies that had already started drifting
  (virtual-printer filter regex, which process names got closed after a batch). Each app passes its own
  `logDir` (`apps/<name>/data`) into `printFileWindows()` so `print-log.txt` stays per-app despite the
  shared script. `.docx` is **never printed by Word** when the document engine + x2t are available:
  `printFileWindows` first renders it to a temp PDF (`convertDocxBatchToPdf`, `%TEMP%\scyzoryk_print_*.pdf`,
  deleted 5 min later / swept by `cleanupStaleEngineTempFiles`) and prints that PDF through the normal
  Sumatra → Ghostscript path. Only `.doc`, or a machine without x2t, still goes to `Invoke-PrintWithWordCom`.
  After sending the file, `print-file.ps1` polls the printer's own job queue
  (`Get-PrintJob`) for up to 20s to confirm a new job actually appeared before reporting success — no
  fire-and-forget confirmation.
  - **Paper size (2026-11-09, bizhub C258 printed nothing)**: Sumatra's command-line print sets
    `dmPaperSize` from the PDF's *first page* with ±0.01" tolerance (Letter → Letter, a slightly-off scan →
    0 = custom size); Konica Minolta then holds the job on its panel waiting for paper while Lexmark/Brother
    silently use A4. `lib/printing.js#detectPrintPaper` (pdf-lib loaded from the calling app's `cwd`) maps
    the first page to `A4`/`A3` (`paperKindForPageSize`: up to halfway between A4 and A3 → A4, larger → A3)
    and `print-file.ps1 -PaperKind` passes `-print-settings "paperkind=9|8,shrink"` to Sumatra and
    `-sPAPERSIZE -dFIXEDMEDIA -dPDFFitPage` to Ghostscript. `SCYZORYK_PRINT_PAPER=off` restores the old
    behaviour, `=A4` forces A4. `print-log.txt` now records driver, port, paper and the job's status.
  - **Universal printing (2026-12-01, `test/group35-druk-uniwersalny.test.js` + Pester)** — same engine
    behaviour on WSD, TCP/IP, IPP Class Driver, shared `\\server\queue` and A4-only printers:
    - Paper is matched to the driver: `Win32_Printer.PrinterPaperNames` → `Get-PaperSupportFromNames` →
      `Resolve-PrintPaperKind` (A3 PDF on a printer without A3 → A4 + shrink; no A4 → nothing forced).
      Verified live: none of the office printers has A3. (System.Drawing/DeviceCapabilities fail for IPP/WSD.)
    - Pre-flight `Get-PrinterBlockingReason` → `PRINT_PRINTER_BLOCKED`: no printer/no default, printer
      unknown to both `Get-Printer` and WMI (gs `mswinpr2` otherwise opens a hidden printer dialog and
      hangs ~90s), `WorkOffline`, queue `Paused`. Status `Offline` is deliberately **not** blocking (WSD
      Lexmarks report Offline while asleep and wake on a job).
    - Confirmation = `New-PrintQueueSnapshot` + `Find-NewPrintJobEvidence`: a new job Id **or** a rise in
      the spooler counter `Win32_PerfRawData_Spooler_PrintQueue.TotalJobsPrinted` (fast TCP/IP printers
      print and drop small jobs before we poll → used to be a false `PRINT_NOT_CONFIRMED`).
      `Get-PrintJobIds` uses `-ErrorAction Stop`: an unreadable queue is `$null` (= untracked), never an
      empty set (that made every print to such a queue wait 20s and report failure).
    - No duplicates: before Ghostscript runs, the script checks whether Sumatra already left a job; gs gets
      its own fresh snapshot. Untracked queue: the engine is no longer killed at once, only at the deadline.
    - A hung engine (Sumatra `-exit-when-done` on WSD) is closed by `Stop-PrintEngineAfterSpooling` once
      the job loses the `Spooling` status (EndDoc done) — previously it stayed as a hidden orphan holding
      the PDF open. Still spooling at the deadline → left alone (never truncate a document).
    - `Wait-ForPrintJobProgress` deadline 60s (was 90); Node raises any `timeoutMs` below
      `PRINT_SCRIPT_MIN_TIMEOUT_MS` (5 min) — the apps' old 120s killed the script before gs could start.
  - **"Przerwij drukowanie"** (`POST /api/print/cancel` in both printers, `test/group34-*`):
    `printService.createPrintRun(printerName)` snapshots the queue's job Ids before the series; its
    `signal` goes to `printFileWindows` → `runPowerShell` (`lib/hardening.js`, kills the whole tree with
    `taskkill /T /F` — plain `child.kill()` left Sumatra/gs running) and to `wait()`. After cancelling,
    `removeQueuedJobs()` removes jobs that appeared since the snapshot and belong to `$env:USERNAME`.
    drukarka keeps unsent files in its queue; drukarka-projekty clears the queue as before and names the
    first unsent file. UI shows the button only while `status.cancellable` (not for "Zapisz jako PDF").
  - Engine order: SumatraPDF (`-print-to`) first, **Ghostscript** (`mswinpr2` device, GDI printing) as the
    only fallback — replaced Adobe Acrobat 2026-08-13 (Acrobat couldn't legally ship inside the
    installer; a machine without it installed simply couldn't print). Some WSD/network printers
    (confirmed: Brother, Lexmark) have Sumatra's `-exit-when-done` hang indefinitely without ever
    exiting, even after it has already handed the job to the spooler — `print-file.ps1` no longer
    force-kills on a bare timeout (that truncated an in-flight WSD transfer once, losing a page — audit
    2026-08-12); `Wait-ForPrintJobProgress` (shared by both engines) treats the job appearing in the
    queue as success (`PagesPrinted` never moved on Flexi-archiwum2, so progress tracking was dropped)
    and only kills+falls back when no job appears at all before the deadline. Ghostscript needs `-dNoCancel` to suppress `mswinpr2`'s own built-in
    progress/cancel dialog (documented in its `Devices.rst`, not a Scyzoryk-side window hack like the
    old Acrobat hide-loop was) — runs with `SAFER` left at its (gs 9.50+) default and only
    `--permit-devices=mswinpr2` granted, deliberately never `-dNOSAFER`, since this interprets
    user-uploaded PDF content.

- **Document engine (Open XML, no Word COM)** — `lib/documentEngine.js` is the only Node entry point to
  `tools/Scyzoryk.DocumentEngine` (C#/.NET 8, Open XML SDK; built by `scripts/build-document-engine.ps1`,
  which runs `tools/Scyzoryk.DocumentEngine.Tests` first). One JSON file in, one JSON file out (UTF-8, no
  BOM, in `%TEMP%`), exit code 0/1; commands: `scan-palette`, `scan-candidates`, `build-template`,
  `mail-merge` (streams JSON lines on stdout), `render-pdf`, `convert-wm`. Exe lookup:
  `SCYZORYK_DOCUMENT_ENGINE_PATH` → `<install>/Scyzoryk.DocumentEngine.exe` → `tools/.../publish/`.
  - **PDF renderer**: ONLYOFFICE `x2t.exe` (AGPL v3, run as a separate unmodified program — chosen
    2026-09-28 over LibreOffice (lost images), Syncfusion (paid for this company size) and DocumentBuilder
    (watermark)). `resolveOnlyOfficeDir()`: `SCYZORYK_ONLYOFFICE_DIR` → `<install>/onlyoffice` →
    `tools/onlyoffice` (dev, fetched by `scripts/fetch-onlyoffice-x2t.ps1`, gitignored, ~180 MB).
    AGPL v3 text + source info live in the repo at `third-party/onlyoffice/` and are copied next to the
    binaries by both the fetch script and the installer build.
    `getPdfRendererMode()` = `onlyoffice` when x2t is found, else `word` (Word COM only to save the finished
    DOCX as PDF); `SCYZORYK_PDF_RENDERER=onlyoffice|word` forces it. `pdfRendererInput()` is what every
    command gets (`pdfRenderer` + `onlyOfficeDir`). x2t needs a font index built from the *target*
    machine's fonts (`sdkjs/common/AllFonts.js`) — the engine builds it on first use via `docbuilder.exe`;
    never ship the build machine's copy.
  - Installer: `build-installer.ps1` step 3c copies `tools/onlyoffice` → staging `onlyoffice/` (fetching it
    if missing, dropping `AllFonts.js`/`font_selection.bin`/`fonts.log`); `scyzoryk.iss` installs it in
    the **full** variant only, and `generate-runtime-fingerprint.js` hashes `onlyoffice/WERSJA.txt`, so a
    new x2t version forces the full installer on update.
  - Temp files: the engine's JSON files are removed on process close/error; once per Node process
    `cleanupStaleEngineTempFiles()` sweeps leftovers older than 6 h (`docengine-*.json`,
    `scyzoryk_x2t_*`, `scyzoryk_pdf_*`, `scyzoryk_fonts_*`) from `%TEMP%` (hard-killed runs).
  - The engine never truncates `logPath`/`debugJsonPath` — Node owns their lifecycle (multi-template
    batches append to one log).
  - Tests: `tools/Scyzoryk.DocumentEngine.Tests` (xUnit, no Word/x2t) and `test/group27-document-engine.test.js`
    (Node; its two integration tests run the real exe + x2t when both exist, otherwise skip).

### Native launcher (`launcher/Scyzoryk.Launcher`, installed as `Scyzoryk.exe`)

- C#/.NET 8, self-contained single-file, no console (`OutputType=WinExe`) — the **only** normal way to
  start the installed app: desktop/Start Menu shortcuts, post-install "run now", autostart (Scheduled
  Task), and the updater's post-update restart all invoke `{app}\Scyzoryk.exe` directly. It replaced a
  chain of `Uruchom-Scyzoryk.cmd` → `is-panel-alive.ps1`/`stop-scyzoryk.ps1` → `cscript run-hidden.vbs` →
  `STARTUJ-SCYZORYK-CICHO.cmd` → `node server.js` → `wait-and-open-panel.ps1`, which was flagged as
  looking like a malware dropper to AV heuristics. Does **not** replace the panel UI (still the browser)
  and does **not** remove the installer's own unsigned-EXE SmartScreen warning (separate, unaddressed
  topic — no code signing implemented).
- 5 CLI modes only: no args (ensure server running, open browser once), `--autostart` (ensure running,
  never open browser, used by the Scheduled Task and by `--apply-update` post-update), `--stop` (kill
  only this install's own `node-runtime\node.exe`, used by `[UninstallRun]` and `--apply-update`),
  `--health` (single `/api/health` check, never starts anything), `--apply-update <installerPath>
  <expectedVersion>` (stop → run installer silently → restart → verify the new version actually
  answers `/api/health` → write `Updates\last-result.json` — `UpdateApplier.cs`, ported 2026-08-05 from
  the deleted `scripts/run-update.ps1`; see below for why). Single-instance coordination is a named
  `Local\...` Mutex derived from a hash of the install path (`InstallPaths.cs`) — guards only the
  "start the server" step, never held while opening the browser or during `--apply-update`.
- The updater (`lib/updateService.js`) spawns a **copy of the already-installed `Scyzoryk.exe`** with
  `--apply-update`, never PowerShell — this replaced a `powershell.exe -ExecutionPolicy Bypass
  -WindowStyle Hidden -File run-update.ps1` chain after it was caught for real (2026-08-05, owner's
  corporate laptop) being silently killed by the company's EDR: 0 bytes of stdout/stderr ever captured,
  the process never showed up in `Get-Process`, and *nothing* logged locally (Defender operational log,
  Protection History, AppLocker — all empty) — a textbook "hidden interpreter spawns another hidden
  interpreter which runs an unsigned installer" dropper heuristic. Manually double-clicking the same
  installer in the foreground never triggered it — confirming the shape of the process tree was the
  trigger, not the installer file itself. `Scyzoryk.exe --apply-update` removes the interpreter hop
  entirely (no window to begin with, since it's `OutputType=WinExe`); no guarantee it dodges every EDR,
  but it matches how Chrome/VS Code/Slack self-update. `InstallPaths.UpdateRoot`/`DataRoot` mirror
  `server.js`'s `resolveUpdateRoot()`/`lib/appPaths.js`'s `getDataRoot()` exactly, including the same
  `SCYZORYK_UPDATE_ROOT`/`SCYZORYK_DATA_ROOT` override env vars (also used to isolate
  `UpdateApplierTests.cs` from the real `%LOCALAPPDATA%`).
- **Update flow (2026-12-30)**: panel downloads + verifies in the background (`updateService.startInstall`,
  resumes broken downloads with `Range`), then writes `Updates/pending-update.json`. It is applied either
  (a) by "Zainstaluj teraz" → `POST /api/update/apply` → `updateService.applyNow()`, which refuses while
  printing or while any tool is busy (`getBusyTools`: `X-Scyzoryk-Busy` response header counting in-flight
  mutations in `lib/localRequestSecurity.js`, `busy`/`queue` in `/api/health`), spawns the launcher copy and
  confirms it started by its fresh `logs/update-*.log`; or (b) at the next cold start
  (`LauncherApp.ApplyPendingUpdateIfAnyAsync` — skipped when the panel already answers, so clicking the
  shortcut no longer kills running work). After installing, `UpdateApplier.RestartLauncher` brings back the
  tray icon (and the panel for a manual start). Any refusal/failure leaves the marker for the next start.
  - **Root cause of the v1.1.14–1.1.17 failures**: `Process.Kill(entireProcessTree: true)` throws
    `InvalidOperationException` when the *caller* is a descendant of the target; an updater spawned from the
    panel is a descendant of both `node.exe` and the tray `Scyzoryk.exe`, and the exception was swallowed as
    "already dead". Always kill through `ProcessManager.TryKillProcess` (falls back to plain `Kill()`);
    `ProcessManagerAncestorKillTests` reproduces it with real processes.
  - Release notes shown in the panel come from `docs/zmiany/<version>.md` (Polish, user-facing, plain
    bullets) via `release-public-installer.yml`; without that file users see GitHub's empty auto-notes.
- User-visible address is `http://scyzoryk.localhost:3000` (`InstallPaths.PanelUrl`, always this fixed
  label regardless of `SCYZORYK_HOST`) — `.localhost` is a reserved TLD (RFC 6761): every modern browser
  and Windows itself resolve any `*.localhost` name straight to loopback, with no hosts-file entry, no
  DNS, and no admin rights. This replaced an earlier `scyzoryk.projektowy` hosts-file entry
  (2026-08-05) — that approach needed `scripts/install-autostart.ps1` to self-elevate via UAC once, just
  to write `%WINDIR%\System32\drivers\etc\hosts`; `.localhost` needs none of that, so the elevation code
  was deleted outright, not just disabled. The launcher's own internal health probe (`InstallPaths.HealthUrl`)
  deliberately stays on `Host` (`127.0.0.1` by default) instead of the `.localhost` label — a plain IP is
  more reliable for a same-process loopback check than depending on name resolution. Do not reintroduce
  hosts-file editing or a custom TLD here without a real reason — `.localhost` was chosen specifically to
  avoid both HTTPS/certificate complexity (tried and reverted the same day — self-signed certs trusted via
  `CurrentUser\Root`, even through `certutil.exe -addstore -f`, still popped a native Windows "security
  warning" dialog on this dev machine, breaking the "zero manual steps" goal) and hosts-file/UAC complexity.
- Built by `scripts/build-launcher.ps1` (checks .NET SDK 8, runs the launcher's own xUnit tests, `dotnet
  publish`), called from `scripts/build-installer.ps1` before staging — treat "build the launcher" and
  "stage it into the installer" as separate steps if you touch this, so a future Authenticode-signing
  step can slot in between without restructuring either script. `dotnet`/`.NET SDK 8` was not available
  in the sandbox this was originally built in — CI (`actions/setup-dotnet@v4` in all 3 installer
  workflows) is the first real `dotnet build`/`dotnet test`/`dotnet publish` of this project; verify there
  before trusting it compiles.

## Practical notes

- Requires a portable Node.js install and a local Microsoft Word install (Windows-only tool; PowerShell
  scripts and `.cmd` launchers are first-class, not incidental).
- `.npmrc` forces `registry=https://registry.npmjs.org/` — some target machines have a broken/internal
  registry configured globally, so don't remove this.
- Don't leave manual `*.bak-przed-*` backup files or stray runtime artifacts (`server.pid`,
  `server_*.log`) checked into app directories — this repo IS tracked in git, so prefer relying on
  history for reversibility instead of hand-kept backup copies. Delete stray ones when found; nothing in
  the codebase reads them (`check-project.js` only picks up files ending in exactly `.js`/`.ps1`).

## Git, CI i release

- **`main` to jedyny długowieczny branch** (od 2026-08-20 — wcześniej realny rozwój szedł na
  `ui-redesign-v1`, a `main` był miesiącami nieaktualny; ta rozbieżność została naprawiona, historia
  `ui-redesign-v1` została scalona do `main` force-pushem, a sam branch `ui-redesign-v1` usunięty z
  origin). Nie twórz osobnego długożyjącego brancha "roboczego" bez wyraźnej potrzeby — pracuj na `main`
  (albo krótkotrwałym branchu feature/fix, jeśli akurat jest taki zwyczaj), żeby uniknąć tego samego
  rozjazdu ponownie.
- Trzy workflowy instalatora w `.github/workflows/`. Dwa z nich mają automatyczny trigger na push do
  `main` (nie z żadnego innego brancha — jeśli kiedyś znowu praca przeniesie się na osobny branch,
  PAMIĘTAJ zaktualizować triggery `branches:` w tych plikach, inaczej po cichu przestaną się odpalać):
  - `build-internal-installer.yml` ("Zbuduj instalator deweloperski") — **wyłącznie `workflow_dispatch`**
    (audyt 2026-08-20 — automatyczny push-trigger na `main` był niepotrzebny, właściciel go nigdy nie
    używał, tylko przeszkadzał odpalając się równolegle z prawdziwą pracą/releasem, w tym w trakcie
    releasu, bo `build-ready-installer.yml` sam commituje do `main` w trakcie swojego przebiegu). Buduje
    instalator bez sekretów, do testów technicznych — odpalaj ręcznie, tylko kiedy faktycznie potrzebny.
  - `build-ready-installer.yml` ("Zbuduj gotowy instalator Windows") — dwa joby na świeżych maszynach
    Windows (build+test+zrzuty ekranu+finalny build, potem świeża instalacja finalnego EXE i pełna
    weryfikacja). Triggerowany `workflow_dispatch` albo pushem zmieniającym `.github/run-ready-installer`
    (celowy "ręczny przycisk jako commit"). Job `prepare_final` ma `contents: write` i commituje świeżo
    złapane zrzuty ekranu z powrotem do `public/instrukcja-images/` — bez tego repo miałoby na stałe
    nieaktualne zrzuty, bo wcześniej żyły tylko w efemerycznym workspace runnera.
  - `release-public-installer.yml` ("Opublikuj publiczny instalator") — jedyny mechanizm realnego
    wydania: tag `vMAJOR.MINOR.PATCH` (SemVer, patrz `lib/updateVersion.js`) → pełne testy → build →
    świeża instalacja → GitHub Release. To jest źródło, z którego `lib/updateService.js` sprawdza
    aktualizacje (`GET /repos/{repo}/releases/latest`) — triggerowany tagiem, nie branchem, więc zmiana
    brancha domyślnego go nie dotyczy.
- **Force-push do brancha z push-triggered workflow potrafi ominąć filtry `paths:`** — GitHub nie umie
  policzyć diffu względem starej historii po force-pushie i w takim wypadku odpala workflow mimo że
  żadna z wymienionych ścieżek faktycznie się nie zmieniła (zaobserwowane na żywo 2026-08-20: force-push
  scalający `ui-redesign-v1` do `main` odpalił też `build-ready-installer.yml`, mimo że `.github/run-ready-installer`
  w ogóle nie było w tym commicie). Zwykły (nie-force) push liczy diff poprawnie.
- **Nigdy nie uruchamiaj żadnego workflow GitHub Actions (`gh workflow run`, ani żadnego pusha, o którym
  wiesz, że sam coś odpali) bez wyraźnego potwierdzenia użytkownika** — to dotyczy też release'u
  (tagowania i pushowania taga). Jeśli push do brancha z push-triggered workflow jest nieunikniony,
  jawnie uprzedź, że coś się może samo odpalić, zanim to zrobisz.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
