// Druk 2026-12-01: "uniwersalny druk" - silnik druku ma dzialac tak samo na
// drukarkach WSD, TCP/IP, IPP (Microsoft IPP Class Driver), kolejkach
// udostepnionych i drukarkach bez A3. Behawioralne testy silnika sa w
// test/print-engine.Tests.ps1 (Pester); tutaj strona Node i spojnosc skryptu.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

// Izolacja danych (patrz CLAUDE.md) - zanim cokolwiek z lib/ sie zaladuje.
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scyzoryk-group35-'));
process.env.SCYZORYK_DATA_ROOT = dataRoot;
test.after(() => { try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch (_) {} });

const printing = require('../lib/printing');

const root = path.resolve(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'lib', 'printing', 'print-file.ps1'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'lib', 'printing', 'PrintEngine.psm1'), 'utf8');

test('limit czasu skryptu druku nie jest krotszy niz sciezka zapasowa silnika (Sumatra -> Ghostscript)', () => {
  // Dawne 120s z obu drukarek zabijalo skrypt, zanim Ghostscript zdazyl ruszyc.
  assert.strictEqual(printing.effectivePrintTimeoutMs(120000), printing.PRINT_SCRIPT_MIN_TIMEOUT_MS);
  assert.strictEqual(printing.effectivePrintTimeoutMs(undefined), printing.PRINT_SCRIPT_MIN_TIMEOUT_MS);
  assert.strictEqual(printing.effectivePrintTimeoutMs('abc'), printing.PRINT_SCRIPT_MIN_TIMEOUT_MS);
  // Wyzszy limit z env (np. DRUKARKA_PS_TIMEOUT_MS) nadal wygrywa.
  assert.strictEqual(printing.effectivePrintTimeoutMs(15 * 60 * 1000), 15 * 60 * 1000);
  // 15s + 60s (Sumatra) + 30s + 60s (Ghostscript) + 20s potwierdzenia.
  assert.ok(printing.PRINT_SCRIPT_MIN_TIMEOUT_MS >= (15 + 60 + 30 + 60 + 20) * 1000);
});

test('formatPrintError: PRINT_PRINTER_BLOCKED (wstrzymana/offline/nieznana drukarka) przechodzi bez technicznego naglowka', () => {
  const msg = "PRINT_PRINTER_BLOCKED: Kolejka drukarki 'HP' jest wstrzymana w Windows.";
  assert.strictEqual(printing.formatPrintError(new Error(msg)).message, msg);
});

test('print-file.ps1: stan drukarki i format papieru sprawdzane PRZED wyslaniem, wg mozliwosci sterownika', () => {
  assert.match(script, /Get-PrinterBlockingReason[^\n]*-printerExists \$printerExists/);
  assert.match(script, /throw "PRINT_PRINTER_BLOCKED: \$blockingReason"/);
  assert.match(script, /\$PaperKind = Resolve-PrintPaperKind -requested \$requestedPaperKind -support \$paperSupport/);
  const blockIdx = script.indexOf('PRINT_PRINTER_BLOCKED');
  const paperIdx = script.indexOf('Resolve-PrintPaperKind');
  const sumatraIdx = script.indexOf('Invoke-PrintWithSumatra -path');
  assert.ok(blockIdx > 0 && paperIdx > 0 && blockIdx < sumatraIdx && paperIdx < sumatraIdx, 'sprawdzenia musza byc przed wyslaniem');
});

test('print-file.ps1: brak podwojnego wydruku - Ghostscript tylko gdy Sumatra NIE zostawila zadania w kolejce', () => {
  const pdfBlock = script.match(/if \(\$isPdf\) \{[\s\S]*?\n\}/);
  assert.ok(pdfBlock, 'nie znaleziono bloku if ($isPdf)');
  const evidenceIdx = pdfBlock[0].indexOf('$sumatraEvidence = Find-NewPrintJobEvidence $queueBefore');
  const gsIdx = pdfBlock[0].indexOf('Invoke-PrintWithGhostscript');
  assert.ok(evidenceIdx > 0 && evidenceIdx < gsIdx, 'sprawdzenie kolejki musi byc przed Ghostscriptem');
  // Ghostscript dostaje WLASNY snapshot - zadanie Sumatry nie moze go "potwierdzic".
  assert.match(pdfBlock[0], /\$queueBeforeGs = New-PrintQueueSnapshot \$printerName/);
  assert.match(pdfBlock[0], /-queueSnapshot \$queueBeforeGs/);
});

test('PrintEngine.psm1: blad odczytu kolejki = sledzenie niedostepne, potwierdzenie takze licznikiem spoolera', () => {
  const fn = engine.match(/function Get-PrintJobIds \{[\s\S]*?\n\}/);
  assert.ok(fn);
  assert.match(fn[0], /Get-PrintJob -PrinterName \$printerName -ErrorAction Stop/);
  assert.doesNotMatch(fn[0], /SilentlyContinue/);
  assert.match(engine, /Win32_PerfRawData_Spooler_PrintQueue/);
  assert.match(script, /\$trackingAvailable = Test-PrintQueueTrackable \$queueBefore/);
  assert.match(script, /\$trackingAvailable -and -not \$jobConfirmed/);
});

test('PrintEngine.psm1: zawieszony silnik zamykany dopiero po zakonczeniu spoolowania (bez ucinania dokumentu)', () => {
  const fn = engine.match(/function Stop-PrintEngineAfterSpooling \{[\s\S]*?\n\}/);
  assert.ok(fn);
  assert.match(fn[0], /-match "Spooling"/);
  assert.match(engine, /Stop-PrintEngineAfterSpooling -proc \$proc/);
});

test('silnik druku zostaje czystym ASCII (Windows PowerShell 5.1 czyta .ps1/.psm1 bez BOM jako ANSI)', () => {
  for (const [name, text] of [['print-file.ps1', script], ['PrintEngine.psm1', engine]]) {
    assert.ok(!/[^\x00-\x7F]/.test(text), `${name} zawiera znaki spoza ASCII`);
  }
});
