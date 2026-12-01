# Testy Pester dla lib/printing/PrintEngine.psm1 (audyt 2026-08-14, poprawka
# skladni na Pester 5+ 2026-08-17).
#
# Celuja DOKLADNIE w dwa mechanizmy, ktore padly na zywo w nocy 2026-08-13/14
# i nigdy nie byly pokryte prawdziwym testem behawioralnym (tylko wzorcami
# tekstowymi w test/group2-printing.test.js):
#   1. -ArgumentList z tablicy gubilo spacje w nazwach drukarek/sciezkach
#      (Sumatra/Ghostscript) - test odtwarza REALNY mechanizm Start-Process
#      (laczenie tablicy spacja w jeden command-line string) i dekoduje go
#      z powrotem przez prawdziwe Windows API CommandLineToArgvW.
#   2. Wait-ForPrintJobProgress zabijalo zadania, ktore w rzeczywistosci
#      konczyly sie sukcesem (PagesPrinted nie ruszalo sie na Flexi-archiwum2)
#      - test wymusza mockiem dokladnie ten scenariusz i sprawdza, ze funkcja
#      NIE zabija zadania po prostu dlatego, ze brak postepu.
#
# Uruchomienie: powershell -NoProfile -Command "Invoke-Pester -Path test/print-engine.Tests.ps1 -EnableExit"
#
# Audyt na zywo 2026-08-17: pierwszy prawdziwy przebieg tego pliku przez CI
# (windows-latest) ujawnil, ze dev-machine ma TYLKO Pester 3.4.0 (wbudowany w
# Windows PowerShell 5.1), a runner CI ma Pester 5+ jako domyslnie
# rozwiazywana wersje - stara (bez myslnika) skladnia "Should Be $x" nie jest
# juz wspierana, a funkcje/typy zdefiniowane na poziomie skryptu WEWNATRZ
# Describe (poza BeforeAll) nie przetrwaly do fazy Run (Pester 5 rozdziela
# faze Discovery i Run - kod poza BeforeAll/It wykonuje sie TYLKO raz, w
# Discovery). Naprawa: skladnia "Should -Be" wszedzie, a cala jednorazowa
# konfiguracja (Import-Module, Add-Type, funkcje pomocnicze) przeniesiona do
# BeforeAll. Zweryfikowane lokalnie po zainstalowaniu Pester 6.1.0 obok
# istniejacego 3.4.0 (side-by-side, oba zostaja).

