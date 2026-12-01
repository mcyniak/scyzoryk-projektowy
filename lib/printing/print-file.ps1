param(
  [Parameter(Mandatory=$true)][string]$FilePath,
  [string]$PrinterName = "",
  [string]$LogDir = "",
  # A4/A3 albo pusty - patrz komentarz przy $script:DmPaperKinds w PrintEngine.psm1.
  [ValidateSet("", "A4", "A3")][string]$PaperKind = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}

if ([string]::IsNullOrWhiteSpace($FilePath)) { throw "PRINT_PATH: Brak sciezki pliku do druku." }
if (-not (Test-Path -LiteralPath $FilePath)) { throw "PRINT_PATH: Nie znaleziono pliku do druku: $FilePath" }

# Audyt 2026-08-14: silnik druku (budowanie argumentow Sumatry/Ghostscripta,
# Wait-ForPrintJobProgress, Invoke-PrintWith*) zostal wydzielony do
# PrintEngine.psm1, zeby test/print-engine.Tests.ps1 (Pester) mogl go
# testowac w izolacji - ten skrypt ma Mandatory $FilePath i sprawdza
# Test-Path zanim cokolwiek by sie zdefiniowalo, wiec dot-source'owanie
# samych funkcji do testow nie bylo tu mozliwe bez tego wydzielenia.
Import-Module (Join-Path $PSScriptRoot "PrintEngine.psm1") -Force

# LogDir jest przekazywany przez wywolujacy modul (apps/<modul>/data), zeby
# kazdy modul mial swoj wlasny print-log.txt mimo ze ten skrypt jest teraz
# jedna wspolna kopia w lib/printing/. Bez -LogDir log ladowalby sie obok
# tego wspolnego skryptu, co mieszaloby diagnostyke wielu modulow w jednym pliku.
$LogDirResolved = if ($LogDir -and $LogDir.Trim()) { $LogDir } else { Join-Path $PSScriptRoot "..\..\logs" }
Set-PrintEngineLogFile (Join-Path $LogDirResolved "print-log.txt")
Write-PrintLog "--- START druku: $FilePath | drukarka: $PrinterName ---"

$hasTargetedPrinter = ($PrinterName -and $PrinterName.Trim())

