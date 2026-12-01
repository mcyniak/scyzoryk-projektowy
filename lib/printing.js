const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { runPowerShell } = require('./hardening');
const { toAsciiSafe } = require('./diacritics');

const PRINT_SCRIPT = path.join(__dirname, 'printing', 'print-file.ps1');

// Filtrowane z listy - to nie sa fizyczne drukarki, tylko wirtualne
// "sterowniki" ktore i tak nie maja sensu do wyboru w tym narzedziu.
const VIRTUAL_PRINTER_PATTERN = /onenote|print to pdf|xps document writer|^fax$|send to (onenote|microsoft)/i;

async function listPrinters() {
  const result = await runPowerShell(null, [
    '-Command',
    'Get-CimInstance Win32_Printer | Select-Object Name,Default | ConvertTo-Json -Compress'
  ], { cwd: __dirname, timeoutMs: 15000, windowsHide: true });

  let parsed;
  try { parsed = JSON.parse(result.stdout || '[]'); } catch { parsed = []; }
  if (!Array.isArray(parsed)) parsed = [parsed];

  return parsed
    .filter(p => p && p.Name && !VIRTUAL_PRINTER_PATTERN.test(p.Name))
    .map(p => ({ name: p.Name, isDefault: !!p.Default }));
}

function safeName(name) {
  return String(name || 'plik')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

// Node.js pozwala w surowych naglowkach HTTP tylko na znaki Latin-1. Polskie
// znaki takie jak Z, N, A, L, E, S, Z (poza o/O, ktore akurat miesci sie w
// Latin-1) wywalaly caly request bledem 400 "Invalid character in header
// content [\"Content-Disposition\"]" - to byla przyczyna "podglad nie dziala"
// dla plikow z polskimi znakami w nazwie. Budujemy naglowek zgodnie z RFC
// 6266/5987: ASCII-owy fallback w filename= (dla starych klientow) i
// poprawnie zakodowana pelna nazwa w filename*=UTF-8''...
function contentDispositionHeader(disposition, filename) {
  const raw = String(filename || 'plik').replace(/"/g, '');
  const asciiFallback = toAsciiSafe(raw)
    .replace(/[^\x20-\x7E]/g, '_') || 'plik';
  const encoded = encodeURIComponent(raw).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

// Przerwanie druku przez uzytkownika (przycisk "Przerwij drukowanie" w
// apps/drukarka i apps/drukarka-projekty). Kod ABORTED pochodzi z
// lib/hardening.js#runPowerShell (zabity print-file.ps1 razem z Sumatra/gs).
function createPrintCancelledError() {
  const err = new Error('Przerwano drukowanie.');
  err.code = 'PRINT_CANCELLED';
  return err;
}

function isPrintCancelled(err) {
  return !!err && (err.code === 'PRINT_CANCELLED' || err.code === 'ABORTED');
}

// Z signal: konczy sie od razu bledem PRINT_CANCELLED po przerwaniu - bez
// tego klik "Przerwij" czekalby do konca odstepu miedzy plikami.
function wait(ms, signal) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(createPrintCancelledError());
    const onAbort = () => { clearTimeout(timer); reject(createPrintCancelledError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function psPrinterNameExpr(printerName) {
  return printerName
    ? psQuote(printerName)
    : "(Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -First 1).Name";
}

// Zdjecie Id zadan w kolejce drukarki PRZED seria - "Przerwij" usuwa potem
// tylko zadania, ktore pojawily sie w trakcie serii (i naleza do tego
// uzytkownika Windows), nie cudze/starsze. null = kolejka nieczytelna.
async function snapshotPrintJobs(printerName, options = {}) {
  const runPowerShellImpl = options.runPowerShell || runPowerShell;
  const command = `
    $ErrorActionPreference = 'Stop'
    $name = ${psPrinterNameExpr(printerName)}
    if (-not $name) { throw 'Brak drukarki domyslnej.' }
    $ids = @(Get-PrintJob -PrinterName $name | ForEach-Object { [int]$_.Id })
    ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ printerName = $name; jobIds = $ids })
  `;
  try {
    const result = await runPowerShellImpl(null, ['-Command', command], { cwd: __dirname, timeoutMs: 15000, windowsHide: true });
    const parsed = JSON.parse(String(result.stdout || '').trim());
    if (!parsed || !parsed.printerName) return null;
    const jobIds = Array.isArray(parsed.jobIds) ? parsed.jobIds : (parsed.jobIds == null ? [] : [parsed.jobIds]);
    return { printerName: parsed.printerName, jobIds: jobIds.map(Number).filter(Number.isFinite) };
  } catch (_) {
    return null;
  }
}

async function removePrintJobsSince(snapshot, options = {}) {
  if (!snapshot || !snapshot.printerName) return { ok: false, removed: [] };
  const runPowerShellImpl = options.runPowerShell || runPowerShell;
  const beforeIds = snapshot.jobIds.length ? snapshot.jobIds.map(id => String(Math.trunc(id))).join(',') : '';
  const command = `
    $ErrorActionPreference = 'Stop'
    $before = @(${beforeIds})
    $removed = @()
    foreach ($job in @(Get-PrintJob -PrinterName ${psQuote(snapshot.printerName)})) {
      if ($before -contains [int]$job.Id) { continue }
      if ($job.UserName -and $job.UserName -ne $env:USERNAME) { continue }
      try { Remove-PrintJob -InputObject $job -ErrorAction Stop; $removed += [string]$job.DocumentName } catch {}
    }
    ConvertTo-Json -Compress -InputObject @($removed)
  `;
  try {
    const result = await runPowerShellImpl(null, ['-Command', command], { cwd: __dirname, timeoutMs: 30000, windowsHide: true });
    const parsed = JSON.parse(String(result.stdout || '').trim() || '[]');
    return { ok: true, removed: Array.isArray(parsed) ? parsed : [parsed] };
  } catch (_) {
    return { ok: false, removed: [] };
  }
}

// Jedna seria druku z mozliwoscia przerwania. Wywolujacy: snapshot() przed
// pierwszym plikiem, signal do printFileWindows/wait, a po przerwaniu
// removeQueuedJobs() - zadania tej serii, ktorych drukarka jeszcze nie
// pobrala, znikaja z kolejki Windows (to, co juz wydrukowane, zostaje).
function createPrintRun(printerName, options = {}) {
  const controller = new AbortController();
  let snapshotPromise = Promise.resolve(null);
  return {
    signal: controller.signal,
    get cancelled() { return controller.signal.aborted; },
    cancel() { controller.abort(); },
    throwIfCancelled() { if (controller.signal.aborted) throw createPrintCancelledError(); },
    snapshot() {
      snapshotPromise = snapshotPrintJobs(printerName, options);
      return snapshotPromise;
    },
    async removeQueuedJobs() {
      // Spooler potrzebuje chwili, zeby odnotowac zadanie zabitej wlasnie Sumatry.
      await wait(options.settleMs ?? 700);
      return removePrintJobsSince(await snapshotPromise, options);
    }
  };
}

// Komunikat dla uzytkownika po przerwaniu - wspolny dla obu drukarek.
function describeCancelledRun(sentJobs, totalJobs, cleanup) {
  let text = `⏹ Przerwano drukowanie (wysłano ${sentJobs} z ${totalJobs}).`;
  if (cleanup && cleanup.ok) {
    text += cleanup.removed.length
      ? ` Usunięto z kolejki drukarki zadania, których jeszcze nie wydrukowała: ${cleanup.removed.length}.`
      : ' W kolejce drukarki nie było już zadań tej serii do usunięcia.';
  } else {
    text += ' Nie udało się sprawdzić kolejki drukarki - jeśli coś jeszcze wychodzi, anuluj to w kolejce Windows lub na panelu drukarki.';
  }
  return text;
}

function buildPrintJobs(items, copies, copyMode) {
  const jobs = [];
  if (copyMode === 'set') {
    for (let copy = 1; copy <= copies; copy++) {
      for (const item of items) jobs.push({ item, copy, mode: 'set' });
    }
  } else {
    for (const item of items) {
      for (let copy = 1; copy <= copies; copy++) jobs.push({ item, copy, mode: 'file' });
    }
  }
  return jobs;
}

// Ustawia tryb jednostronnie/dwustronnie na poziomie DRUKARKI (nie
// pojedynczego zadania) - to jedyny sposob jaki daje Windows/SumatraPDF bez
// prawdziwego sterownika-per-job. WAZNE: to trwala zmiana domyslnej
// konfiguracji drukarki, wspoldzielona miedzy wszystkimi aplikacjami/osobami
// drukujacymi na tej samej (czesto sieciowej) drukarce - wywolujacy powinien
// to wywolywac tuz przed kazda seria wydrukow, tak jak juz robi apps/drukarka.
// Wyciagniete tutaj (bylo skopiowane tylko w apps/drukarka/server.js), zeby
// apps/drukarka-projekty moglo tez faktycznie respektowac wybor uzytkownika
// zamiast cicho go ignorowac (byl to prawdziwy blad - patrz historia audytu).
async function applyPrinterSides(sideMode, printerName, options = {}) {
  const platform = options.platform || process.platform;
  const runPowerShellImpl = options.runPowerShell || runPowerShell;
  if (platform !== 'win32') {
    return {
      ok: false,
      message: 'Ustawienie jednostronnie/dwustronnie jest dostepne tylko na Windows.'
    };
  }

  const mode = sideMode === 'two-sided' ? 'TwoSidedLongEdge' : 'OneSided';
  const label = sideMode === 'two-sided' ? 'dwustronnie' : 'jednostronnie';
  const targetPrinterPs = printerName ? "'" + String(printerName).replace(/'/g, "''") + "'" : '$null';
  const command = `
    $ErrorActionPreference = 'Stop'
    $printer = if (${targetPrinterPs}) { Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq ${targetPrinterPs} } | Select-Object -First 1 } else { Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -First 1 }
    if (-not $printer) { throw 'Brak drukarki domyslnej.' }
    $before = Get-PrintConfiguration -PrinterName $printer.Name | Select-Object -ExpandProperty DuplexingMode
    Set-PrintConfiguration -PrinterName $printer.Name -DuplexingMode ${mode}
    Write-Output ($printer.Name + '|' + '${label}' + '|' + [string]$before)
  `;

  try {
    const result = await runPowerShellImpl(null, ['-Command', command], { cwd: __dirname, timeoutMs: 15000, windowsHide: true });
    const line = String(result.stdout || '').trim().split(/\r?\n/).pop() || '';
    const [resolvedPrinterName, , previousDuplexingMode] = line.split('|');

    return {
      ok: true,
      printerName: resolvedPrinterName || printerName || '',
      previousDuplexingMode: previousDuplexingMode || null,
      message: resolvedPrinterName
        ? `Ustawiono drukarke ${resolvedPrinterName}: ${label}.`
        : `Ustawiono drukowanie: ${label}.`
    };
  } catch (err) {
    return {
      ok: false,
      previousDuplexingMode: null,
      message: `Nie udalo sie automatycznie ustawic trybu ${label}. Sterownik drukarki moze tego nie obslugiwac. Drukowanie bedzie wyslane z aktualnymi ustawieniami drukarki.`
    };
  }
}

async function restorePrinterSides(printerName, previousDuplexingMode, options = {}) {
  const platform = options.platform || process.platform;
  const runPowerShellImpl = options.runPowerShell || runPowerShell;
  if (platform !== 'win32' || !printerName || previousDuplexingMode == null) {
    return { ok: false, message: 'Brak danych potrzebnych do przywrocenia duplexu.' };
  }

  const printerPs = "'" + String(printerName).replace(/'/g, "''") + "'";
  const duplexPs = "'" + String(previousDuplexingMode).replace(/'/g, "''") + "'";
  const command = `
    $ErrorActionPreference = 'Stop'
    Set-PrintConfiguration -PrinterName ${printerPs} -DuplexingMode ${duplexPs}
    Write-Output 'OK'
  `;

  try {
    await runPowerShellImpl(null, ['-Command', command], { cwd: __dirname, timeoutMs: 15000, windowsHide: true });
    return { ok: true, message: 'Przywrocono poprzednie ustawienie duplexu.' };
  } catch (err) {
    return { ok: false, message: `Nie udalo sie przywrocic poprzedniego duplexu: ${err.message || err}` };
  }
}

async function withPrinterSides(sideMode, printerName, fn, options = {}) {
  const setup = await applyPrinterSides(sideMode, printerName, options);
  try {
    return await fn(setup);
  } finally {
    if (setup.ok && setup.previousDuplexingMode != null) {
      const restored = await restorePrinterSides(setup.printerName || printerName, setup.previousDuplexingMode, options);
      if (!restored.ok) console.error(restored.message);
    }
  }
}

// Audyt UX 2026-08-21: throw-y z wlasnym prefiksem PRINT_* (patrz
// print-file.ps1) sa juz napisane po polsku, plain-language - ale KAZDY inny
// wyjatek (np. brak skonfigurowanej drukarki domyslnej w Windows, surowy
// .NET/PowerShell stacktrace) leciał wczesniej 1:1 na ekran nietechnicznego
// pracownika biura. Dla nierozpoznanych bledow dodajemy czytelny naglowek,
// nie tracac oryginalnego tekstu (nadal potrzebny do realnej diagnostyki).
// Wydzielone jako czysta funkcja, zeby dalo sie to przetestowac bez realnego
// wywolania PowerShell.
function formatPrintError(err) {
  const details = String(err?.stderr || err?.stdout || err?.message || 'Nie udalo sie wyslac pliku do druku').trim();
  const rozpoznany = /^PRINT_(PATH|TARGETED_FAILED|NOT_CONFIRMED|PRINTER_BLOCKED):/.test(details);
  const wiadomosc = rozpoznany
    ? details
    : `Drukowanie nie powiodlo sie - drukarka moze byc wylaczona, niepodlaczona albo niedostepna w sieci. Sprawdz drukarke i sprobuj ponownie. (Szczegoly: ${details})`;
  return new Error(wiadomosc);
}

// Druk DOCX bez Worda: plik jest najpierw zamieniany na PDF silnikiem
// dokumentow (ONLYOFFICE x2t, to samo co "Zapisz jako PDF"), a potem idzie ta
// sama sciezka co kazdy PDF (SumatraPDF -> Ghostscript). Word COM
// (Invoke-PrintWithWordCom w PrintEngine.psm1) zostaje tylko dla .doc i dla
// komputera bez konwertera x2t / bez silnika dokumentow.
function shouldPrintDocxViaPdf(filePath) {
  if (path.extname(String(filePath || '')).toLowerCase() !== '.docx') return false;
  const documentEngine = require('./documentEngine');
  return documentEngine.isEngineAvailable() && !documentEngine.engineUsesWord();
}

// PDF posredni lezy w %TEMP% (nazwa rozpoznawana przez
// documentEngine.cleanupStaleEngineTempFiles) i jest usuwany z opoznieniem -
// spooler mogl jeszcze nie skonczyc czytac pliku, gdy print-file.ps1 zglosil
// pojawienie sie zadania w kolejce.
const PRINT_TEMP_PDF_DELETE_DELAY_MS = 5 * 60 * 1000;

async function convertDocxForPrint(filePath, options = {}) {
  const tempPdf = path.join(os.tmpdir(), `scyzoryk_print_${crypto.randomBytes(16).toString('hex')}.pdf`);
  let results;
  try {
    results = await convertDocxBatchToPdf(path.dirname(tempPdf), [{ inputPath: filePath, outputPath: tempPdf }], {
      app: options.app || 'drukarka',
      timeoutMs: options.convertTimeoutMs,
    });
  } catch (err) {
    throw new Error(`PRINT_PATH: Nie udalo sie przygotowac DOCX do druku (${path.basename(filePath)}): ${err.message}`);
  }
  const result = results[0];
  if (!result || !result.ok || !fs.existsSync(tempPdf)) {
    throw new Error(`PRINT_PATH: Nie udalo sie przygotowac DOCX do druku (${path.basename(filePath)}): ${(result && result.error) || 'brak PDF z silnika dokumentow'}`);
  }
  return tempPdf;
}

// Format papieru dla Sumatry/Ghostscripta (patrz komentarz przy
// $script:DmPaperKinds w printing/PrintEngine.psm1 - bizhub C258 nie drukowal
// PDF-ow w formacie Letter / "prawie A4"). Wg pierwszej strony, tak jak robi to
// Sumatra, ale z rozsadna tolerancja: wszystko do polowy drogi miedzy A4 a A3
// (w tym Letter, Legal, A5, skany o nieco innym rozmiarze) -> A4, wieksze -> A3
// (strona zmniejszana do papieru, "shrink"). '' = nie wymuszaj (stare
// zachowanie Sumatry) - przy nieczytelnym PDF-ie albo SCYZORYK_PRINT_PAPER=off.
// SCYZORYK_PRINT_PAPER=A4 wymusza A4 dla wszystkiego.
const PAPER_SPLIT_SHORT_PT = (595.28 + 841.89) / 2;
const PAPER_SPLIT_LONG_PT = (841.89 + 1190.55) / 2;
const PAPER_DETECT_MAX_BYTES = 300 * 1024 * 1024;

function paperKindForPageSize(widthPt, heightPt) {
  const shortSide = Math.min(widthPt, heightPt);
  const longSide = Math.max(widthPt, heightPt);
  if (!(shortSide > 0)) return '';
  return shortSide > PAPER_SPLIT_SHORT_PT || longSide > PAPER_SPLIT_LONG_PT ? 'A3' : 'A4';
}

async function detectPrintPaper(filePath, options = {}) {
  const mode = String(options.paperMode || process.env.SCYZORYK_PRINT_PAPER || 'auto').trim().toUpperCase();
  if (mode === 'OFF') return '';
  if (mode === 'A4' || mode === 'A3') return mode;
  if (path.extname(String(filePath || '')).toLowerCase() !== '.pdf') return '';
  try {
    if (fs.statSync(filePath).size > PAPER_DETECT_MAX_BYTES) return '';
    // pdf-lib jest zaleznoscia apps/drukarka i apps/drukarka-projekty, nie
    // korzenia repo - ladujemy go z katalogu wywolujacej aplikacji (cwd).
    const appRequire = require('module').createRequire(path.join(options.cwd || process.cwd(), 'package.json'));
    const { PDFDocument } = appRequire('pdf-lib');
    const doc = await PDFDocument.load(fs.readFileSync(filePath), { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    if (!doc.getPageCount()) return '';
    const box = doc.getPage(0).getCropBox();
    return paperKindForPageSize(box.width, box.height);
  } catch (_) {
    return '';
  }
}

async function printFileWindows(filePath, printerName, options = {}) {
  const { cwd = process.cwd(), logDir, timeoutMs = 120000, signal } = options;
  if (process.platform !== 'win32') {
    throw new Error('Drukowanie z systemowej kolejki jest dostepne tylko na Windows.');
  }
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('PRINT_PATH: Nie znaleziono pliku do druku: ' + filePath);
  }
  if (signal && signal.aborted) throw createPrintCancelledError();
  if (shouldPrintDocxViaPdf(filePath)) {
    const tempPdf = await convertDocxForPrint(filePath, options);
    try {
      return await runPrintScript(tempPdf, printerName, { cwd, logDir, timeoutMs, signal, paperMode: options.paperMode });
    } finally {
      const timer = setTimeout(() => { try { fs.rmSync(tempPdf, { force: true }); } catch (_) { /* sprzata tez cleanupStaleEngineTempFiles */ } }, PRINT_TEMP_PDF_DELETE_DELAY_MS);
      timer.unref();
    }
  }
  return runPrintScript(filePath, printerName, { cwd, logDir, timeoutMs, signal, paperMode: options.paperMode });
}

// Najgorszy przypadek print-file.ps1 dla jednego pliku (PrintEngine.psm1):
// Sumatra 15s + 60s czekania na kolejke, Ghostscript 30s + 60s, potwierdzenie
// 20s, odczyty kolejki - ok. 3,5 min. Dawny limit 120s z obu drukarek zabijal
// skrypt, zanim zapasowy Ghostscript w ogole zdazyl ruszyc (wolne drukarki
// WSD), a uzytkownik dostawal ogolny blad zamiast wydruku. Wyzszy limit z env
// (DRUKARKA_PS_TIMEOUT_MS itd.) nadal dziala; nizszy jest podnoszony.
const PRINT_SCRIPT_MIN_TIMEOUT_MS = 5 * 60 * 1000;

function effectivePrintTimeoutMs(timeoutMs) {
  const requested = Number(timeoutMs);
  return Number.isFinite(requested) && requested > PRINT_SCRIPT_MIN_TIMEOUT_MS ? requested : PRINT_SCRIPT_MIN_TIMEOUT_MS;
}

async function runPrintScript(filePath, printerName, { cwd, logDir, timeoutMs, signal, paperMode }) {
  const psArgs = ['-FilePath', filePath];
  if (printerName) psArgs.push('-PrinterName', printerName);
  if (logDir) psArgs.push('-LogDir', logDir);
  const paperKind = await detectPrintPaper(filePath, { cwd, paperMode });
  if (paperKind) psArgs.push('-PaperKind', paperKind);
  return runPowerShell(PRINT_SCRIPT, psArgs, {
    cwd,
    timeoutMs: effectivePrintTimeoutMs(timeoutMs),
    windowsHide: true,
    signal
  }).catch(err => { throw isPrintCancelled(err) ? createPrintCancelledError() : formatPrintError(err); });
}

// Nie zamykamy Acrobata/Worda po kazdym pliku, bo to potrafilo anulowac
// buforowanie. Zamiast tego po calej serii robimy kilka lagodnych prob
// zamkniecia. Celowo BEZ Stop-Process -Force: to zabijaloby WSZYSTKIE
// procesy o tej nazwie uruchomione na maszynie (takze dokumenty otwarte
// przez inne osoby w firmie), nie tylko okno otwarte przez ten wydruk.

// Konwertuje paczke plikow DOCX do PDF bez Worda: polecenie render-pdf
// silnika dokumentow (lib/documentEngine.js -> Scyzoryk.DocumentEngine.exe ->
// ONLYOFFICE x2t), nastepca dawnego printing/docx-to-pdf.ps1 na Word COM.
// Wspolne dla apps/drukarka-projekty i apps/drukarka ("Zapisz jako PDF").
// Jeden proces silnika na cala paczke (jeden renderer dla wszystkich plikow).
// Format wyniku bez zmian: [{ok, input, output | error}] - konsumenci
// (mapa po `input`) nic nie zmieniaja. opDir zostaje w sygnaturze dla
// zgodnosci - pliki JSON silnika ida do %TEMP% i sprzata je documentEngine.
// Lease Worda tylko gdy PDF zapisze jednak Word (brak x2t, patrz
// documentEngine.getPdfRendererMode).
async function convertDocxBatchToPdf(opDir, files, options = {}) {
  if (!files.length) return [];
  const documentEngine = require('./documentEngine');
  const timeoutMs = Number(options.timeoutMs || 5 * 60 * 1000);
  const run = async () => {
    let output;
    try {
      output = await documentEngine.renderDocxBatchToPdf(
        files.map(f => ({ inputPath: f.inputPath, outputPath: f.outputPath })),
        { timeoutMs }
      );
    } catch (err) {
      if (/limit czasu/i.test(err.message || '')) {
        throw new Error(`Przekroczono limit czasu konwersji DOCX->PDF (${Math.round(timeoutMs / 60000)} min).`);
      }
      throw err;
    }
    if (!output || output.ok !== true || !Array.isArray(output.results)) {
      throw new Error((output && (output.error || output.message)) || 'Konwersja DOCX->PDF nie zwrocila wynikow.');
    }
    return output.results;
  };
  if (!documentEngine.engineUsesWord()) return run();
  const { withWordAutomationLease } = require('./wordAutomationCoordinator');
  return withWordAutomationLease({ app: options.app || 'drukarka', operation: `DOCX->PDF: ${files.length} plik(ow)` }, run);
}


// "Zapisz jako PDF" (drukarka, drukarka-projekty): folder wynikow jest
// otwierany w Eksploratorze po kazdym zapisie, wiec musi zawierac TYLKO
// swieze pliki - ale dawniej poprzednie zapisy byly po prostu kasowane
// (niewyniesione PDF-y przepadaly bez ostrzezenia). Przeglad 2026-09-29:
// poprzednia zawartosc trafia do podfolderu "poprzednie zapisy/<data>",
// trzymamy 5 ostatnich takich paczek.
const PREVIOUS_SAVES_DIR = 'poprzednie zapisy';
const PREVIOUS_SAVES_KEEP = 5;

function archivePreviousSaveAsPdf(outputDir, { now = new Date(), keep = PREVIOUS_SAVES_KEEP } = {}) {
  fs.mkdirSync(outputDir, { recursive: true });
  const entries = fs.readdirSync(outputDir, { withFileTypes: true }).filter(e => e.name !== PREVIOUS_SAVES_DIR);
  const archiveRoot = path.join(outputDir, PREVIOUS_SAVES_DIR);
  let archivedTo = null;
  if (entries.length) {
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
    archivedTo = path.join(archiveRoot, stamp);
    for (let n = 2; fs.existsSync(archivedTo); n++) archivedTo = path.join(archiveRoot, `${stamp} (${n})`);
    fs.mkdirSync(archivedTo, { recursive: true });
    for (const entry of entries) {
      try {
        fs.renameSync(path.join(outputDir, entry.name), path.join(archivedTo, entry.name));
      } catch (_) {
        // Plik otwarty w innym programie - zostawiamy go na miejscu, nowy zapis
        // i tak dostanie unikalna nazwe (uniqueOutputPath).
      }
    }
  }
  if (fs.existsSync(archiveRoot)) {
    const sets = fs.readdirSync(archiveRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    for (const old of sets.slice(0, Math.max(0, sets.length - keep))) {
      try { fs.rmSync(path.join(archiveRoot, old), { recursive: true, force: true }); } catch (_) {}
    }
  }
  return archivedTo;
}

module.exports = {
  PRINT_SCRIPT,
  PREVIOUS_SAVES_DIR,
  archivePreviousSaveAsPdf,
  listPrinters,
  safeName,
  contentDispositionHeader,
  wait,
  createPrintRun,
  createPrintCancelledError,
  isPrintCancelled,
  describeCancelledRun,
  snapshotPrintJobs,
  removePrintJobsSince,
  paperKindForPageSize,
  detectPrintPaper,
  buildPrintJobs,
  applyPrinterSides,
  restorePrinterSides,
  withPrinterSides,
  printFileWindows,
  effectivePrintTimeoutMs,
  PRINT_SCRIPT_MIN_TIMEOUT_MS,
  convertDocxBatchToPdf,
  formatPrintError,
};