BeforeAll {
  $moduleRoot = Split-Path -Parent $PSScriptRoot
  $modulePath = Join-Path $moduleRoot "lib\printing\PrintEngine.psm1"
  Import-Module $modulePath -Force

  # Dekoduje command-line string PRAWDZIWYM Windows API (nie wlasna,
  # przyblizona implementacja) - to samo API, ktorego Windows uzywa do
  # zbudowania argv[] dla kazdego nowego procesu. Zamiast zgadywac/stubowac
  # SumatraPDF.exe, sprawdzamy dokladnie ten sam mechanizm, ktory realnie
  # ucinal argumenty.
  if (-not ("ScyzorykTest.Shell32" -as [type])) {
    # CharSet.Unicode jest KONIECZNY - bez jawnego okreslenia, .NET marshaluje
    # string parametr jako ANSI mimo ze funkcja to wariant "W" (szeroki znak),
    # co po cichu psuje CALY command-line string na wejsciu (zlapane empirycznie
    # przy pisaniu tego testu: argc wychodzilo 1 zamiast 5, a argv[0] byl
    # nieczytelnym smieciem).
    Add-Type -Namespace ScyzorykTest -Name Shell32 -MemberDefinition @"
[DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern IntPtr CommandLineToArgvW(string lpCmdLine, out int pNumArgs);
[DllImport("kernel32.dll")]
public static extern IntPtr LocalFree(IntPtr hMem);
"@
  }

  function ConvertTo-ArgvArray {
    param([string]$CommandLine)
    $argc = 0
    $argvPtr = [ScyzorykTest.Shell32]::CommandLineToArgvW($CommandLine, [ref]$argc)
    if ($argvPtr -eq [IntPtr]::Zero) { throw "CommandLineToArgvW zwrocilo NULL dla: $CommandLine" }
    try {
      $result = New-Object string[] $argc
      for ($i = 0; $i -lt $argc; $i++) {
        $strPtr = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($argvPtr, $i * [IntPtr]::Size)
        $result[$i] = [System.Runtime.InteropServices.Marshal]::PtrToStringUni($strPtr)
      }
      return $result
    } finally {
      [void][ScyzorykTest.Shell32]::LocalFree($argvPtr)
    }
  }

  # Start-Process -ArgumentList <tablica> laczy elementy SPACJA w jeden
  # command-line string (potwierdzone empirycznie 2026-08-13 przez podejrzenie
  # prawdziwego okna bledu Sumatry) - odtwarzamy to tutaj, bez spawnowania
  # zadnego procesu.
  function ConvertTo-StartProcessCommandLine {
    param([string[]]$ArgumentList)
    return ($ArgumentList -join ' ')
  }

  # Realny, dlugo dzialajacy proces (do testow "wciaz zywy, czekamy") -
  # $proc.HasExited musi byc realna wlasciwoscia System.Diagnostics.Process,
  # nie da sie tego podrobic fake obiektem przy typowanym parametrze funkcji.
  function New-TestProcess {
    return Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-Command", "Start-Sleep -Seconds 30" -PassThru -WindowStyle Hidden
  }
}

Describe "New-SumatraPrintArgs - cytowanie argumentow ze spacjami (audyt 2026-08-13)" {
  It "nazwa drukarki ze spacjami przetrwa jako JEDEN argument argv, nie rozjezdza sie na spacji" {
    $printerName = "Brother HL-L8240CDW series Printer"
    $path = "C:\dane\Ul. Witkiewicza 12, Posada.pdf"
    $built = New-SumatraPrintArgs -path $path -targetPrinter $printerName
    $commandLine = ConvertTo-StartProcessCommandLine $built
    $argv = ConvertTo-ArgvArray $commandLine

    ($argv -contains $printerName) | Should -Be $true
    ($argv -contains $path) | Should -Be $true
    # Realny blad z nocy: "Couldn't open file '...test-sid_..._Adres'" -
    # sciezka ucieta na pierwszej spacji. Sprawdzamy explicite, ze ZADEN
    # fragment argv nie jest samym "Witkiewicza" (czesc sciezki po ucieciu).
    ($argv -contains "Witkiewicza") | Should -Be $false
  }

  It "sciezka pliku z przecinkiem i spacjami (realna nazwa z drukarki-projektow) przetrwa jako jeden argument" {
    $path = "C:\merged\6d1b8c40 - Ul. Fredry 3A, Posada.pdf"
    $built = New-SumatraPrintArgs -path $path -targetPrinter "Zwykla Drukarka"
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine $built)
    ($argv -contains $path) | Should -Be $true
  }

  It "drukarka bez spacji w nazwie dalej dziala poprawnie (brak regresji dla prostego przypadku)" {
    $built = New-SumatraPrintArgs -path "C:\a.pdf" -targetPrinter "HP1"
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine $built)
    ($argv -contains "HP1") | Should -Be $true
    ($argv -contains "C:\a.pdf") | Should -Be $true
  }
}

Describe "New-GhostscriptPrintArgs - cytowanie argumentow ze spacjami (audyt 2026-08-13)" {
  It "nazwa drukarki ze spacjami w -sOutputFile=%printer%... przetrwa jako jeden argument" {
    $printerName = "Brother HL-L8240CDW series Printer"
    $path = "C:\dane\Ul. Witkiewicza 12, Posada.pdf"
    $built = New-GhostscriptPrintArgs -path $path -targetPrinter $printerName
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine $built)

    ($argv -contains "-sOutputFile=%printer%$printerName") | Should -Be $true
    ($argv -contains $path) | Should -Be $true
  }

  It "nie wlacza -dNOSAFER (audyt bezpieczenstwa - tresc PDF-a nie moze dostac pelnego dostepu do plikow)" {
    $built = New-GhostscriptPrintArgs -path "C:\a.pdf" -targetPrinter "HP1"
    ($built -contains "-dNOSAFER") | Should -Be $false
  }
}

