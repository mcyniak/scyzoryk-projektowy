// Scyzoryk - wspolny przelacznik trybu ciemnego (dodany 2026-08-17).
// Serwowany pod /shared/theme.js przez kazdy modul (ten sam mechanizm co
// tokens.css/components.css/icons.svg - patrz docs/UI-DESIGN-SYSTEM.md).
// Ten plik NIE jest kopiowany do apps/<nazwa>/public - kazde HTML linkuje go
// wprost, zeby jedna zmiana byla widoczna wszedzie.
//
// Musi byc zaladowany jako zwykly, blokujacy <script> W <head> (bez defer/
// async), PRZED pierwszym malowaniem strony - inaczej uzytkownik widziclby
// bialy blysk (FOUC) zanim JS zdazylby przelaczyc na ciemny motyw. Dlatego
// czesc "ustaw atrybut" wykonuje sie natychmiast przy parsowaniu, a
// podpiecie przycisku czeka na DOMContentLoaded (przycisk jeszcze nie
// istnieje w <head>).
(function () {
  const STORAGE_KEY = "scyzorykTheme";

  // Przeglad 2026-09-29: kazde narzedzie dziala na WLASNYM porcie, a
  // localStorage jest osobny dla kazdego portu - tryb ciemny wlaczony w
  // panelu nie obowiazywal w zadnym narzedziu. Ciasteczko nie zalezy od portu
  // (ten sam host), wiec jeden wybor dziala wszedzie; localStorage zostaje
  // jako zapas (np. gdy ciasteczka sa zablokowane).
  function readCookieTheme() {
    try {
      const m = document.cookie.match(/(?:^|;\s*)scyzorykTheme=(dark|light)/);
      return m ? m[1] : null;
    } catch { return null; }
  }

  function getStoredTheme() {
    const fromCookie = readCookieTheme();
    if (fromCookie) return fromCookie;
    try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
  }

  function storeTheme(theme) {
    try { document.cookie = `${STORAGE_KEY}=${theme}; path=/; max-age=31536000; SameSite=Lax`; } catch { /* ignore */ }
    try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* prywatna karta itp. */ }
  }

  function applyTheme(theme) {
    if (theme === "dark" || theme === "light") {
      document.documentElement.setAttribute("data-theme", theme);
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }

  // Natychmiast, zanim przegladarka namaluje strone.
  applyTheme(getStoredTheme());

  function currentEffectiveTheme() {
    const stored = getStoredTheme();
    if (stored === "dark" || stored === "light") return stored;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function updateToggleIcon(btn) {
    const isDark = currentEffectiveTheme() === "dark";
    const icon = btn.querySelector("use");
    if (icon) icon.setAttribute("href", isDark ? "/shared/icons.svg#i-sun" : "/shared/icons.svg#i-moon");
    btn.setAttribute("aria-label", isDark ? "Przełącz na jasny motyw" : "Przełącz na ciemny motyw");
    btn.setAttribute("title", isDark ? "Jasny motyw" : "Ciemny motyw");
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-theme-toggle]").forEach(btn => {
      updateToggleIcon(btn);
      btn.addEventListener("click", () => {
        const next = currentEffectiveTheme() === "dark" ? "light" : "dark";
        storeTheme(next);
        applyTheme(next);
        document.querySelectorAll("[data-theme-toggle]").forEach(updateToggleIcon);
      });
    });
  });
})();

