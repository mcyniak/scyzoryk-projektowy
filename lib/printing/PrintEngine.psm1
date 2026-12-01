# Silnik druku wydzielony z print-file.ps1 (audyt 2026-08-14) - print-file.ps1
# ma [Parameter(Mandatory=$true)]$FilePath i sprawdza Test-Path ZANIM
# cokolwiek zdefiniuje, wiec dot-source'owanie samych definicji funkcji do
# testow (Pester) nie bylo tam mozliwe bez przebudowy kolejnosci. Ten modul
# pozwala testowac logike druku (budowanie argumentow, decyzje
# Wait-ForPrintJobProgress) w izolacji, bez uruchamiania calego skryptu.
# Zachowanie jest IDENTYCZNE jak przed wydzieleniem - patrz test/print-engine.Tests.ps1
# i test/group2-printing.test.js dla regresji.

$script:SumatraPath = Join-Path $PSScriptRoot "SumatraPDF.exe"
# Audyt 2026-08-13: Adobe Acrobat (dawny zapasowy silnik druku) zastapiony
# Ghostscriptem - Acrobata nie dalo sie legalnie dolaczyc do instalatora (na
# maszynie bez zainstalowanego Acrobata druk po prostu by nie dzialal), a do
# tego wymagal recznego chowania/zamykania wlasnego okna. Ghostscript jest
# darmowy, redystrybuowalny (AGPL, patrz lib/printing/ghostscript/COPYING),
# dzialajacy jako czyste narzedzie konsolowe (bez okna z definicji - "-dNoCancel"
# wylacza nawet wbudowany maly pasek postepu, patrz Devices.rst z dystrybucji).
# Uzywa urzadzenia "mswinpr2" - drukuje przez GDI Windows (jak kazda zwykla
# aplikacja), a nie przez bezposrednie sterowniki PDF/PS, co omija dokladnie
# ta klase problemow z portami WSD.
$script:GhostscriptPath = Join-Path $PSScriptRoot "ghostscript\bin\gswin64c.exe"

