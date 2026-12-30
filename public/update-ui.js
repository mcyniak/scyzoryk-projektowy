// Przycisk i modal aktualizacji panelu (GitHub Releases) - patrz
// lib/updateService.js dla logiki backendu. Osobny plik zamiast rozbudowy
// inline-1.js, zeby nie miesac logiki statusu narzedzi z logika aktualizacji.
// Zero inline JS/HTML z zewnatrz: opis wydania jest wstawiany WYLACZNIE przez
// textContent, nigdy innerHTML.
//
// Dwa kroki: "Pobierz aktualizację" (w tle, nic nie przerywa) i "Zainstaluj
// teraz" (backend: updateService.applyNow - odmawia, gdy ktores narzedzie
// pracuje). Kto nie kliknie "Zainstaluj teraz", dostanie aktualizacje przy
// nastepnym uruchomieniu Scyzoryka.
(function () {
  const STATUS_POLL_MS = 60000;
  const PROGRESS_POLL_MS = 1000;
  const HEADERS = { 'X-Scyzoryk-Request': '1' };

  const btn = document.getElementById('updateAvailableBtn');
  const btnLabel = document.getElementById('updateAvailableBtnLabel');
  const checkBtn = document.getElementById('checkUpdateBtn');
  const modal = document.getElementById('updateModal');
  if (!btn || !modal) return;

  const closeBtn = document.getElementById('updateModalClose');
  const laterBtn = document.getElementById('updateLaterBtn');
  const installBtn = document.getElementById('updateInstallBtn');
  const currentVersionEl = document.getElementById('updateCurrentVersion');
  const latestVersionEl = document.getElementById('updateLatestVersion');
  const publishedAtEl = document.getElementById('updatePublishedAt');
  const notesEl = document.getElementById('updateReleaseNotes');
  const progressBox = document.getElementById('updateProgressBox');
  const progressMessage = document.getElementById('updateProgressMessage');
  const progressPercent = document.getElementById('updateProgressPercent');
  const progressBarFill = document.getElementById('updateProgressBarFill');
  const errorBox = document.getElementById('updateErrorBox');
  const errorMessage = document.getElementById('updateErrorMessage');

  let lastStatus = null;
  // Prawda WYLACZNIE podczas trwajacej petli odpytywania po kliknieciu
  // "Zainstaluj" (pollUntilReadyOrError) - w odroznieniu od dawnej wersji tego
  // pliku, NIE blokuje juz zamykania modala: pobieranie jest w calosci
  // nieniszczace (Node nigdy nie jest restartowany/zabijany w tym kroku), wiec
  // uzytkownik moze bezpiecznie zamknac karte/modal w dowolnym momencie - petla
  // dziala dalej w tle i tak czy inaczej wyladuje w last-result/ready-for-restart.
  let installStarted = false;
  let openerElement = null;
  // Audyt rozdz. 4, P2: ustawiane gdy modal zostal otwarty AUTOMATYCZNIE, bo
  // zapisany wynik ostatniej proby aktualizacji nie byl jeszcze potwierdzony -
  // przy zamknieciu wysylamy potwierdzenie do backendu, zeby to samo okno nie
  // wyskakiwalo ponownie przy kazdym kolejnym powrocie do panelu.
  let pendingResultAcknowledge = false;

  function acknowledgeResultIfPending() {
    if (!pendingResultAcknowledge) return;
    pendingResultAcknowledge = false;
    fetch('/api/update/acknowledge-result', { method: 'POST', headers: HEADERS }).catch(() => {});
  }

  function hide(el) { if (el) el.classList.add('hidden'); }
  function show(el) { if (el) el.classList.remove('hidden'); }
  function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

  function fmtDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('pl-PL', { year: 'numeric', month: 'long', day: 'numeric' });
  }

  async function fetchStatus() {
    const res = await fetch('/api/update/status', { cache: 'no-store' });
    if (!res.ok) throw new Error('Nie udało się odczytać stanu aktualizacji.');
    return res.json();
  }

  function renderButtonFromStatus(status) {
    if (installStarted) return; // przycisk pozostaje zgodny z modalem podczas trwajacego pobierania
    if (status.state === 'ready-for-restart') {
      btnLabel.textContent = 'Zainstaluj aktualizację';
      show(btn);
    } else if (status.state === 'downloading' || status.state === 'ready') {
      // Po odswiezeniu panelu w trakcie pobierania przycisk znikal - teraz
      // pokazuje postep, a klik otwiera okno z paskiem.
      btnLabel.textContent = status.state === 'ready' ? 'Sprawdzam pobraną aktualizację…' : `Pobieranie aktualizacji ${status.percent == null ? '' : status.percent + '%'}…`;
      show(btn);
    } else if (status.available) {
      btnLabel.textContent = `Dostępna aktualizacja ${status.latestVersion}`;
      show(btn);
    } else {
      hide(btn);
    }
  }

  function renderModalData(status) {
    currentVersionEl.textContent = status.currentVersion || '-';
    latestVersionEl.textContent = status.latestVersion || '-';
    publishedAtEl.textContent = fmtDate(status.publishedAt);
    // textContent, nigdy innerHTML - opis wydania z GitHub Release jest
    // traktowany jako zwykly, niesprawdzony tekst.
    notesEl.textContent = readableNotes(status.releaseNotes);
  }

  // Opisy generowane automatycznie przez GitHuba to samo "Full Changelog: <link>" -
  // dla uzytkownika bezwartosciowe. Reszta: proste usuniecie znacznikow Markdown.
  function readableNotes(notes) {
    const text = String(notes || '')
      .split(/\r?\n/)
      .filter(line => !/Full Changelog/i.test(line))
      .map(line => line.replace(/^#{1,6}\s*/, '').replace(/^\s*[*-]\s+/, '• ').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`(.+?)`/g, '$1'))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return text || 'Poprawki i usprawnienia.';
  }

  function fmtMb(bytes) {
    return `${Math.round((Number(bytes) || 0) / 1024 / 1024)} MB`;
  }

  function setInstallButton(label, action) {
    installBtn.textContent = label;
    installBtn.dataset.action = action;
    installBtn.disabled = false;
    installBtn.removeAttribute('aria-disabled');
  }

  function setProgress(message, percent) {
    show(progressBox);
    progressMessage.textContent = message;
    progressPercent.textContent = percent == null ? '' : `${percent}%`;
    progressBarFill.style.width = `${percent == null ? 0 : percent}%`;
  }

  function showError(message) {
    show(errorBox);
    errorMessage.textContent = message;
  }

  function onKeydown(e) {
    if (e.key === 'Escape') closeModal();
  }

  function openModal() {
    openerElement = document.activeElement;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    document.addEventListener('keydown', onKeydown);
    installBtn.focus();
  }

  function closeModal() {
    // W odroznieniu od dawnej wersji tego modala, nic tu juz nie blokuje
    // zamkniecia - pobieranie w tle jest nieniszczace (patrz komentarz przy
    // installStarted powyzej), wiec uzytkownik moze zamknac okno w dowolnym
    // momencie bez utraty postepu.
    acknowledgeResultIfPending();
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    document.removeEventListener('keydown', onKeydown);
    if (openerElement && typeof openerElement.focus === 'function') openerElement.focus();
  }

  function resetInstallControls() {
    installStarted = false;
    setInstallButton('Pobierz aktualizację', 'download');
    laterBtn.disabled = false;
    closeBtn.disabled = false;
  }

  // Instalator jest na dysku i zweryfikowany (SHA-256).
  function showReadyForRestartMessage() {
    setInstallButton('Zainstaluj teraz', 'apply');
    laterBtn.disabled = false;
    closeBtn.disabled = false;
    hide(errorBox);
    setProgress(
      'Aktualizacja jest pobrana. Możesz zainstalować ją teraz (Scyzoryk uruchomi się ponownie) albo zrobi to sama przy następnym uruchomieniu.',
      PHASE_DONE
    );
  }

  // Panel znika na czas instalacji i wraca juz w nowej wersji. Czekamy na
  // odpowiedz /api/health po przerwie albo od razu z nowa wersja, a potem
  // odswiezamy strone - nieudana probe opisze okno z zapisanego wyniku.
  async function applyDownloadedUpdate() {
    installBtn.disabled = true;
    installBtn.setAttribute('aria-disabled', 'true');
    hide(errorBox);
    setProgress('Sprawdzam, czy żadne narzędzie nie pracuje…', PHASE_DONE);
    let data;
    try {
      const res = await fetch('/api/update/apply', { method: 'POST', headers: HEADERS });
      data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.message || 'Nie udało się rozpocząć instalacji.');
    } catch (err) {
      const status = await refreshFromStatus();
      if (status && status.state !== 'ready-for-restart') { hide(progressBox); resetInstallControls(); } else showReadyForRestartMessage();
      showError(friendlyUpdateError(err.message));
      return;
    }
    installStarted = true;
    laterBtn.disabled = true;
    closeBtn.disabled = true;
    setProgress('Instaluję aktualizację. Panel wróci sam, zwykle po minucie (pełna aktualizacja trwa do kilku minut).', PHASE_DONE);
    progressPercent.textContent = '';
    progressBox.querySelector('.progress').classList.add('is-indeterminate');
    const deadline = Date.now() + 20 * 60000;
    let wentDown = false;
    while (Date.now() < deadline) {
      await sleep(2000);
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        const health = await res.json();
        if (wentDown || health.version === data.expectedVersion) { window.location.reload(); return; }
        const status = await fetchStatus();
        if (status.state === 'error') {
          progressBox.querySelector('.progress').classList.remove('is-indeterminate');
          hide(progressBox);
          resetInstallControls();
          showError(friendlyUpdateError(status.error));
          return;
        }
      } catch (_) {
        wentDown = true;
      }
    }
    showError('Instalacja trwa wyjątkowo długo. Uruchom Scyzoryka skrótem z pulpitu.');
    closeBtn.disabled = false;
  }

  async function refreshFromStatus() {
    try {
      const status = await fetchStatus();
      lastStatus = status;
      renderButtonFromStatus(status);
      if (modal.classList.contains('open') && !installStarted) {
        renderModalData(status);
        if (status.state === 'ready-for-restart') showReadyForRestartMessage();
      }
      return status;
    } catch (_) {
      return null;
    }
  }

  btn.addEventListener('click', () => {
    if (lastStatus) renderModalData(lastStatus);
    hide(errorBox);
    if (!installStarted) {
      if (lastStatus && lastStatus.state === 'ready-for-restart') {
        showReadyForRestartMessage();
      } else if (lastStatus && (lastStatus.state === 'downloading' || lastStatus.state === 'ready')) {
        // Pobieranie trwa (np. strona odswiezona w trakcie) - pokaz postep dalej.
        installStarted = true;
        installBtn.disabled = true;
        installBtn.setAttribute('aria-disabled', 'true');
        setProgress('Pobieranie aktualizacji…', 0);
        pollUntilReadyOrError(lastStatus.latestVersion).catch(() => {});
      } else {
        hide(progressBox);
        resetInstallControls();
      }
    }
    openModal();
  });

  // Reczne "sprawdz teraz" - bez tego trzeba czekac do 6h (albo restartu
  // aplikacji) na kolejne automatyczne sprawdzenie. Sam check jest szybki
  // (jedno zapytanie do GitHub API), wiec po kliknieciu po prostu krotko
  // odpytujemy status, az zauwazymy ze lastCheckedAt sie zmienil.
  if (checkBtn) {
    checkBtn.addEventListener('click', async () => {
      if (checkBtn.disabled) return;
      checkBtn.disabled = true;
      checkBtn.classList.add('is-checking');
      const previousCheckedAt = lastStatus ? lastStatus.lastCheckedAt : null;
      // Przeglad 2026-09-29: reczne sprawdzenie konczylo sie bez zadnej
      // informacji ("czy cos sie stalo?") - teraz krotki komunikat.
      let status = null;
      try {
        await fetch('/api/update/check', { method: 'POST', headers: HEADERS });
        for (let i = 0; i < 10; i++) {
          await sleep(400);
          status = await refreshFromStatus();
          if (status && status.lastCheckedAt !== previousCheckedAt) break;
        }
        // Najpierw blad: bez internetu lastCheckedAt i tak sie zmienia, wiec panel
        // twierdzil "Masz najnowszą wersję", choc niczego nie sprawdzil.
        if (status && status.error) showCheckToast(friendlyUpdateError(status.error));
        else if (status && status.available) showCheckToast(`Dostępna nowa wersja ${status.latestVersion}.`);
        else if (status) showCheckToast(`Masz najnowszą wersję${status.currentVersion ? ` (v${status.currentVersion})` : ''}.`);
      } catch (_) {
        showCheckToast('Nie udało się sprawdzić aktualizacji - brak połączenia z internetem?');
      } finally {
        checkBtn.disabled = false;
        checkBtn.classList.remove('is-checking');
      }
    });
  }

  function friendlyUpdateError(message) {
    const text = String(message || '');
    if (/ENOTFOUND|EAI_AGAIN|fetch failed|limit czasu|przerwane w trakcie|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|socket/i.test(text)) return 'Brak połączenia z serwerem aktualizacji - sprawdź internet i spróbuj później.';
    if (/rate limit|403/i.test(text)) return 'Serwer aktualizacji chwilowo odmawia - spróbuj za godzinę.';
    if (/miejsca na dysku/i.test(text)) return text.replace('Za malo', 'Za mało');
    if (/drukowanie/i.test(text) && /odlozona|rozpoczelo/i.test(text)) return 'Instalacja odłożona, bo trwa drukowanie. Spróbuj ponownie, gdy się skończy.';
    if (/poprzednia proba/i.test(text)) return 'Poprzednia próba aktualizacji się nie powiodła. Spróbuj ponownie.';
    if (/sha|checksum|suma kontrolna/i.test(text)) return 'Pobrany plik aktualizacji jest uszkodzony - spróbuj pobrać ponownie.';
    return text || 'Aktualizacja nie powiodła się.';
  }
  function showCheckToast(text) {
    if (!checkBtn) return;
    let toast = document.getElementById('updateCheckToast');
    if (!toast) {
      toast = document.createElement('span');
      toast.id = 'updateCheckToast';
      toast.setAttribute('role', 'status');
      checkBtn.insertAdjacentElement('afterend', toast);
    }
    toast.textContent = text;
    clearTimeout(showCheckToast.timer);
    showCheckToast.timer = setTimeout(() => { toast.textContent = ''; }, 8000);
  }

  closeBtn.addEventListener('click', closeModal);
  laterBtn.addEventListener('click', closeModal);
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });

  // Cala droga widoczna z panelu (pobieranie -> weryfikacja SHA-256) jest
  // mapowana na JEDEN pasek 0-100% - 100% ma znaczyc "pobrano i zweryfikowano,
  // gotowe do zastosowania przy nastepnym starcie", NIE "nowa wersja juz
  // dziala" (to ostatnie nie jest juz nawet obserwowalne z tej karty - stosowanie
  // dzieje sie przy NASTEPNYM uruchomieniu Scyzoryka, poza cyklem zycia tej
  // strony).
  const PHASE_DOWNLOAD_MAX = 90;   // pobieranie: 0-90%, proporcjonalnie do realnego postepu
  const PHASE_VERIFYING = 95;      // suma kontrolna sprawdzana, kopiowanie launchera
  const PHASE_DONE = 100;          // pobrano + zweryfikowano - znacznik pending-update.json zapisany

  // Po kliknieciu "Pobierz aktualizacje" serwer odpowiada szybko (202) i sam
  // kontynuuje w tle - postep sledzimy przez osobne, czeste odpytywanie
  // /api/update/status, az backend osiagnie stan koncowy ("ready-for-restart"
  // albo "error"). W odroznieniu od dawnej wersji, polaczenie z serwerem NIGDY
  // nie ma tu padac - Node nie jest restartowany w tym kroku - wiec chwilowy
  // blad sieci (fetch) jest tolerowany i po prostu probujemy ponownie przy
  // kolejnym tyknieciu, zamiast interpretowac go jako "serwer sie zamyka".
  // Bez limitu czasu: do 2026-12-30 po 5 minutach pojawial sie blad "trwa zbyt
  // dlugo", choc 700 MB na zwyklym laczu pobiera sie dluzej i backend dalej
  // spokojnie pobieral. O prawdziwym zerwaniu polaczenia mowi stan "error".
  async function pollUntilReadyOrError(expectedVersion) {
    for (;;) {
      await sleep(PROGRESS_POLL_MS);
      let status;
      try {
        status = await fetchStatus();
      } catch (_) {
        continue;
      }
      lastStatus = status;
      renderButtonFromStatus(status);
      if (status.state === 'downloading') {
        const downloadPercent = status.percent == null ? 0 : status.percent;
        const size = status.totalBytes ? ` ${fmtMb(status.downloadedBytes)} z ${fmtMb(status.totalBytes)}` : '';
        setProgress(`Pobieram aktualizację…${size}. Możesz w tym czasie normalnie pracować.`, Math.round((downloadPercent / 100) * PHASE_DOWNLOAD_MAX));
      } else if (status.state === 'ready') {
        setProgress('Sprawdzanie pobranego pliku…', PHASE_VERIFYING);
      } else if (status.state === 'ready-for-restart') {
        installStarted = false;
        showReadyForRestartMessage();
        return;
      } else if (status.state === 'error') {
        showError(friendlyUpdateError(status.error));
        resetInstallControls();
        return;
      } else {
        // Nieoczekiwany stan (np. instalacja zostala anulowana/nadpisana z
        // innej karty) - traktujemy jak blad zamiast czekac w nieskonczonosc.
        showError('Aktualizacja nie powiodła się.');
        resetInstallControls();
        return;
      }
    }
  }

  installBtn.addEventListener('click', async () => {
    if (installStarted) return; // odpytywanie juz trwa
    if (installBtn.dataset.action === 'apply') { applyDownloadedUpdate(); return; }
    installStarted = true;
    installBtn.disabled = true;
    installBtn.setAttribute('aria-disabled', 'true');
    hide(errorBox);
    setProgress('Przygotowywanie aktualizacji…', 0);
    // Zapamietujemy TERAZ, do jakiej wersji dazymy - status.latestVersion moze
    // sie zmienic (albo zniknac) do czasu zakonczenia pobierania.
    const expectedVersion = lastStatus ? lastStatus.latestVersion : null;
    try {
      const res = await fetch('/api/update/install', { method: 'POST', headers: HEADERS });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.message || 'Nie udało się rozpocząć aktualizacji.');
      await pollUntilReadyOrError(expectedVersion);
    } catch (err) {
      showError(err.message || 'Nie udało się zainstalować aktualizacji.');
      resetInstallControls();
    }
  });

  refreshFromStatus();
  setInterval(refreshFromStatus, STATUS_POLL_MS);

  // Jesli poprzednie uruchomienie Scyzoryka bylo NIEUDANA aktualizacja,
  // pokazujemy to od razu po wczytaniu strony, bez czekania na klik. Tylko
  // gdy uzytkownik jeszcze tego NIE potwierdzil (audyt rozdz. 4, P2) - bez
  // tego warunku okno wyskakiwalo ponownie przy kazdym kolejnym powrocie do
  // panelu, nawet po zamknieciu.
  fetchStatus().then(status => {
    if (status && status.lastResult && status.lastResult.ok === false && !status.lastResultAcknowledged) {
      pendingResultAcknowledge = true;
      renderModalData(status);
      showError(`Działa poprzednia wersja${status.currentVersion ? ` (v${status.currentVersion})` : ''} - Scyzoryk został bezpiecznie uruchomiony ponownie. Możesz spróbować zaktualizować jeszcze raz; szczegóły zapisano w dzienniku aktualizacji.`);
      openModal();
    }
  }).catch(() => {});
})();