Describe "Jawny format papieru (2026-11-09, bizhub C258 - Letter/niestandardowy format wstrzymywal zadanie)" {
  It "Sumatra z paperKind A4 dostaje -print-settings paperkind=9 jako jeden argument" {
    $built = New-SumatraPrintArgs -path "C:\dane\Ul. Fredry 3A, Posada.pdf" -targetPrinter "Sekretariat" -paperKind "A4"
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine $built)
    $idx = [array]::IndexOf($argv, "-print-settings")
    ($idx -ge 0) | Should -Be $true
    $argv[$idx + 1] | Should -Be "paperkind=9,shrink"
    ($argv -contains "C:\dane\Ul. Fredry 3A, Posada.pdf") | Should -Be $true
  }

  It "Sumatra z paperKind A3 dostaje paperkind=8" {
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine (New-SumatraPrintArgs -path "C:\a.pdf" -targetPrinter "HP1" -paperKind "A3"))
    ($argv -contains "paperkind=8,shrink") | Should -Be $true
  }

  It "bez paperKind Sumatra nie dostaje -print-settings (stare zachowanie)" {
    $built = New-SumatraPrintArgs -path "C:\a.pdf" -targetPrinter "HP1"
    ($built -contains "-print-settings") | Should -Be $false
  }

  It "Ghostscript z paperKind dostaje plaska liste argumentow z -sPAPERSIZE/-dFIXEDMEDIA/-dPDFFitPage" {
    $built = New-GhostscriptPrintArgs -path "C:\a.pdf" -targetPrinter "Sekretariat" -paperKind "A4"
    foreach ($a in $built) { $a | Should -BeOfType [string] }
    $argv = ConvertTo-ArgvArray (ConvertTo-StartProcessCommandLine $built)
    ($argv -contains "-sPAPERSIZE=a4") | Should -Be $true
    ($argv -contains "-dFIXEDMEDIA") | Should -Be $true
    ($argv -contains "-dPDFFitPage") | Should -Be $true
    ($argv -contains "-sOutputFile=%printer%Sekretariat") | Should -Be $true
  }

  It "nieznany format jest ignorowany" {
    $built = New-SumatraPrintArgs -path "C:\a.pdf" -targetPrinter "HP1" -paperKind "B5"
    ($built -contains "-print-settings") | Should -Be $false
  }
}

