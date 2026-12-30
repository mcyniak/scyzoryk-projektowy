// Orkiestrator aktualizacji Scyzoryka przez GitHub Releases: maszyna stanow,
// sprawdzanie/pobieranie/weryfikacja instalatora. Cold-start apply (patrz
// plan "Aktualizacja przy zimnym starcie") - po udanym pobraniu+weryfikacji
// zapisywany jest znacznik Updates/pending-update.json, ktory
// launcher/Scyzoryk.Launcher/LauncherApp.cs (ApplyPendingUpdateIfAnyAsync)
// stosuje PRZY NASTEPNYM zimnym starcie Scyzoryka. Od 2026-12-30 mozna tez
// zastosowac go od razu z panelu (applyNow) - prawdziwa przyczyna awarii
// dawnego "na zywo" (v1.1.14-1.1.17) jest opisana i naprawiona w
// ProcessManager.cs#TryKillProcess. Wszystkie zewnetrzne efekty (siec,
// pobieranie, zegar) sa wstrzykiwane jako `deps`, zeby dalo sie to
// przetestowac bez prawdziwego GitHuba - patrz domyslne wiazanie w server.js
// kontra test/group10-updater.test.js (fake* funkcje).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { writeJsonFileNoBom, sanitizeForLog } = require('./hardening');
const { isNewerVersion, isValidVersion, compareVersions } = require('./updateVersion');
const updateGithub = require('./updateGithub');
const updateDownload = require('./updateDownload');
const { getDataRoot } = require('./appPaths');

const INSTALL_ACTIVE_STATES = new Set(['downloading', 'ready', 'installing', 'restarting', 'ready-for-restart']);

// Audyt v1.0.4, P0-8: run-update.ps1 zabijalo WSZYSTKIE procesy Node tej
// instalacji bez pytania zadnej podaplikacji, czy trwa aktywne zadanie -
// drukowanie jest tu jedynym takim stanem, ktory jest juz dzis sledzony w
// jednym, wspolnym pliku blokady (lib/printCoordinator.js), wiec sprawdzamy
// go PRZED rozpoczeciem instalacji zamiast wymyslac nowy mechanizm "czy
// ktoras z 8 aplikacji jest zajeta". Synchroniczne (nie async) - startInstall
// jest celowo synchroniczna brama walidacyjna przed odpowiedzia HTTP.
function isPrintingActive() {
  const lockPath = path.join(getDataRoot(), 'runtime', 'printing', 'active.lock');
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (_) {
    return false; // brak pliku blokady - na pewno nic nie drukuje
  }

  let lock;
  try {
    lock = JSON.parse(raw);
  } catch (_) {
    // Audyt rozdz. 26/21: plik istnieje, ale jest chwilowo nieczytelny (np.
    // lib/printCoordinator.js akurat go zapisuje) - zachowawczo traktujemy
    // to jak mozliwy aktywny druk, zamiast pozwolic aktualizacji przejsc.
    return true;
  }

  if (!lock || !lock.pid) return false;
  try { process.kill(lock.pid, 0); return true; } catch (_) { return false; }
}

// PID ikony w zasobniku - podpowiedz dla aktualizatora, ktory i tak sprawdza
// sciezke procesu przed zamknieciem (UpdateApplier.EnsureResidentTrayStopped).
function readResidentTrayPid() {
  try {
    const raw = fs.readFileSync(path.join(getDataRoot(), 'runtime', 'resident-tray.pid'), 'utf8').trim();
    return /^\d+$/.test(raw) ? raw : '';
  } catch (_) { return ''; }
}

// Kopia ZAINSTALOWANEGO Scyzoryk.exe, bez cmd/PowerShella po drodze (patrz
// CLAUDE.md - firmowy EDR ubijal lancuch z ukrytym interpreterem).
function realSpawnUpdater(exe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid); });
  });
}