$script:LogFile = $null
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Wywolywane przez print-file.ps1 po policzeniu docelowej sciezki logu (kazdy
# modul apps/<modul>/data ma swoj wlasny print-log.txt, patrz komentarz w
# print-file.ps1). W testach po prostu sie tego nie woluje - Write-PrintLog
# wtedy cicho nic nie robi (patrz try/catch), zero efektow ubocznych.
function Set-PrintEngineLogFile {
  param([string]$Path)
  $script:LogFile = $Path
}

function Write-PrintLog {
  param([string]$msg)
  try { [System.IO.File]::AppendAllText($script:LogFile, "$(Get-Date -Format "yyyy-MM-dd HH:mm:ss") | $msg`r`n", $script:Utf8NoBom) } catch {}
}

function Get-DefaultPrinterName {
  try {
    $p = Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue | Where-Object { $_.Default -eq $true } | Select-Object -First 1
    if ($p) { return $p.Name }
  } catch {}
  return $null
}

# Zwraca ZBIOR Id aktualnych zadan tej drukarki (albo $null, gdy sledzenie
# nie jest dostepne). Poprzednia wersja liczyla tylko ILOSC zadan - na
# wspoldzielonej (sieciowej) drukarce cudze zadanie znikajace/pojawiajace
# sie w tym samym momencie moglo dac ta sama (lub przypadkiem wieksza)
# liczbe, co dawalo falszywy sygnal "nasze zadanie zostalo przyjete". Zbior
# konkretnych Id pozwala sprawdzic, czy pojawilo sie NOWE zadanie, a nie
# tylko czy liczba sie zmienila.
#
# Uniwersalny druk (2026-12-01): -ErrorAction Stop zamiast SilentlyContinue.
# SilentlyContinue polykal blad odczytu kolejki (brak uprawnien do kolejki
# udostepnionej \\serwer\drukarka, nietypowy monitor portu, literowka w nazwie)
# i zwracal PUSTY zbior - skrypt uznawal wtedy sledzenie za dostepne, czekal
# 20s na zadanie, ktorego nigdy nie mogl zobaczyc, i zglaszal
# PRINT_NOT_CONFIRMED mimo ze wydruk mogl wyjsc (uzytkownik drukowal ponownie).
# Teraz blad = $null = "sledzenie kolejki niedostepne" (sprawdzone na zywo:
# Get-PrintJob dla nieistniejacej kolejki z SilentlyContinue nic nie zwraca).
function Get-PrintJobIds {
  param([string]$printerName)
  if (-not $printerName) { return $null }
  try {
    $jobs = Get-PrintJob -PrinterName $printerName -ErrorAction Stop
    $ids = New-Object 'System.Collections.Generic.HashSet[int]'
    if ($null -ne $jobs) {
      foreach ($j in @($jobs)) { if ($null -ne $j) { [void]$ids.Add([int]$j.Id) } }
    }
    # "return ,$ids" (nie samo "return $ids") - PowerShell domyslnie
    # ROZWIJA kolekcje pisane do potoku; przy 0 lub 1 elemencie zwracalby
    # wtedy $null albo goly Int32 zamiast obiektu HashSet, co dalej psulo
    # "$jobIdsBefore.Contains(...)" bledem "Int32 nie ma metody Contains"
    # (zlapane realnym testem, nie tylko czytaniem kodu). Unarny przecinek
    # wymusza, zeby caly HashSet trafil do potoku jako jeden obiekt.
    return ,$ids
  } catch {
    return $null
  }
}

# Drugie, niezalezne od Get-PrintJob zrodlo potwierdzenia (2026-12-01):
# licznik spoolera "Print Queue\Total Jobs Printed" danej kolejki. Szybka
# drukarka po TCP/IP potrafi przyjac i wydrukowac maly plik, zanim odpytamy
# kolejke - zadanie znika z Get-PrintJob, a skrypt zglaszal PRINT_NOT_CONFIRMED
# (falszywy blad -> ponowny druk -> duplikaty). Licznik rosnie wlasnie wtedy,
# gdy zadanie zostalo wydrukowane. Nazwy instancji = nazwy drukarek
# (sprawdzone na zywo na WSD, TCP/IP i IPP). $null = licznik niedostepny.
function Get-PrintQueuePrintedCount {
  param([string]$printerName)
  if (-not $printerName) { return $null }
  try {
    $counter = Get-CimInstance Win32_PerfRawData_Spooler_PrintQueue -ErrorAction Stop |
      Where-Object { $_.Name -eq $printerName } | Select-Object -First 1
    if ($null -eq $counter) { return $null }
    return [long]$counter.TotalJobsPrinted
  } catch {
    return $null
  }
}

# Stan kolejki PRZED wyslaniem pliku - punkt odniesienia dla obu zrodel
# potwierdzenia (Id zadan + licznik wydrukowanych).
function New-PrintQueueSnapshot {
  param([string]$printerName)
  $jobIds = Get-PrintJobIds $printerName
  return [pscustomobject]@{
    PrinterName  = $printerName
    JobIds       = $jobIds
    PrintedCount = (Get-PrintQueuePrintedCount $printerName)
  }
}

function Test-PrintQueueTrackable {
  param($snapshot)
  return [bool]($null -ne $snapshot -and $snapshot.PrinterName -and ($null -ne $snapshot.JobIds -or $null -ne $snapshot.PrintedCount))
}

# Dowod, ze od $snapshot w kolejce pojawilo sie NASZE nowe zadanie (Via =
# 'kolejka', JobId znany) albo ze drukarka zdazyla je juz wydrukowac (Via =
# 'licznik', JobId = $null). $null = brak dowodu.
function Find-NewPrintJobEvidence {
  param($snapshot)
  if (-not (Test-PrintQueueTrackable $snapshot)) { return $null }
  if ($null -ne $snapshot.JobIds) {
    $now = Get-PrintJobIds $snapshot.PrinterName
    if ($null -ne $now) {
      foreach ($id in $now) {
        if (-not $snapshot.JobIds.Contains($id)) { return [pscustomobject]@{ Via = "kolejka"; JobId = $id } }
      }
    }
  }
  if ($null -ne $snapshot.PrintedCount) {
    $count = Get-PrintQueuePrintedCount $snapshot.PrinterName
    if ($null -ne $count -and $count -gt $snapshot.PrintedCount) { return [pscustomobject]@{ Via = "licznik"; JobId = $null } }
  }
  return $null
}

# Formaty papieru obslugiwane przez sterownik (2026-12-01). Wymuszenie A3 na
# drukarce bez A3 to dokladnie ten sam scenariusz co bizhub C258 z Letter:
# zadanie stoi na panelu "zaladuj papier" albo jest odrzucane. Sprawdzone na
# zywo: zadna z drukarek biura (Lexmark Universal/MS810, Brother i drukarki na
# Microsoft IPP Class Driver) nie ma A3. Win32_Printer.PrinterPaperNames dziala
# dla wszystkich typow sterownikow (v3, v4/IPP, WSD, TCP/IP) - System.Drawing
# PrinterSettings i DeviceCapabilities zwracaly dla drukarek IPP/WSD bledy.
function Get-PaperSupportFromNames {
  param([string[]]$paperNames)
  $names = @($paperNames | Where-Object { $_ } | ForEach-Object { [string]$_ })
  if (-not $names.Count) { return $null }
  # "A4", "A4 (210 x 297 mm)", "A4 210 x 297 mm" - ale nie "A4 Extra", "A4+", "A4 Plus".
  $hasPaper = {
    param($kind)
    [bool]($names | Where-Object { $_ -match "^\s*$kind(\s*$|\s*\(|\s+\d)" })
  }
  return [pscustomobject]@{ A4 = (& $hasPaper "A4"); A3 = (& $hasPaper "A3") }
}

# Docelowy format: ten z PDF-a (lib/printing.js#detectPrintPaper), o ile
# drukarka go ma. A3 bez A3 -> A4 (Sumatra "shrink" / Ghostscript -dPDFFitPage
# zmniejszaja strone). Gdy drukarka nie ma nawet A4 (np. sterownik tylko
# Letter) - nie wymuszamy nic. Nieznane mozliwosci ($null) - bez zmian.
function Resolve-PrintPaperKind {
  param([string]$requested, $support)
  if (-not $requested) { return "" }
  if ($null -eq $support) { return $requested }
  if ($requested -eq "A3" -and -not $support.A3) { if ($support.A4) { return "A4" } else { return "" } }
  if ($requested -eq "A4" -and -not $support.A4) { return "" }
  return $requested
}

function Get-PrinterWmiInfo {
  param([string]$printerName)
  if (-not $printerName) { return $null }
  try {
    return Get-CimInstance Win32_Printer -ErrorAction Stop | Where-Object { $_.Name -eq $printerName } | Select-Object -First 1
  } catch {
    return $null
  }
}

# Stany, w ktorych zadanie TRAFI do kolejki Windows (wiec skrypt potwierdzal
# "wyslano"), ale drukarka i tak nic nie wydrukuje, dopoki ktos tego nie
# zmieni w Windows. Celowo NIE blokujemy statusu "Offline"/"Error": drukarki
# WSD (Lexmark Flexi-archiwum) zglaszaja "Offline" w uspieniu, a budza sie
# na przychodzace zadanie - blokada zatrzymalaby dzialajacy druk.
#
# $printerExists = $false tylko gdy drukarki nie znaja OBA zrodla (Get-Printer
# i Win32_Printer). Sprawdzone na zywo 2026-12-01: Ghostscript (mswinpr2) dla
# nieznanej nazwy drukarki nie konczy sie bledem, tylko otwiera systemowe
# okno wyboru drukarki i wisi - wiec usunieta/przemianowana drukarka dawala
# ~1,5 min czekania i niejasny blad zamiast natychmiastowego komunikatu.
function Get-PrinterBlockingReason {
  param([string]$printerName, [string]$printerStatus = "", [bool]$workOffline = $false, [bool]$printerExists = $true)
  if (-not $printerName) {
    return "Nie wybrano drukarki, a w Windows nie ustawiono drukarki domyslnej. Wybierz drukarke z listy."
  }
  if (-not $printerExists) {
    return "Drukarki '$printerName' nie ma w tym Windows (mogla zostac usunieta albo zmienic nazwe). Odswiez strone i wybierz drukarke z listy ponownie."
  }
  if ($workOffline) {
    return "Drukarka '$printerName' ma w Windows wlaczone 'Uzywaj drukarki w trybie offline'. Wylacz to w kolejce drukarki (menu Drukarka) i sprobuj ponownie."
  }
  if ($printerStatus -match "Paused") {
    return "Kolejka drukarki '$printerName' jest wstrzymana w Windows. Wznow ja (kolejka drukarki -> menu Drukarka -> odznacz 'Wstrzymaj drukowanie') i sprobuj ponownie."
  }
  return $null
}

# Statusy zadania, przy ktorych wydruk utknal po stronie drukarki - tylko do
# logu (nie przerywamy: zadanie juz jest w kolejce i ruszy po interwencji).
function Get-PrintJobProblem {
  param([string]$jobStatus)
  if ([string]$jobStatus -match "Error|Offline|PaperOut|Blocked|UserIntervention|Paused") { return [string]$jobStatus }
  return $null
}

# Audyt na zywo 2026-08-13: prawdziwa przyczyna niemal wszystkich tamtejszych
# awarii Sumatry na drukarka-projekty (ktora, w przeciwienstwie do zwyklej
# drukarki, generuje pliki wynikowe z SPACJAMI/przecinkami w nazwie, np.
# "... - Ul. Witkiewicza 12, Posada.pdf") - odsloniete dopiero po recznym
# wylaczeniu -silent: prawdziwy blad Sumatry to "Couldn't open file '...' for
# printing" ze SCIETA w polowie sciezka na spacji. -ArgumentList jako tablica
# bez recznie doklejonych cudzyslowow NIE cytuje niezawodnie argumentow ze
# spacjami w tym srodowisku - drukarki bywaja nazwane ze spacjami (np.
# "Brother HL-L8240CDW series Printer"), wiec dotyczy to obu argumentow, nie
# tylko sciezki pliku. Wydzielone do osobnej funkcji, zeby test/print-engine.Tests.ps1
# mogl zweryfikowac to bezposrednio (dekodujac wynik przez prawdziwe Windows
# API CommandLineToArgvW), bez potrzeby spawnowania Sumatry.
#
# Konica Minolta bizhub (zgloszone 2026-11-09: "na bizhub C258 nic nie
# wychodzi, na innych drukarkach dziala"): Sumatra przy druku z linii polecen
# ustawia format papieru wedlug PIERWSZEJ strony PDF-a (Print.cpp, PrintFile2:
# devMode->dmPaperSize = GetPaperSize(engine)) z tolerancja tylko +-0,01 cala.
# PDF w formacie Letter wymusza wiec papier Letter, a skan "prawie A4" dostaje
# dmPaperSize = 0 (format niestandardowy). Lexmark/Brother po cichu drukuja
# wtedy na A4, a bizhub wstrzymuje zadanie na panelu ("zaladuj papier") - z
# kolejki Windows zadanie znika, z drukarki nic nie wychodzi. $paperKind
# (A4/A3, wyliczany w lib/printing.js#detectPrintPaper) wymusza jawny format;
# pusty = dawne zachowanie Sumatry.
$script:DmPaperKinds = @{ "A3" = 8; "A4" = 9 }

function New-SumatraPrintArgs {
  param([string]$path, [string]$targetPrinter, [string]$paperKind = "")
  $printArgs = @("-print-to", "`"$targetPrinter`"")
  if ($paperKind -and $script:DmPaperKinds.ContainsKey($paperKind)) {
    $printArgs += @("-print-settings", "`"paperkind=$($script:DmPaperKinds[$paperKind]),shrink`"")
  }
  return $printArgs + @("-silent", "-exit-when-done", "`"$path`"")
}

# Ta sama poprawka cytowania co New-SumatraPrintArgs (patrz komentarz tam) -
# drukarki/sciezki ze spacjami inaczej nie byly niezawodnie cytowane.
function New-GhostscriptPrintArgs {
  param([string]$path, [string]$targetPrinter, [string]$paperKind = "")
  # Ten sam powod co $paperKind w New-SumatraPrintArgs: bez tego mswinpr2
  # bierze rozmiar strony z PDF-a (Letter/niestandardowy -> bizhub czeka na papier).
  $paperArgs = @()
  if ($paperKind -and $script:DmPaperKinds.ContainsKey($paperKind)) {
    $paperArgs = @("-sPAPERSIZE=$($paperKind.ToLower())", "-dFIXEDMEDIA", "-dPDFFitPage")
  }
  # -dNoCancel: chowa wbudowany pasek postepu/przycisk Anuluj urzadzenia
  #   mswinpr2 (udokumentowane w Devices.rst - bez tej flagi Ghostscript
  #   pokazuje wlasne male okienko w trakcie druku, zlapane live 2026-08-13).
  # SAFER pozostaje domyslnie WLACZONE (gs 10.x) - NIE uzywamy -dNOSAFER,
  #   zeby zlosliwa tresc PDF-a nie mogla wykorzystac interpretera do
  #   odczytu/zapisu dowolnych plikow. --permit-devices=mswinpr2 dodaje
  #   WYLACZNIE zgode na wybor urzadzenia druku (potrzebne pod SAFER dla
  #   wyboru urzadzenia przez tresc dokumentu), nic wiecej.
  return @(
    @("-dNoCancel", "-dNOPAUSE", "-dBATCH", "-q",
      "-sDEVICE=mswinpr2", "--permit-devices=mswinpr2") +
    $paperArgs +
    @("`"-sOutputFile=%printer%$targetPrinter`"", "`"$path`"")
  )
}