// Wspolne drobiazgi UI dla wszystkich narzedzi (przeglad 2026-09-29) - ten
// plik i tak jest ladowany na kazdej stronie, wiec nie trzeba dopisywac
// nowego <script> w 30 plikach HTML.
(function () {
  function plural(n, one, few, many) {
    const abs = Math.abs(Number(n) || 0);
    const mod10 = abs % 10, mod100 = abs % 100;
    const word = abs === 1 ? one : (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many);
    return `${n} ${word}`;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Techniczne/angielskie bledy -> polski komunikat z podpowiedzia, co zrobic.
  const RULES = [
    [/failed to fetch|networkerror|load failed|econnrefused|econnreset|socket hang up/i, 'Brak połączenia z narzędziem. Sprawdź, czy Scyzoryk działa (panel główny), i spróbuj ponownie.'],
    [/ebusy|resource busy or locked/i, 'Plik jest otwarty w innym programie (np. Excel, Acrobat). Zamknij go i spróbuj ponownie.'],
    [/eperm|eacces|operation not permitted|permission denied/i, 'Brak uprawnień do pliku lub folderu albo plik jest otwarty w innym programie. Zamknij go albo sprawdź uprawnienia.'],
    [/enoent|no such file or directory/i, 'Nie znaleziono pliku lub folderu - sprawdź ścieżkę (dysk sieciowy może być niepodłączony).'],
    [/enospc|no space left/i, 'Brak miejsca na dysku.'],
    [/enametoolong|name too long/i, 'Ścieżka lub nazwa pliku jest za długa - skróć nazwę folderu.'],
    [/too many files/i, 'Za dużo plików naraz - wybierz mniej plików.'],
    [/file too large/i, 'Plik jest za duży.'],
    [/unexpected end of json|unexpected token .* in json|is not valid json/i, 'Narzędzie zwróciło nieoczekiwaną odpowiedź (mogło się właśnie restartować). Spróbuj ponownie za chwilę.'],
  ];
  function friendlyError(error) {
    const raw = String((error && error.message) || error || '').trim();
    if (!raw) return 'Wystąpił nieoczekiwany błąd. Spróbuj ponownie.';
    for (const [re, text] of RULES) if (re.test(raw)) return text;
    return raw;
  }

  window.ScyzorykUI = { plural, escapeHtml, friendlyError };

  // Upuszczenie pliku POZA strefa upuszczania powodowalo, ze przegladarka
  // otwierala ten plik zamiast narzedzia (utrata calej pracy na stronie).
  // Strefy upuszczania same wywoluja preventDefault - tu lapiemy tylko
  // reszte strony. Natywne <input type=file> zostawiamy w spokoju.
  function isFileInput(target) {
    return target && target.tagName === 'INPUT' && String(target.type).toLowerCase() === 'file';
  }
  function hasFiles(e) {
    return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  }
  window.addEventListener('dragover', e => {
    if (!e.defaultPrevented && hasFiles(e) && !isFileInput(e.target)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
  });
  window.addEventListener('drop', e => {
    if (!e.defaultPrevented && hasFiles(e) && !isFileInput(e.target)) e.preventDefault();
  });
})();

// Jednolite pole pliku (2026-12-30). Kazdy modul mial inne: natywny przycisk
// "Wybierz plik", ramka przerywana, zwykle pole tekstowe... Zamiast przerabiac
// 14 stron, kazdy zwykly <input type=file> dostaje ten sam wyglad i zachowanie
// tutaj. Prawdziwy input zostaje w DOM (przezroczysty, na wierzchu ramki) -
// kod narzedzi dalej czyta input.files i slucha 'change' bez zadnych zmian.
// Pomijane: inputy z atrybutem hidden, z data-native-file oraz lezace w
// .dropzone (tam modul ma wlasna obsluge upuszczania).
(function () {
  const plural = (...args) => window.ScyzorykUI.plural(...args);

  function extensions(input) {
    return String(input.accept || '').split(',').map(x => x.trim().toLowerCase()).filter(x => x.startsWith('.'));
  }

  function formatSize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / 1024 / 1024).toLocaleString('pl-PL', { maximumFractionDigits: 1 })} MB`;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `/shared/icons.svg#${name}`);
    svg.appendChild(use);
    return svg;
  }

  function enhanceFileInput(input) {
    if (input.dataset.filePicker || input.hidden || input.hasAttribute('data-native-file') || input.closest('.dropzone')) return;
    input.dataset.filePicker = '1';
    const isFolder = input.hasAttribute('webkitdirectory');
    const box = document.createElement('span');
    box.className = 'file-picker';
    const text = document.createElement('span');
    text.className = 'file-picker-text';
    const title = document.createElement('strong');
    const note = document.createElement('small');
    const action = document.createElement('span');
    action.className = 'file-picker-action';
    action.setAttribute('aria-hidden', 'true');
    text.append(title, note);
    input.replaceWith(box);
    const mark = icon('i-upload-cloud');
    box.append(input, mark, text, action);

    function refresh() {
      const files = Array.from(input.files || []);
      box.classList.toggle('has-file', files.length > 0);
      box.classList.remove('is-rejected');
      mark.firstChild.setAttribute('href', `/shared/icons.svg#${files.length ? 'i-check-circle' : (isFolder ? 'i-folder' : 'i-upload-cloud')}`);
      action.textContent = files.length ? 'Zmień' : 'Wybierz';
      if (!files.length) {
        title.textContent = isFolder ? 'Wybierz folder' : (input.multiple ? 'Wybierz pliki albo przeciągnij je tutaj' : 'Wybierz plik albo przeciągnij go tutaj');
        note.textContent = extensions(input).join(', ');
      } else if (isFolder) {
        title.textContent = (files[0].webkitRelativePath || '').split('/')[0] || 'Wybrany folder';
        note.textContent = plural(files.length, 'plik', 'pliki', 'plików');
      } else if (files.length === 1) {
        title.textContent = files[0].name;
        note.textContent = formatSize(files[0].size);
      } else {
        title.textContent = plural(files.length, 'plik', 'pliki', 'plików');
        note.textContent = files.map(f => f.name).join(', ');
      }
      box.title = files.length && !isFolder ? files.map(f => f.name).join('\n') : '';
    }

    function reject(message) {
      box.classList.add('is-rejected');
      note.textContent = message;
    }

    input.addEventListener('change', refresh);
    // Kod narzedzi potrafi wyczyscic pole przez input.value = '' - to nie
    // wywoluje 'change', wiec bez tego nazwa starego pliku zostalaby na ekranie.
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() { return native.get.call(input); },
      set(v) { native.set.call(input, v); refresh(); }
    });
    input.form?.addEventListener('reset', () => setTimeout(refresh));

    // Upuszczanie obsluguje natywnie sam input (lezy na wierzchu) - tu tylko
    // podswietlenie i odrzucenie plikow, ktorych pole i tak nie przyjmie
    // (przegladarka NIE sprawdza `accept` przy upuszczaniu). Skrot .gsheet
    // przepuszczamy: narzedzia maja dla niego wlasny, dokladny komunikat.
    ['dragenter', 'dragover'].forEach(n => input.addEventListener(n, () => box.classList.add('is-dragover')));
    ['dragleave', 'dragend', 'drop'].forEach(n => input.addEventListener(n, () => box.classList.remove('is-dragover')));
    input.addEventListener('drop', e => {
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length || isFolder) return;
      const allowed = extensions(input);
      if (allowed.length && files.some(f => !allowed.concat('.gsheet').some(ext => f.name.toLowerCase().endsWith(ext)))) {
        e.preventDefault();
        reject(`To pole przyjmuje tylko: ${allowed.join(', ')}`);
      } else if (!input.multiple && files.length > 1) {
        e.preventDefault();
        reject('Upuść tutaj tylko jeden plik.');
      }
    });
    refresh();
  }

  // Ostatnio uzyte sciezki: ten sam folder inwestycji wpisuje sie kolejno w
  // kilku narzedziach. Ciasteczko (jak motyw wyzej) jest wspolne dla portow,
  // localStorage nie. Podpowiedzi pokazuje natywna <datalist>. Pole z
  // data-no-path-history jest pomijane (Nazywarka skanow: decyzja z planu, ze
  // sciezka skanera nie jest zapamietywana).
  const PATH_LIMIT = 6;
  const PATH_COOKIE_MAX = 1800;
  const ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;
  const pathInputs = () => Array.from(document.querySelectorAll('.path-row input, input[data-path-history]'))
    .filter(i => i.type === 'text' && !i.hasAttribute('data-no-path-history'));
  const cookieName = input => (input.dataset.pathKind === 'file' ? 'scyzorykFiles' : 'scyzorykFolders');

  function readPaths(name) {
    try {
      const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
      const list = m ? JSON.parse(decodeURIComponent(m[1])) : [];
      return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
    } catch { return []; }
  }

  function rememberPath(name, value) {
    const path = value.trim().replace(/^"|"$/g, '');
    if (!ABSOLUTE_PATH.test(path)) return;
    let list = [path, ...readPaths(name).filter(x => x.toLowerCase() !== path.toLowerCase())].slice(0, PATH_LIMIT);
    while (list.length > 1 && encodeURIComponent(JSON.stringify(list)).length > PATH_COOKIE_MAX) list = list.slice(0, -1);
    try { document.cookie = `${name}=${encodeURIComponent(JSON.stringify(list))}; path=/; max-age=31536000; SameSite=Lax`; } catch { /* bez podpowiedzi */ }
  }

  function fillSuggestions(input) {
    const name = cookieName(input);
    const paths = readPaths(name);
    if (!paths.length) return;
    let list = document.getElementById(`${name}List`);
    if (!list) {
      list = document.createElement('datalist');
      list.id = `${name}List`;
      document.body.appendChild(list);
    }
    list.replaceChildren(...paths.map(p => Object.assign(document.createElement('option'), { value: p })));
    input.setAttribute('list', list.id);
  }

  function rememberFromPage(e) {
    const button = e.target.closest?.('button');
    if (!button || button.closest('.path-row, .modal-overlay')) return;
    pathInputs().forEach(i => { if (i.value) rememberPath(cookieName(i), i.value); });
  }

  function init(root) {
    root.querySelectorAll?.('input[type="file"]').forEach(enhanceFileInput);
  }

  document.addEventListener('DOMContentLoaded', () => {
    init(document);
    // Czesc modulow (Pipeline, Pieczatki) dorysowuje pola pliku dopiero po
    // wyborze opcji.
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) if (node.nodeType === 1) {
        if (node.matches('input[type="file"]')) enhanceFileInput(node);
        else init(node);
      }
    }).observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', e => { if (e.target.matches?.('input') && pathInputs().includes(e.target)) fillSuggestions(e.target); });
    document.addEventListener('click', rememberFromPage, true);
  });
})();