// Na Windows odlaczony proces zawsze zglasza kod 0, wiec jedyny pewny dowod,
// ze aktualizator ruszyl (a nie zostal ubity przez antywirus), to jego swiezy
// log Updates/logs/update-*.log - pierwszy wpis powstaje od razu po starcie.
async function realConfirmUpdaterStarted(updateRoot, sinceMs, waitMs = 12000) {
  const logsDir = path.join(updateRoot, 'logs');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      for (const name of fs.readdirSync(logsDir)) {
        if (/^update-.*\.log$/.test(name) && fs.statSync(path.join(logsDir, name)).mtimeMs >= sinceMs - 1000) return true;
      }
    } catch (_) { /* katalog jeszcze nie istnieje */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

// Instalator + rozpakowanie na dysku. Lepiej powiedziec to przed pobraniem
// 700 MB niz zostawic polowiczna instalacje w polowie kopiowania.
function assertEnoughDiskSpace(dir, needBytes) {
  let free;
  try {
    const stats = fs.statfsSync(dir);
    free = stats.bavail * stats.bsize;
  } catch (_) { return; }
  if (free < needBytes) {
    const gb = bytes => (bytes / 1024 ** 3).toFixed(1).replace('.', ',');
    throw new Error(`Za malo miejsca na dysku: aktualizacja potrzebuje ok. ${gb(needBytes)} GB, wolne jest ${gb(free)} GB.`);
  }
}

function nowIso() {
  return new Date().toISOString();
}

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return null; }
}

// Usuwa stare paczki aktualizacji, zeby katalog Updates nie rosl bez konca:
// zachowuje najwyzej 2 najnowsze KOMPLETNE (poprawnie nazwane wersja)
// podkatalogi, oraz usuwa wszystkie ".partial" (przerwane pobierania) z tych,
// ktore zostaja.
function cleanupUpdatesDir(updateRoot) {
  let entries = [];
  try { entries = fs.readdirSync(updateRoot, { withFileTypes: true }); } catch (_) { return; }
  const versionDirs = entries.filter(e => e.isDirectory() && isValidVersion(e.name)).map(e => e.name);
  versionDirs.sort((a, b) => compareVersions(b, a));
  for (const stale of versionDirs.slice(2)) {
    try { fs.rmSync(path.join(updateRoot, stale), { recursive: true, force: true }); } catch (_) {}
  }
  for (const keep of versionDirs.slice(0, 2)) {
    const dir = path.join(updateRoot, keep);
    let files = [];
    try { files = fs.readdirSync(dir); } catch (_) { continue; }
    for (const file of files) {
      if (file.endsWith('.partial')) { try { fs.unlinkSync(path.join(dir, file)); } catch (_) {} }
    }
  }
}

const defaultDeps = {
  fetchLatestRelease: updateGithub.fetchLatestRelease,
  downloadText: updateDownload.downloadText,
  downloadToPartialFile: updateDownload.downloadToPartialFile,
  parseSha256File: updateDownload.parseSha256File,
  sha256File: updateDownload.sha256File,
  spawnUpdater: realSpawnUpdater,
  confirmUpdaterStarted: realConfirmUpdaterStarted,
  // Nazwy narzedzi, ktore wlasnie pracuja (server.js pyta je o /api/health).
  getBusyTools: async () => [],
  now: () => Date.now()
};