# Audyt 2026-08-12/13: wspolna logika "proces sie nie konczy w rozsadnym
# czasie, ale moze juz drukowac" - uzywana zarowno przez Sumatre (zawieszanie
# sie "-exit-when-done" na portach WSD), jak i przez Ghostscript (zapasowy
# silnik, patrz Invoke-PrintWithGhostscript - trzymany jako ta sama siatka
# bezpieczenstwa, mimo ze w testach na prawdziwej drukarce WSD Ghostscript
# zawsze konczyl sie sam).
#
# Audyt na zywo 2026-08-13 (Flexi-archiwum2, WSD): wczesniejsza wersja tej
# funkcji probowala odroznic realny postep od zawieszenia sledzac
# Get-PrintJob's PagesPrinted - ale na tej konkretnej drukarce PagesPrinted
# konsekwentnie NIE rusza sie WCALE nawet dla zadan, ktore naprawde drukuja
# (zweryfikowane dwukrotnie na zywo: zadanie zabite jako "zawieszone" po
# braku postepu okazywalo sie chwile pozniej miec status "Complete" w
# kolejce). Podnoszenie samego progu czasu nie pomagalo, bo brak postepu byl
# trwaly, nie chwilowy. Zamiast dalej zgadywac czas, jak tylko zadanie
# NAPRAWDE trafi do kolejki drukarki, uznajemy to za sukces - spooler/
# drukarka przejmuja od tego momentu, a wywolujacy silnik (Sumatra/
# Ghostscript) i tak juz swoja robote skonczyl (przekazal dane do spoolera).
# HardDeadlineSeconds jest parametrem wylacznie po to, zeby
# test/print-engine.Tests.ps1 mogl uzyc krotkiego limitu. Domyslnie 60s (bylo
# 90): na WSD zadanie pojawia sie w kolejce juz przy StartDoc, wiec minuta bez
# ZADNEGO zadania to realna awaria - a 15+90s Sumatry + 30+90s Ghostscripta
# nie miescilo sie w limicie wywolania z Node, ktory zabijal skrypt, zanim
# zapasowy Ghostscript w ogole zdazyl ruszyc (patrz lib/printing.js).
#
# Uniwersalny druk (2026-12-01):
# - $snapshot (New-PrintQueueSnapshot) zamiast samych Id - nowe zadanie
#   potwierdza kolejka ALBO licznik wydrukowanych (Find-NewPrintJobEvidence).
# - Sledzenie niedostepne: NIE zabijamy od razu (to ucinalo wysylke w trakcie
#   i dawalo duplikat z Ghostscripta) - czekamy, az proces sam sie skonczy,
#   najwyzej do limitu.
# - Po znalezieniu zadania proces silnika jest zamykany dopiero po
#   zakonczeniu spoolowania (Stop-PrintEngineAfterSpooling) - wczesniej
#   zawieszona na WSD Sumatra zostawala jako ukryty proces az do restartu.
function Wait-ForPrintJobProgress {
  param(
    [System.Diagnostics.Process]$proc,
    $snapshot,
    [string]$engineName,
    [int]$HardDeadlineSeconds = 60,
    [int]$SpoolDeadlineSeconds = 120
  )
  $trackable = Test-PrintQueueTrackable $snapshot
  if (-not $trackable) {
    Write-PrintLog "$engineName - sledzenie kolejki niedostepne dla tej drukarki - czekam, az proces sam sie zakonczy (max $HardDeadlineSeconds s), zamiast przerywac wysylanie."
  }

  $hardDeadline = (Get-Date).AddSeconds($HardDeadlineSeconds)

  while ((Get-Date) -lt $hardDeadline) {
    if ($proc.HasExited) {
      Write-PrintLog "$engineName zakonczyl sie po dluzszym oczekiwaniu, kod wyjscia: $($proc.ExitCode)"
      return ($proc.ExitCode -eq 0)
    }

    if ($trackable) {
      $evidence = Find-NewPrintJobEvidence $snapshot
      if ($null -ne $evidence) {
        if ($evidence.Via -eq "kolejka") {
          Write-PrintLog "$engineName - znaleziono nowe zadanie w kolejce (Id=$($evidence.JobId))."
        } else {
          Write-PrintLog "$engineName - licznik spoolera: drukarka juz wydrukowala nowe zadanie."
        }
        Stop-PrintEngineAfterSpooling -proc $proc -printerName $snapshot.PrinterName -jobId $evidence.JobId -engineName $engineName -DeadlineSeconds $SpoolDeadlineSeconds
        return $true
      }
    }

    Start-Sleep -Milliseconds 500
  }
  Write-PrintLog "$engineName - zadne zadanie nie pojawilo sie w kolejce w rozsadnym czasie - zabijam proces."
  try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
  return $false
}