Describe "Wait-ForPrintJobProgress - decyzje zabij/nie-zabij (audyt 2026-08-13, Flexi-archiwum2; snapshot 2026-12-01)" {
  BeforeAll {
    function New-TestSnapshot {
      param([string]$PrinterName = "TestPrinter", $PrintedCount = $null)
      return [pscustomobject]@{
        PrinterName  = $PrinterName
        JobIds       = (New-Object 'System.Collections.Generic.HashSet[int]')
        PrintedCount = $PrintedCount
      }
    }
  }

  It "zadanie pojawia sie w kolejce, PagesPrinted zostaje 0 - zwraca TRUE od razu, nie czeka na cala pule czasu" {
    $proc = New-TestProcess
    try {
      Mock Get-PrintJob { return @([pscustomobject]@{ Id = 999; PagesPrinted = 0; JobStatus = "Spooling" }) } -ModuleName PrintEngine -ParameterFilter { -not $ID }
      # Zadanie wciaz "Spooling" - procesu silnika NIE wolno zabic (uciecie dokumentu).
      Mock Get-PrintJob { return [pscustomobject]@{ Id = 999; JobStatus = "Spooling" } } -ModuleName PrintEngine -ParameterFilter { $ID }
      Mock Stop-Process { } -ModuleName PrintEngine

      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $result = Wait-ForPrintJobProgress -proc $proc -snapshot (New-TestSnapshot "Flexi-archiwum2") -engineName "Test" -HardDeadlineSeconds 8 -SpoolDeadlineSeconds 2
      $sw.Stop()

      $result | Should -Be $true
      ($sw.Elapsed.TotalSeconds -lt 5) | Should -Be $true
      Should -Invoke Stop-Process -ModuleName PrintEngine -Times 0
    } finally {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
  }

  It "po zakonczeniu spoolowania zawieszony silnik (Sumatra na WSD) jest zamykany - nie zostaje osierocony proces" {
    $proc = New-TestProcess
    try {
      Mock Get-PrintJob { return @([pscustomobject]@{ Id = 7; JobStatus = "Printing" }) } -ModuleName PrintEngine -ParameterFilter { -not $ID }
      Mock Get-PrintJob { return [pscustomobject]@{ Id = 7; JobStatus = "Printing" } } -ModuleName PrintEngine -ParameterFilter { $ID }

      $result = Wait-ForPrintJobProgress -proc $proc -snapshot (New-TestSnapshot) -engineName "Test" -HardDeadlineSeconds 8 -SpoolDeadlineSeconds 6
      $result | Should -Be $true
      $proc.WaitForExit(5000) | Out-Null
      $proc.HasExited | Should -Be $true
    } finally {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
  }

  It "zadne zadanie nigdy sie nie pojawia - zwraca FALSE po limicie czasu i zabija proces" {
    $proc = New-TestProcess
    try {
      Mock Get-PrintJob { return @() } -ModuleName PrintEngine
      Mock Stop-Process { } -ModuleName PrintEngine

      $result = Wait-ForPrintJobProgress -proc $proc -snapshot (New-TestSnapshot) -engineName "Test" -HardDeadlineSeconds 2

      $result | Should -Be $false
      Should -Invoke Stop-Process -ModuleName PrintEngine -Times 1
    } finally {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
  }

  It "kolejka juz pusta, ale licznik spoolera wzrosl (szybka drukarka TCP/IP) - TRUE" {
    $proc = New-TestProcess
    try {
      Mock Get-PrintJob { return @() } -ModuleName PrintEngine
      Mock Get-CimInstance { return @([pscustomobject]@{ Name = "TestPrinter"; TotalJobsPrinted = 6 }) } -ModuleName PrintEngine
      $result = Wait-ForPrintJobProgress -proc $proc -snapshot (New-TestSnapshot -PrintedCount 5) -engineName "Test" -HardDeadlineSeconds 5 -SpoolDeadlineSeconds 3
      $result | Should -Be $true
    } finally {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
  }

  It "sledzenie niedostepne - NIE zabija od razu (ucinalo wysylke), tylko po limicie, i zwraca FALSE" {
    $proc = New-TestProcess
    try {
      Mock Stop-Process { } -ModuleName PrintEngine
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $result = Wait-ForPrintJobProgress -proc $proc -snapshot $null -engineName "Test" -HardDeadlineSeconds 2
      $sw.Stop()

      $result | Should -Be $false
      ($sw.Elapsed.TotalSeconds -ge 1.9) | Should -Be $true
      Should -Invoke Stop-Process -ModuleName PrintEngine -Times 1
    } finally {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
  }

  It "sledzenie niedostepne, a proces sam konczy sie kodem 0 - TRUE (bez zabijania)" {
    $proc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "ping -n 2 127.0.0.1 >nul & exit 0" -PassThru -WindowStyle Hidden
    Mock Stop-Process { } -ModuleName PrintEngine
    $result = Wait-ForPrintJobProgress -proc $proc -snapshot $null -engineName "Test" -HardDeadlineSeconds 10
    $result | Should -Be $true
    Should -Invoke Stop-Process -ModuleName PrintEngine -Times 0
  }

  It "proces konczy sie sam kodem 0 zanim dojdzie do odpytywania kolejki - TRUE" {
    $proc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "exit 0" -PassThru -WindowStyle Hidden
    $proc.WaitForExit(5000) | Out-Null

    Mock Get-PrintJob { return @() } -ModuleName PrintEngine

    $result = Wait-ForPrintJobProgress -proc $proc -snapshot (New-TestSnapshot) -engineName "Test" -HardDeadlineSeconds 5

    $result | Should -Be $true
  }
}

Describe "Sledzenie kolejki - bledy odczytu i licznik spoolera (2026-12-01)" {
  It "Get-PrintJobIds: blad odczytu kolejki = null (sledzenie niedostepne), nie pusta kolejka" {
    Mock Get-PrintJob { throw "The specified server does not exist, or the server or printer name is invalid." } -ModuleName PrintEngine
    $ids = Get-PrintJobIds "\\serwer\Bez Uprawnien"
    ($null -eq $ids) | Should -Be $true
  }

  It "Get-PrintJobIds: pusta, czytelna kolejka = pusty zbior (sledzenie dostepne)" {
    Mock Get-PrintJob { } -ModuleName PrintEngine
    $ids = Get-PrintJobIds "Sekretariat"
    ($null -ne $ids) | Should -Be $true
    $ids.Count | Should -Be 0
  }

  It "Find-NewPrintJobEvidence: stare zadania i staly licznik - brak dowodu" {
    Mock Get-PrintJob { return @([pscustomobject]@{ Id = 3 }) } -ModuleName PrintEngine
    Mock Get-CimInstance { return @([pscustomobject]@{ Name = "HP"; TotalJobsPrinted = 10 }) } -ModuleName PrintEngine
    $before = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$before.Add(3)
    $snap = [pscustomobject]@{ PrinterName = "HP"; JobIds = $before; PrintedCount = 10 }
    ($null -eq (Find-NewPrintJobEvidence $snap)) | Should -Be $true
  }

  It "Find-NewPrintJobEvidence: nowe Id w kolejce - dowod 'kolejka' z Id" {
    Mock Get-PrintJob { return @([pscustomobject]@{ Id = 3 }, [pscustomobject]@{ Id = 4 }) } -ModuleName PrintEngine
    $before = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$before.Add(3)
    $evidence = Find-NewPrintJobEvidence ([pscustomobject]@{ PrinterName = "HP"; JobIds = $before; PrintedCount = $null })
    $evidence.Via | Should -Be "kolejka"
    $evidence.JobId | Should -Be 4
  }

  It "Find-NewPrintJobEvidence: kolejka nieczytelna, ale licznik tej drukarki wzrosl - dowod 'licznik'" {
    Mock Get-CimInstance { return @([pscustomobject]@{ Name = "Inna"; TotalJobsPrinted = 99 }, [pscustomobject]@{ Name = "HP"; TotalJobsPrinted = 11 }) } -ModuleName PrintEngine
    $evidence = Find-NewPrintJobEvidence ([pscustomobject]@{ PrinterName = "HP"; JobIds = $null; PrintedCount = 10 })
    $evidence.Via | Should -Be "licznik"
  }

  It "Test-PrintQueueTrackable: brak obu zrodel = nie da sie sledzic" {
    Test-PrintQueueTrackable ([pscustomobject]@{ PrinterName = "HP"; JobIds = $null; PrintedCount = $null }) | Should -Be $false
    Test-PrintQueueTrackable $null | Should -Be $false
  }
}

Describe "Format papieru wg mozliwosci drukarki (2026-12-01)" {
  It "rozpoznaje A4/A3 w nazwach papieru sterownikow (rozne zapisy), bez A4 Extra / A3+" {
    $s = Get-PaperSupportFromNames @("Letter", "A4", "A5", "A4 Extra", "A3+")
    $s.A4 | Should -Be $true
    $s.A3 | Should -Be $false
    $s2 = Get-PaperSupportFromNames @("A3 (297 x 420 mm)", "A4 210 x 297 mm")
    $s2.A4 | Should -Be $true
    $s2.A3 | Should -Be $true
  }

  It "brak listy papieru = mozliwosci nieznane" {
    ($null -eq (Get-PaperSupportFromNames @())) | Should -Be $true
  }

  It "A3 na drukarce bez A3 (np. Lexmark Universal, Brother, IPP Class Driver) -> A4" {
    Resolve-PrintPaperKind -requested "A3" -support ([pscustomobject]@{ A4 = $true; A3 = $false }) | Should -Be "A4"
  }

  It "A3 na drukarce z A3 zostaje A3; A4 zostaje A4" {
    $both = [pscustomobject]@{ A4 = $true; A3 = $true }
    Resolve-PrintPaperKind -requested "A3" -support $both | Should -Be "A3"
    Resolve-PrintPaperKind -requested "A4" -support $both | Should -Be "A4"
  }

  It "drukarka bez A4 (np. sterownik tylko Letter) - nic nie wymuszamy" {
    Resolve-PrintPaperKind -requested "A4" -support ([pscustomobject]@{ A4 = $false; A3 = $false }) | Should -Be ""
  }

  It "nieznane mozliwosci albo brak zadanego formatu - bez zmian" {
    Resolve-PrintPaperKind -requested "A3" -support $null | Should -Be "A3"
    Resolve-PrintPaperKind -requested "" -support ([pscustomobject]@{ A4 = $true; A3 = $true }) | Should -Be ""
  }
}

Describe "Stan drukarki przed wyslaniem (2026-12-01)" {
  It "wstrzymana kolejka blokuje druk z jasnym komunikatem" {
    Get-PrinterBlockingReason -printerName "HP" -printerStatus "Paused" | Should -Match "wstrzymana"
  }

  It "'Uzywaj drukarki w trybie offline' blokuje druk" {
    Get-PrinterBlockingReason -printerName "HP" -workOffline $true | Should -Match "trybie offline"
  }

  It "status Offline (drukarka WSD w uspieniu) NIE blokuje - budzi sie na zadanie" {
    ($null -eq (Get-PrinterBlockingReason -printerName "Flexi-archiwum2" -printerStatus "Offline")) | Should -Be $true
    ($null -eq (Get-PrinterBlockingReason -printerName "HP" -printerStatus "Normal")) | Should -Be $true
  }

  It "drukarka nieznana Windows (usunieta/przemianowana) - jasny komunikat zamiast wiszacego Ghostscripta" {
    Get-PrinterBlockingReason -printerName "Stara Drukarka" -printerExists $false | Should -Match "nie ma w tym Windows"
  }

  It "brak drukarki (nie wybrana i brak domyslnej) - jasny komunikat" {
    Get-PrinterBlockingReason -printerName "" | Should -Match "drukarki domyslnej"
  }

  It "Get-PrintJobProblem wykrywa problem z zadaniem, ignoruje normalne statusy" {
    Get-PrintJobProblem "Error, Printing" | Should -Be "Error, Printing"
    Get-PrintJobProblem "PaperOut" | Should -Be "PaperOut"
    ($null -eq (Get-PrintJobProblem "Spooling, Printing")) | Should -Be $true
  }
}