function createUpdateService(options) {
  const {
    rootDir,
    getInstalledVersion, // () => { version, commit, builtAt }
    repo,
    updateRoot,
    enabled = true,
    apiBaseUrl,
    log = () => {}
  } = options;
  const deps = { ...defaultDeps, ...(options.deps || {}) };

  fs.mkdirSync(updateRoot, { recursive: true });
  const statePath = path.join(updateRoot, 'state.json');
  const lastResultPath = path.join(updateRoot, 'last-result.json');
  const pendingUpdatePath = path.join(updateRoot, 'pending-update.json');

  let state = {
    state: enabled ? 'idle' : 'disabled',
    available: false,
    latestVersion: null,
    releaseName: null,
    releaseNotes: null,
    publishedAt: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: null,
    error: null,
    lastCheckedAt: null,
    lastResult: null,
    lastResultAcknowledged: false
  };
  // Audyt rozdz. 4, P2 - zlapane realnie przez wlasciciela: bez tego okno
  // aktualizacji (albo bledu poprzedniej proby) wyskakiwalo PONOWNIE za
  // kazdym powrotem do panelu (kazde ponowne wczytanie strony na nowo
  // odpytuje /api/update/status i widzi ten sam, wciaz zapisany lastResult),
  // mimo ze uzytkownik juz je raz zamknal. Podpis (JSON.stringify) TEGO
  // konkretnego lastResult jest zapamietywany po potwierdzeniu - kolejny,
  // NOWY wynik (po kolejnej probie aktualizacji) ma inny podpis, wiec
  // automatycznie znowu pokaze sie raz.
  let acknowledgedResultSignature = null;
  // Odczyt podpisu potwierdzonego wyniku jest CELOWO poza "if (enabled)"
  // ponizej - zlapane realnie (test na prawdziwym, dzialajacym serwerze z
  // wylaczonymi aktualizacjami): potwierdzenie nie przetrwalo restartu, bo
  // caly odczyt state.json byl gated za enabled, mimo ze "czy uzytkownik juz
  // widzial TEN wynik" nie ma nic wspolnego z tym, czy sprawdzanie
  // aktualizacji jest wlaczone.
  const cachedForAck = readJsonSafe(statePath);
  if (cachedForAck && typeof cachedForAck === 'object' && typeof cachedForAck.acknowledgedResultSignature === 'string') {
    acknowledgedResultSignature = cachedForAck.acknowledgedResultSignature;
  }
  // Cache ostatniego poprawnego sprawdzenia - przetrwa restart procesu, zeby
  // przy braku internetu na starcie nadal moc pokazac wczesniej wykryta,
  // wciaz aktualna dostepna aktualizacje (patrz specyfikacja p.10).
  if (enabled) {
    const cached = readJsonSafe(statePath);
    if (cached && typeof cached === 'object') {
      state = {
        ...state,
        available: Boolean(cached.available),
        latestVersion: cached.latestVersion || null,
        releaseName: cached.releaseName || null,
        releaseNotes: cached.releaseNotes || null,
        publishedAt: cached.publishedAt || null,
        lastCheckedAt: cached.lastCheckedAt || null
      };
      const currentVersion = getInstalledVersion().version;
      const stillOutdated = state.latestVersion && isNewerVersion(state.latestVersion, currentVersion);
      if (!stillOutdated) {
        // Zainstalowana wersja dogonila (albo przegonila) ostatnio wykryta -
        // aktualizacja sie udala (albo i tak juz byla aktualna).
        state.available = false;
        state.state = 'idle';
      } else if (cached.state && INSTALL_ACTIVE_STATES.has(cached.state)) {
        // Ostatni zapisany stan to aktywna proba instalacji (downloading/ready/
        // installing/restarting), a mimo to zainstalowana wersja SIE NIE ZMIENILA -
        // aktualizacja albo nigdy nie ruszyla (np. cichy blad odpalenia
        // run-update.ps1), albo zostala przerwana. Bez tego uzytkownik widzial
        // po prostu czysty stan "dostepna aktualizacja" bez zadnej wzmianki, ze
        // cos juz probowano i sie nie udalo - myslal ze aplikacja nic nie robi.
        state.state = 'error';
        state.error = `Poprzednia proba aktualizacji do wersji ${state.latestVersion} nie zakonczyla sie sukcesem (nadal zainstalowana jest wersja ${currentVersion}). Sprobuj ponownie.`;
      } else {
        state.state = 'available';
      }
    }
  }
  const lastResult = readJsonSafe(lastResultPath);
  if (lastResult) {
    state.lastResult = lastResult;
    state.lastResultAcknowledged = acknowledgedResultSignature !== null && acknowledgedResultSignature === JSON.stringify(lastResult);
  }

  let cachedRelease = null; // pelne dane wydania (w tym URL-e assetow) - NIGDY nie wystawiane do frontendu
  let checkInFlightPromise = null;
  let installInProgress = false;

  function setState(patch) {
    state = { ...state, ...patch };
  }

  function persistState() {
    try { writeJsonFileNoBom(statePath, getStatusPayload()); } catch (err) { log('warn', 'update-state-persist-failed', { message: err.message }); }
  }

  function getStatusPayload() {
    return {
      enabled,
      state: state.state,
      available: state.available,
      currentVersion: getInstalledVersion().version,
      latestVersion: state.latestVersion,
      releaseName: state.releaseName,
      releaseNotes: state.releaseNotes,
      publishedAt: state.publishedAt,
      downloadedBytes: state.downloadedBytes,
      totalBytes: state.totalBytes,
      percent: state.percent,
      error: state.error,
      lastCheckedAt: state.lastCheckedAt,
      lastResult: state.lastResult,
      lastResultAcknowledged: state.lastResultAcknowledged,
      // Surowy podpis - potrzebny WYLACZNIE do odtworzenia lastResultAcknowledged
      // po restarcie procesu (patrz odczyt cached.acknowledgedResultSignature
      // wyzej). Frontend moze go bezpiecznie ignorowac.
      acknowledgedResultSignature
    };
  }

  // Audyt rozdz. 4, P2 - wolane z /api/update/acknowledge-result, gdy
  // uzytkownik zamyka okno pokazujace zapisany wynik ostatniej proby
  // aktualizacji. Bez efektu, jesli nie ma zadnego lastResult do potwierdzenia.
  function acknowledgeLastResult() {
    if (!state.lastResult) return { ok: true };
    acknowledgedResultSignature = JSON.stringify(state.lastResult);
    setState({ lastResultAcknowledged: true });
    persistState();
    return { ok: true };
  }

  async function checkForUpdate({ manual = false } = {}) {
    if (!enabled) return { ok: false, message: 'Aktualizacje sa wylaczone.' };
    if (INSTALL_ACTIVE_STATES.has(state.state)) {
      return { ok: false, message: 'Aktualizacja jest juz w trakcie instalowania.' };
    }
    if (checkInFlightPromise) return checkInFlightPromise;

    checkInFlightPromise = (async () => {
      setState({ error: null });
      try {
        const current = getInstalledVersion().version;
        const release = await deps.fetchLatestRelease(repo, { apiBaseUrl, timeoutMs: 10000 });

        if (!release) {
          // Brak stabilnego wydania (nowe repo / tylko drafty) - nie
          // zmieniamy juz znanej dostepnej aktualizacji, jesli taka byla.
          setState({ state: state.available ? 'available' : 'up-to-date', lastCheckedAt: nowIso() });
        } else if (isNewerVersion(release.version, current)) {
          cachedRelease = release;
          setState({
            state: 'available',
            available: true,
            latestVersion: release.version,
            releaseName: release.name,
            releaseNotes: release.notes,
            publishedAt: release.publishedAt,
            lastCheckedAt: nowIso()
          });
        } else {
          cachedRelease = null;
          setState({ state: 'up-to-date', available: false, latestVersion: release.version, lastCheckedAt: nowIso() });
        }
        persistState();
        return { ok: true };
      } catch (err) {
        log('warn', 'update-check-failed', { message: sanitizeForLog(err.message) });
        // Blad sieci/GitHuba nie cofa juz wykrytej, wciaz aktualnej dostepnej
        // aktualizacji i nie pojawia sie jako alarmujacy stan - tylko
        // diagnostyczny komunikat w polu error.
        setState({ error: sanitizeForLog(err.message), lastCheckedAt: nowIso(), state: state.available ? 'available' : 'idle' });
        persistState();
        return { ok: false, message: 'Nie udalo sie sprawdzic aktualizacji.' };
      } finally {
        checkInFlightPromise = null;
      }
    })();
    return checkInFlightPromise;
  }

  // Audyt 2026-08-06 (Chrome/AV + zastrzezenie wlasciciela: node_modules/
  // Chromium, ~1,2 GB, nie moga byc pobierane przy kazdej aktualizacji).
  // Wybiera miedzy pelnym instalatorem a maleńkim wariantem aktualizacyjnym
  // (bez node-runtime/node_modules). Domyslnie ZAWSZE pelny - wariant
  // aktualizacyjny jest uzywany WYLACZNIE gdy WSZYSTKIE warunki sa spelnione:
  // wydanie w ogole go ma (starsze wydania sprzed tej funkcji go nie maja),
  // lokalnie jest znany fingerprint runtime, pobranie zdalnego fingerprinta
  // sie udalo, i oba sie zgadzaja. Kazdy inny przypadek (brak assetu, brak
  // lokalnego pliku, blad sieci, niezgodnosc) bezpiecznie cofa sie do
  // pelnego instalatora - nigdy w druga strone (nigdy nie "zgaduje", ze
  // maly wariant jest bezpieczny, gdy czegokolwiek brakuje do pewnosci).
  async function chooseInstallerAssets(release) {
    const full = { variant: 'full', installerAsset: release.installerAsset, shaAsset: release.shaAsset };
    if (!release.updateInstallerAsset || !release.updateShaAsset || !release.runtimeFingerprintAsset) {
      return full;
    }

    let localFingerprint;
    try {
      localFingerprint = fs.readFileSync(path.join(rootDir, 'runtime-fingerprint.txt'), 'utf8').trim();
    } catch (_) {
      return full; // instalacja sprzed tej funkcji - brak lokalnego fingerprinta
    }
    if (!localFingerprint) return full;

    let remoteFingerprint;
    try {
      remoteFingerprint = (await deps.downloadText(release.runtimeFingerprintAsset.url, { timeoutMs: 15000 })).trim();
    } catch (err) {
      log('warn', 'update-fingerprint-check-failed', { message: sanitizeForLog(err.message) });
      return full; // nie udalo sie sprawdzic - bezpieczniej wziac caly instalator
    }

    if (remoteFingerprint && remoteFingerprint === localFingerprint) {
      return { variant: 'update', installerAsset: release.updateInstallerAsset, shaAsset: release.updateShaAsset };
    }
    return full;
  }

  async function runInstallFlow(release) {
    const versionDir = path.join(updateRoot, release.version);
    fs.mkdirSync(versionDir, { recursive: true });
    cleanupUpdatesDir(updateRoot);

    const chosen = await chooseInstallerAssets(release);
    log('info', 'update-variant-chosen', { variant: chosen.variant, asset: chosen.installerAsset.name });

    const installerName = chosen.installerAsset.name;
    const installerDest = path.join(versionDir, installerName);
    const shaDest = `${installerDest}.sha256`;

    const shaText = await deps.downloadText(chosen.shaAsset.url, { timeoutMs: 15000 });
    const expectedHex = deps.parseSha256File(shaText, installerName);
    fs.writeFileSync(shaDest, shaText, 'utf8');

    // Instalator juz pobrany wczesniej (np. znacznik pending-update.json zniknal
    // przed zimnym startem - realnie 24.09: 665 MB lezalo zweryfikowane, a ponowne
    // "Zainstaluj" pobieralo wszystko od zera). Ta sama suma = uzywamy pliku.
    let installerSha256 = null;
    if (fs.existsSync(installerDest)) {
      try {
        const existingHex = await deps.sha256File(installerDest);
        if (existingHex.toLowerCase() === expectedHex.toLowerCase()) installerSha256 = existingHex;
      } catch (_) { /* nieczytelny - pobieramy od nowa */ }
      if (installerSha256) log('info', 'update-installer-reused', { asset: installerName });
    }

    if (!installerSha256) {
      const sizeBytes = chosen.installerAsset.sizeBytes || 0;
      assertEnoughDiskSpace(versionDir, sizeBytes + (chosen.variant === 'full' ? 2 : 0.5) * 1024 ** 3);
      setState({ downloadedBytes: 0, totalBytes: sizeBytes });
      const maxBytes = chosen.installerAsset.sizeBytes ? chosen.installerAsset.sizeBytes * 2 : undefined;
      const download = await deps.downloadToPartialFile(chosen.installerAsset.url, installerDest, {
        timeoutMs: 180000,
        maxBytes,
        onProgress: ({ downloadedBytes, totalBytes }) => {
          const percent = totalBytes ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null;
          // Zapis na dysk tylko przy zmianie procentu: przy 700 MB bylo to
          // kilkadziesiat tysiecy synchronicznych zapisow state.json.
          const changed = percent !== state.percent;
          setState({ downloadedBytes, totalBytes, percent });
          if (changed) persistState();
        }
      });

      if (download.sha256.toLowerCase() !== expectedHex.toLowerCase()) {
        try { fs.unlinkSync(download.partialPath); } catch (_) {}
        throw new Error('Suma kontrolna pobranego instalatora nie zgadza sie - plik zostal odrzucony.');
      }
      fs.renameSync(download.partialPath, installerDest);
      installerSha256 = download.sha256;
    }
    setState({ state: 'ready', percent: 100 });
    persistState();

    // Powtorzone sprawdzenie druku (nie tylko w startInstall()) - pobieranie
    // trwa kilka(-naście) sekund, w ktorych druk mogl sie rozpoczac PO
    // pierwszym kliknieciu. Instalator NIGDY nie powinien zaczac zabijac
    // procesow w trakcie aktywnego wydruku.
    if (isPrintingActive()) {
      throw new Error('Aktualizacja przerwana: drukowanie rozpoczelo sie w trakcie pobierania. Sprobuj ponownie, gdy druk sie zakonczy.');
    }

    // Kopiujemy TERAZ dzialajacy Scyzoryk.exe do katalogu tej konkretnej
    // aktualizacji, zeby przetrwal nawet gdyby instalator zdazyl juz zaczac
    // nadpisywac folder programu, z ktorego zostal skopiowany (ten sam powod,
    // dla ktorego wczesniej kopiowany byl run-update.ps1).
    const launcherSource = path.join(rootDir, 'Scyzoryk.exe');
    const launcherExePath = path.join(versionDir, 'Scyzoryk.exe');
    fs.copyFileSync(launcherSource, launcherExePath);

    // Tutaj NIC nie jest zabijane ani uruchamiane - zapisujemy tylko znacznik.
    // Zastosuje go LauncherApp.cs przy nastepnym zimnym starcie albo applyNow()
    // ponizej, gdy uzytkownik kliknie "Zainstaluj teraz".
    writeJsonFileNoBom(pendingUpdatePath, {
      launcherExePath,
      installerPath: installerDest,
      installerSha256,
      expectedVersion: release.version,
      installDir: rootDir
    });

    setState({ state: 'ready-for-restart', percent: 100 });
    persistState();

    return { pendingUpdatePath };
  }

  // Rozdzielone na SYNCHRONICZNA czesc (walidacja + odpowiedz HTTP) i
  // asynchroniczny przebieg w tle (pobieranie/weryfikacja/spawn) - dzieki
  // temu endpoint POST /api/update/install odpowiada natychmiast (202), a
  // postep pobierania jest widoczny przez oddzielne odpytywanie
  // GET /api/update/status, zamiast trzymac jedno polaczenie HTTP otwarte na
  // caly czas pobierania.
  function startInstall() {
    if (!enabled) return { started: false, statusCode: 409, message: 'Aktualizacje sa wylaczone.' };
    if (installInProgress || INSTALL_ACTIVE_STATES.has(state.state)) {
      return { started: false, statusCode: 409, message: 'Aktualizacja jest juz w trakcie instalowania.' };
    }
    const retryableAfterError = state.state === 'error' && cachedRelease;
    if (!(state.state === 'available' || retryableAfterError) || !cachedRelease) {
      return { started: false, statusCode: 409, message: 'Nie ma dostepnej nowszej wersji do zainstalowania.' };
    }
    if (isPrintingActive()) {
      return { started: false, statusCode: 409, message: 'Aktualizacja jest zablokowana: trwa drukowanie. Sprobuj ponownie, gdy druk sie zakonczy.' };
    }

    installInProgress = true;
    const release = cachedRelease;
    setState({ state: 'downloading', downloadedBytes: 0, totalBytes: release.installerAsset.sizeBytes || 0, percent: 0, error: null });
    persistState();

    const flowPromise = runInstallFlow(release)
      .catch(err => {
        log('error', 'update-install-failed', { message: sanitizeForLog(err.message) });
        setState({ state: 'error', error: sanitizeForLog(err.message) });
        persistState();
      })
      .finally(() => { installInProgress = false; });

    return { started: true, statusCode: 202, message: 'Rozpoczeto pobieranie aktualizacji.', flowPromise };
  }

  // "Zainstaluj teraz" w panelu: uruchamia pobrana aktualizacje bez recznego
  // zamykania i ponownego otwierania Scyzoryka. Kazda odmowa zostawia znacznik
  // na dysku, wiec aktualizacja i tak wejdzie przy nastepnym starcie.
  let applyInProgress = false;
  async function applyNow() {
    const refuse = (statusCode, message) => ({ started: false, statusCode, message });
    if (!enabled) return refuse(409, 'Aktualizacje sa wylaczone.');
    if (applyInProgress) return refuse(409, 'Aktualizacja jest już instalowana.');
    if (state.state !== 'ready-for-restart') return refuse(409, 'Aktualizacja nie jest jeszcze pobrana.');
    const pending = readJsonSafe(pendingUpdatePath);
    if (!pending || !fs.existsSync(String(pending.installerPath)) || !fs.existsSync(String(pending.launcherExePath))) {
      setState({ state: state.available ? 'available' : 'idle' });
      persistState();
      return refuse(409, 'Pobrany plik aktualizacji zniknął. Pobierz ją ponownie.');
    }
    applyInProgress = true;
    try {
      if (isPrintingActive()) return refuse(409, 'Trwa drukowanie. Zainstaluj aktualizację, gdy się skończy.');
      const busy = await deps.getBusyTools();
      if (busy.length) return refuse(409, `Najpierw poczekaj na koniec pracy: ${busy.join(', ')}. Instalacja przerwałaby to zadanie.`);
      // Plik lezal na dysku od pobrania - ostatnie sprawdzenie tuz przed uruchomieniem.
      const actual = await deps.sha256File(pending.installerPath);
      if (actual.toLowerCase() !== String(pending.installerSha256).toLowerCase()) {
        try { fs.unlinkSync(pendingUpdatePath); fs.unlinkSync(pending.installerPath); } catch (_) {}
        setState({ state: 'available' });
        persistState();
        return refuse(409, 'Pobrany plik aktualizacji jest uszkodzony. Pobierz ją ponownie.');
      }

      const startedAt = deps.now();
      await deps.spawnUpdater(pending.launcherExePath, [
        '--apply-update', pending.installerPath, pending.expectedVersion, pending.installDir,
        String(process.pid), readResidentTrayPid(), '--show-progress'
      ]);
      if (!await deps.confirmUpdaterStarted(updateRoot, startedAt)) {
        log('error', 'update-process-never-started', {});
        return refuse(500, 'Nie udało się uruchomić instalacji (mógł ją zablokować antywirus). Zamknij Scyzoryka ikoną w zasobniku i uruchom go ponownie.');
      }
      // Aktualizator wystartowal - bez skasowania znacznika nastepny start
      // zainstalowalby te sama wersje drugi raz.
      try { fs.unlinkSync(pendingUpdatePath); } catch (_) {}
      setState({ state: 'installing', percent: 100, error: null });
      persistState();
      watchForFailedApply(startedAt);
      return { started: true, statusCode: 202, message: 'Instalacja rozpoczęta.', expectedVersion: pending.expectedVersion };
    } catch (err) {
      log('error', 'update-apply-failed', { message: sanitizeForLog(err.message) });
      return refuse(500, 'Nie udało się uruchomić instalacji. Zamknij Scyzoryka ikoną w zasobniku i uruchom go ponownie.');
    } finally {
      applyInProgress = false;
    }
  }

  // Aktualizator zwykle zatrzymuje ten proces po ok. 2 s. Jesli zamiast tego
  // zapisal wynik (np. odlozyl instalacje, bo zaczal sie druk), panel musi sie o
  // tym dowiedziec - inaczej "Instaluję…" wisialoby bez konca.
  function watchForFailedApply(sinceMs) {
    const timer = setInterval(() => {
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(lastResultPath).mtimeMs; } catch (_) { return; }
      if (mtimeMs < sinceMs) return;
      clearInterval(timer);
      const result = readJsonSafe(lastResultPath);
      setState({ state: 'error', error: result?.message || 'Aktualizacja nie zostala zainstalowana.', lastResult: result, lastResultAcknowledged: false });
      persistState();
    }, 2000);
    timer.unref();
  }

  let autoCheckTimer = null;
  function scheduleAutoChecks(intervalMs) {
    if (!enabled) return;
    setTimeout(() => { checkForUpdate({ manual: false }).catch(() => {}); }, 3000).unref();
    autoCheckTimer = setInterval(() => {
      checkForUpdate({ manual: false }).catch(() => {});
    }, Math.max(60000, Number(intervalMs) || 21600000));
    autoCheckTimer.unref();
  }

  function stopAutoChecks() {
    if (autoCheckTimer) clearInterval(autoCheckTimer);
    autoCheckTimer = null;
  }

  return {
    getStatusPayload,
    checkForUpdate,
    startInstall,
    applyNow,
    acknowledgeLastResult,
    scheduleAutoChecks,
    stopAutoChecks,
    // Wylacznie do testow - podglad wewnetrznego stanu bez przechodzenia
    // przez JSON serializacji getStatusPayload().
    _debugState: () => ({ ...state, hasCachedRelease: Boolean(cachedRelease) })
  };
}

module.exports = { createUpdateService, cleanupUpdatesDir, INSTALL_ACTIVE_STATES };