# Zamyka silnik druku, ktory przekazal juz zadanie spoolerowi, ale sam sie
# nie konczy (Sumatra "-exit-when-done" na WSD). Bezpiecznie, bo dopiero gdy
# spooler zdejmie z zadania flage "Spooling" (aplikacja wywolala EndDoc - caly
# dokument jest w spoolerze, dalsza wysylka to praca spoolera i monitora portu,
# nie tego procesu) albo zadanie zniknie z kolejki (wydrukowane). Dwa odczyty
# z rzedu, zeby chwilowy blad Get-PrintJob nie wygladal jak "zniknelo".
# Jesli zadanie nadal sie spooluje po limicie - zostawiamy proces (zabicie
# ucieloby dokument - audyt 2026-08-12, zgubiona strona).
function Stop-PrintEngineAfterSpooling {
  param(
    [System.Diagnostics.Process]$proc,
    [string]$printerName,
    $jobId,
    [string]$engineName,
    [int]$DeadlineSeconds = 120
  )
  if ($null -eq $proc -or $proc.HasExited) { return }
  $deadline = (Get-Date).AddSeconds($DeadlineSeconds)
  $doneStreak = 0
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { return }
    $done = $true
    if ($null -ne $jobId) {
      try {
        $job = Get-PrintJob -PrinterName $printerName -ID $jobId -ErrorAction Stop
        if ([string]$job.JobStatus -match "Spooling") { $done = $false }
      } catch {}
    }
    if ($done) { $doneStreak++ } else { $doneStreak = 0 }
    if ($doneStreak -ge 2) {
      try { $proc.WaitForExit(1500) | Out-Null } catch {}
      if (-not $proc.HasExited) {
        Write-PrintLog "$engineName - zadanie jest juz w calosci w spoolerze, a proces sie nie zakonczyl - zamykam go (zadanie zostaje w kolejce)."
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
      }
      return
    }
    Start-Sleep -Milliseconds 500
  }
  Write-PrintLog "$engineName - zadanie wciaz sie spooluje po $DeadlineSeconds s - zostawiam proces, zeby nie uciac dokumentu."
}