try {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public static class ScyzorykFocusGuard {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  public static List<IntPtr> FindVisibleWindowsForProcesses(HashSet<uint> pids) {
    var found = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pids.Contains(pid)) found.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@ -ErrorAction SilentlyContinue
} catch {}

function Restore-Foreground([IntPtr]$target) {
  if ($target -eq [IntPtr]::Zero) { return }
  try {
    $currentFg = [ScyzorykFocusGuard]::GetForegroundWindow()
    if ($currentFg -eq $target) { return }
    $currentThreadId = [ScyzorykFocusGuard]::GetCurrentThreadId()
    [uint32]$fgThreadId = 0
    [void][ScyzorykFocusGuard]::GetWindowThreadProcessId($currentFg, [ref]$fgThreadId)
    if ($fgThreadId -ne 0) { [void][ScyzorykFocusGuard]::AttachThreadInput($currentThreadId, $fgThreadId, $true) }
    [void][ScyzorykFocusGuard]::SetForegroundWindow($target)
    if ($fgThreadId -ne 0) { [void][ScyzorykFocusGuard]::AttachThreadInput($currentThreadId, $fgThreadId, $false) }
  } catch {}
}

$originalForeground = [IntPtr]::Zero
try { $originalForeground = [ScyzorykFocusGuard]::GetForegroundWindow() } catch {}

$printerName = if ($hasTargetedPrinter) { $PrinterName.Trim() } else { Get-DefaultPrinterName }

# Diagnostyka (2026-11-09, bizhub C258): sterownik i port drukarki w logu -
# bez tego z print-log.txt nie dalo sie odroznic np. Microsoft IPP Class
# Driver po WSD od sterownika producenta po TCP/IP.
$printerStatus = ""
$printerInfo = $null
if ($printerName) {
  try {
    $printerInfo = Get-Printer -Name $printerName -ErrorAction Stop
    $printerStatus = [string]$printerInfo.PrinterStatus
    Write-PrintLog "Drukarka: '$printerName' | sterownik: $($printerInfo.DriverName) | port: $($printerInfo.PortName) | status: $printerStatus"
  } catch {
    Write-PrintLog "Drukarka: '$printerName' - nie udalo sie odczytac sterownika/portu: $($_.Exception.Message)"
  }
}
$printerWmi = Get-PrinterWmiInfo $printerName

# Uniwersalny druk (2026-12-01): stany, w ktorych zadanie trafiloby do
# kolejki Windows (a skrypt potwierdzilby "wyslano"), ale nic by nie wyszlo -
# przerywamy z jasnym komunikatem, zamiast zglaszac falszywy sukces.
$printerExists = ($null -ne $printerInfo -or $null -ne $printerWmi)
$blockingReason = Get-PrinterBlockingReason -printerName $printerName -printerStatus $printerStatus -workOffline ([bool]($printerWmi -and $printerWmi.WorkOffline)) -printerExists $printerExists
if ($blockingReason) {
  Write-PrintLog "PRZERYWAM przed wyslaniem: $blockingReason"
  throw "PRINT_PRINTER_BLOCKED: $blockingReason"
}

# Format papieru dopasowany do mozliwosci sterownika (patrz
# Resolve-PrintPaperKind w PrintEngine.psm1): A3 na drukarce bez A3 -> A4.
$requestedPaperKind = $PaperKind
$paperSupport = if ($printerWmi) { Get-PaperSupportFromNames @($printerWmi.PrinterPaperNames) } else { $null }
$PaperKind = Resolve-PrintPaperKind -requested $requestedPaperKind -support $paperSupport
$paperSupportText = if ($paperSupport) { "A4: $($paperSupport.A4), A3: $($paperSupport.A3)" } else { "nieznane" }
Write-PrintLog "Format papieru: z PDF '$requestedPaperKind' -> wysylany '$(if ($PaperKind) { $PaperKind } else { 'wg PDF (bez wymuszania)' })' | drukarka obsluguje: $paperSupportText"

$queueBefore = New-PrintQueueSnapshot $printerName
Write-PrintLog "Sledzenie kolejki: Id zadan $(if ($null -ne $queueBefore.JobIds) { 'TAK' } else { 'NIE' }) | licznik spoolera $(if ($null -ne $queueBefore.PrintedCount) { 'TAK' } else { 'NIE' })"

# WAZNE: Sumatra i Ghostscript umieja drukowac TYLKO pliki PDF. Dla Worda
# (.docx) i innych formatow proba przez ktoregokolwiek z nich zawsze
# zawodzi. Dla plikow Worda tworzymy wlasna, niewidoczna instancje COM,
# zeby zastosowac drukarke wybrana w panelu i nie dotykac Worda uzytkownika.
$isPdf = $FilePath.ToLower().EndsWith(".pdf")

if ($isPdf) {
  # Audyt na zywo 2026-08-13: stara wersja tej galezi uzywala Sumatry/
  # Ghostscripta TYLKO gdy uzytkownik jawnie wybral drukarke ($hasTargetedPrinter),
  # a przy druku na "Domyslna systemu" (pusta wartosc w rozwijanej liscie -
  # patrz apps/drukarka/public/index.html#printerSelectInput, wybierana tez
  # gdy /api/printers nie zdazy sie jeszcze zaladowac) spadala na
  # Invoke-PrintWithShell (Start-Process -Verb Print) - kruche podejscie
  # zalezne od skojarzenia pliku PDF z aplikacja w Windows, ktore rzuca
  # InvalidOperationException "nie skojarzono zadnej aplikacji" na maszynach
  # bez zarejestrowanego domyslnego czytnika PDF (a Sumatra/Ghostscript same
  # w sobie NIC takiego nie rejestruja). $printerName (patrz wyzej) jest JUZ
  # poprawnie wyliczone na realna nazwe drukarki domyslnej nawet gdy
  # $hasTargetedPrinter jest false, wiec Sumatra/Ghostscript moga byc uzyte
  # zawsze - Invoke-PrintWithShell nie jest juz nigdzie potrzebny.
  $sent = Invoke-PrintWithSumatra -path $FilePath -targetPrinter $printerName -queueSnapshot $queueBefore -paperKind $PaperKind
  if (-not $sent) {
    # Uniwersalny druk (2026-12-01): zanim wlaczy sie Ghostscript, sprawdzamy,
    # czy Sumatra mimo bledu/zabicia nie przekazala JUZ zadania spoolerowi -
    # inaczej ten sam dokument wychodzil dwa razy. Krotka chwila na
    # odnotowanie zadania przez spooler.
    $sumatraEvidence = $null
    for ($i = 0; $i -lt 6 -and $null -eq $sumatraEvidence; $i++) {
      $sumatraEvidence = Find-NewPrintJobEvidence $queueBefore
      if ($null -eq $sumatraEvidence) { Start-Sleep -Milliseconds 500 }
    }
    if ($null -ne $sumatraEvidence) {
      Write-PrintLog "Sumatra zglosila blad, ale zadanie juz jest w kolejce/wydrukowane ($($sumatraEvidence.Via)) - NIE wysylam drugi raz Ghostscriptem."
      $sent = $true
    }
  }
  if (-not $sent) {
    Write-PrintLog "Sumatra nie wyslala - probuje Ghostscript"
    $queueBeforeGs = New-PrintQueueSnapshot $printerName
    $sent = Invoke-PrintWithGhostscript -path $FilePath -targetPrinter $printerName -queueSnapshot $queueBeforeGs -paperKind $PaperKind
    Write-PrintLog "Ghostscript wynik: $sent"
  }
  if (-not $sent) {
    # Audyt v1.0.4, P0-1: przy JAWNIE wskazanej drukarce celowo NIE ma tu
    # fallbacku na cokolwiek inne (np. drukarke domyslna) - uzytkownik mial
    # jasny wybor, wiec cicha zmiana drukarki po awarii bylaby zaskoczeniem.
    # Skoro Sumatra i Ghostscript obie zawiodly, to jest realny blad -
    # przerywamy z czytelnym komunikatem zamiast probowac cos jeszcze.
    Write-PrintLog "Sumatra i Ghostscript zawiodly dla drukarki '$printerName' - PRZERYWAM."
    throw "PRINT_TARGETED_FAILED: Nie udalo sie wyslac pliku na drukarke '$printerName' (Sumatra i Ghostscript zawiodly). Sprawdz, czy drukarka jest wlaczona i dostepna w sieci."
  }
} else {
  Invoke-PrintWithWordCom -FilePath $FilePath -PrinterName $printerName
}

Restore-Foreground $originalForeground

$maxWaitMs = 20000
# Prawdziwy zegar (2026-12-01), nie suma samych Start-Sleep - kazde
# odpytanie kolejki/licznika spoolera trwa od kilkudziesieciu do kilkuset ms,
# wiec liczenie tylko uspien rozciagalo "20s" nawet do kilku minut.
$confirmClock = [System.Diagnostics.Stopwatch]::StartNew()
# Potwierdzenie: nowe Id w kolejce ALBO wzrost licznika wydrukowanych zadan
# (szybkie drukarki TCP/IP zdazaja wydrukowac i usunac zadanie z kolejki,
# zanim je zobaczymy) - patrz Find-NewPrintJobEvidence w PrintEngine.psm1.
$trackingAvailable = Test-PrintQueueTrackable $queueBefore
$jobConfirmed = $false

while ($confirmClock.ElapsedMilliseconds -lt $maxWaitMs) {
  $waited = $confirmClock.ElapsedMilliseconds
  Restore-Foreground $originalForeground
  if ($trackingAvailable) {
    $evidence = Find-NewPrintJobEvidence $queueBefore
    if ($null -ne $evidence) {
      $jobConfirmed = $true
      if ($null -ne $evidence.JobId) {
        try {
          $newJob = Get-PrintJob -PrinterName $printerName -ID $evidence.JobId -ErrorAction Stop
          Write-PrintLog "Zadanie w kolejce: Id=$($evidence.JobId) | dokument: $($newJob.DocumentName) | status: $($newJob.JobStatus) | stron: $($newJob.TotalPages) | rozmiar: $($newJob.Size) B"
          $jobProblem = Get-PrintJobProblem ([string]$newJob.JobStatus)
          if ($jobProblem) { Write-PrintLog "UWAGA: drukarka zglasza problem z zadaniem ($jobProblem) - wydruk ruszy dopiero po interwencji przy drukarce." }
        } catch {}
      } else {
        Write-PrintLog "Zadanie potwierdzone licznikiem spoolera (drukarka zdazyla je juz wydrukowac i usunac z kolejki)."
      }
      break
    }
  } elseif ($waited -ge 300) {
    break
  }
  $stepMs = if ($waited -lt 1500) { 15 } else { 80 }
  Start-Sleep -Milliseconds $stepMs
}

Restore-Foreground $originalForeground

# Audyt v1.0.4, P0-1: skrypt wczesniej ZAWSZE konczyl sie "OK", nawet gdy
# sledzenie kolejki BYLO dostepne (mamy nazwe drukarki i dziala Get-PrintJob),
# a mimo to zadne nowe zadanie sie nie pojawilo w 20s. To dawalo falszywe
# potwierdzenie wydruku. Gdy sledzenie NIE jest dostepne (np. sterownik/
# system nie wspiera Get-PrintJob), nie ma z czym porownac - zostaje
# dotychczasowe zachowanie (krotkie 300ms i "OK"), bo wymaganie potwierdzenia
# tam, gdzie technicznie nie da sie go uzyskac, tylko blokowaloby caly druk.
if ($trackingAvailable -and -not $jobConfirmed) {
  Write-PrintLog "--- KONIEC: BRAK POTWIERDZENIA zadania w kolejce drukarki '$printerName' po $($maxWaitMs / 1000)s ---"
  throw "PRINT_NOT_CONFIRMED: Nie potwierdzono pojawienia sie zadania w kolejce drukarki '$printerName' w ciagu $($maxWaitMs / 1000)s. Wydruk mogl sie nie powiesc."
}

Write-PrintLog "--- KONIEC (wyslano do sledzenia kolejki, potwierdzono: $jobConfirmed) ---"
Write-Output "OK"