function Invoke-PrintWithSumatra {
  param(
    [string]$path,
    [string]$targetPrinter,
    $queueSnapshot,
    [string]$SumatraExePath = $script:SumatraPath,
    [string]$paperKind = ""
  )
  if (-not (Test-Path $SumatraExePath)) { return $false }
  try {
    $sumatraArgs = New-SumatraPrintArgs -path $path -targetPrinter $targetPrinter -paperKind $paperKind
    $proc = Start-Process -FilePath $SumatraExePath -ArgumentList $sumatraArgs -PassThru -WindowStyle Hidden

    # Szybka sciezka - normalny przypadek (wszystkie nie-WSD drukarki, i
    # wiekszosc czasu). Bez zmian wzgledem zachowania sprzed audytu 2026-08-12.
    if ($proc.WaitForExit(15000)) {
      Write-PrintLog "Sumatra zakonczyla sie, kod wyjscia: $($proc.ExitCode)"
      return ($proc.ExitCode -eq 0)
    }

    # Audyt 2026-08-12 (zlapane live na produkcji, drukarki WSD - Lexmark
    # "Flexi-archiwum2"): "-exit-when-done" na niektorych portach WSD nie
    # dziala niezawodnie - Sumatra potrafi juz wysylac dane do spoolera i mimo
    # to NIGDY nie zakonczyc wlasnego procesu.
    Write-PrintLog "Sumatra nie zakonczyla sie w 15s - sledze postep w kolejce drukarki zamiast od razu zabijac."
    return Wait-ForPrintJobProgress -proc $proc -snapshot $queueSnapshot -engineName "Sumatra"
  } catch {
    Write-PrintLog "Sumatra wyjatek: $($_.Exception.Message)"
    return $false
  }
}

function Invoke-PrintWithGhostscript {
  param(
    [string]$path,
    [string]$targetPrinter,
    $queueSnapshot,
    [string]$GhostscriptExePath = $script:GhostscriptPath,
    [string]$paperKind = ""
  )
  if (-not (Test-Path $GhostscriptExePath)) { return $false }
  try {
    $gsArgs = New-GhostscriptPrintArgs -path $path -targetPrinter $targetPrinter -paperKind $paperKind
    $proc = Start-Process -FilePath $GhostscriptExePath -ArgumentList $gsArgs -PassThru -WindowStyle Hidden

    # Zweryfikowane live na realnej drukarce WSD (Brother HL-L8240CDW,
    # 2026-08-13): Ghostscript konczy sie sam, czysto, kodem 0 (w przeciwienstwie
    # do Sumatry na tych samych portach) - to jednak jedyny silnik druku, ktory
    # nam zostal (bez Acrobata jako trzeciej linii), wiec i tak zabezpieczamy
    # sie ta sama siatka co Sumatra, gdyby kiedys sie zawiesil.
    if ($proc.WaitForExit(30000)) {
      Write-PrintLog "Ghostscript zakonczyl sie, kod wyjscia: $($proc.ExitCode)"
      return ($proc.ExitCode -eq 0)
    }

    Write-PrintLog "Ghostscript nie zakonczyl sie w 30s - sledze postep w kolejce drukarki zamiast od razu zabijac."
    return Wait-ForPrintJobProgress -proc $proc -snapshot $queueSnapshot -engineName "Ghostscript"
  } catch {
    Write-PrintLog "Ghostscript wyjatek: $($_.Exception.Message)"
    return $false
  }
}

function Invoke-PrintWithWordCom {
  param($FilePath, $PrinterName)
  $word = $null
  $doc = $null
  try {
    # Audyt v1.1.7: PID-y PRZED utworzeniem obiektu COM, zeby po starcie
    # jednoznacznie wskazac WLASNIE NOWY proces (nie jakis inny, juz otwarty
    # recznie przez uzytkownika Word) - patrz obnizenie priorytetu nizej.
    $priorWinwordPids = @(Get-CimInstance Win32_Process -Filter "Name='WINWORD.EXE'" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId)
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $word.AutomationSecurity = 3

    # Obnizamy priorytet PROCESU WINWORD.EXE (nie calego skryptu - COM
    # aktywowany serwer Worda NIE dziedziczy priorytetu z PowerShella) do
    # BelowNormal, zeby druk serii dokumentow nie "dusil" reszty komputera
    # uzytkownika (zgloszone realnie). Brak sukcesu nigdy nie przerywa druku -
    # to tylko optymalizacja, nie wymog.
    try {
      Start-Sleep -Milliseconds 300
      $newWinwordPid = Get-CimInstance Win32_Process -Filter "Name='WINWORD.EXE'" -ErrorAction SilentlyContinue |
        Where-Object { $priorWinwordPids -notcontains $_.ProcessId } |
        Select-Object -First 1 -ExpandProperty ProcessId
      if ($newWinwordPid) {
        $winwordProc = Get-Process -Id $newWinwordPid -ErrorAction SilentlyContinue
        if ($null -ne $winwordProc) { $winwordProc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal }
      }
    } catch {}

    # Audyt v1.1.7 (zlapane realnie na produkcji w analogicznym skrypcie
    # mailmerge-to-pdf.ps1): kilka udokumentowanych HRESULT-ow oznacza
    # PRZEJSCIOWA zajetosc/niedostepnosc serwera COM Worda - retry z krotkim
    # opoznieniem naprawia to bez realnej straty czasu.
    $maxAttempts = 3
    $attempt = 0
    $openedAndPrinted = $false
    while (-not $openedAndPrinted -and $attempt -lt $maxAttempts) {
      $attempt++
      try {
        if ($null -ne $doc) { try { $doc.Close([ref]$false) } catch {}; $doc = $null }
        $doc = $word.Documents.Open($FilePath, [ref]$false, [ref]$true)
        if ($PrinterName) { $word.ActivePrinter = $PrinterName }
        $doc.PrintOut()
        $openedAndPrinted = $true
      } catch {
        $errMsg = $_.Exception.Message
        $isTransientComBusy = ($errMsg -match "0x80010001" -or $errMsg -match "0x8001010A" -or $errMsg -match "0x8001010B" -or $errMsg -match "0x800706BA" -or $errMsg -match "0x80080005" -or $errMsg -match "RPC_E_" -or $errMsg -match "null-valued expression")
        if ($isTransientComBusy -and $attempt -lt $maxAttempts) {
          Write-PrintLog "Word byl chwilowo zajety przy druku przez COM (proba $attempt/$maxAttempts) - ponawiam: $errMsg"
          Start-Sleep -Seconds (1.5 * $attempt)
          continue
        }
        throw
      }
    }

    # Czekamy, az utworzona przez nas instancja Worda przekaze zadanie do spoolera.
    # Audyt v1.0.4, P1-10: petla nie miala zadnego limitu czasu - zawieszony
    # sterownik/spooler zawieszalby to CALKOWICIE, na zawsze, blokujac finally
    # (Close/Quit/FinalReleaseComObject) nizej. Po 60s przestajemy czekac (finally
    # nadal posprzata Worda) - dalsze potwierdzenie pojawienia sie zadania w
    # kolejce robi juz zewnetrzna petla nizej w tym pliku.
    $printWaitDeadline = (Get-Date).AddSeconds(60)
    while ($word.BackgroundPrintingStatus -ne 0) {
      if ((Get-Date) -gt $printWaitDeadline) {
        Write-PrintLog "OSTRZEZENIE: Word nie zakonczyl przekazywania wydruku do spoolera w 60s - przerywam oczekiwanie (mozliwe zawieszenie sterownika/spoolera)."
        break
      }
      Start-Sleep -Milliseconds 200
    }
  } finally {
    if ($doc) { try { $doc.Close([ref]$false) } catch {} }
    if ($word) { try { $word.Quit() } catch {} }
    if ($doc) { [System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($doc) | Out-Null }
    if ($word) { [System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($word) | Out-Null }
    [System.GC]::Collect()
    [System.GC]::WaitForPendingFinalizers()
  }
}

Export-ModuleMember -Function @(
  'Set-PrintEngineLogFile',
  'Write-PrintLog',
  'Get-DefaultPrinterName',
  'Get-PrintJobIds',
  'Get-PrintQueuePrintedCount',
  'New-PrintQueueSnapshot',
  'Test-PrintQueueTrackable',
  'Find-NewPrintJobEvidence',
  'Get-PaperSupportFromNames',
  'Resolve-PrintPaperKind',
  'Get-PrinterWmiInfo',
  'Get-PrinterBlockingReason',
  'Get-PrintJobProblem',
  'Stop-PrintEngineAfterSpooling',
  'New-SumatraPrintArgs',
  'New-GhostscriptPrintArgs',
  'Wait-ForPrintJobProgress',
  'Invoke-PrintWithSumatra',
  'Invoke-PrintWithGhostscript',
  'Invoke-PrintWithWordCom'
)
