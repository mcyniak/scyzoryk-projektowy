const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Znajduje kazdy .html w repo (poza node_modules/output/uploads/itd, ten sam
// wzorzec pomijania co scripts/check-project.js) zawierajacy przycisk
// data-theme-toggle - wspolny przelacznik motywu serwowany przez
// shared-styles/theme.js (patrz komentarz w tym pliku).
const SKIP_DIRS = new Set(['node_modules', 'uploads', 'output', 'tmp', 'data', 'logs', '.git', 'bin', 'obj']);

function findHtmlFilesWithThemeToggle(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      findHtmlFilesWithThemeToggle(path.join(dir, entry.name), results);
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      const filePath = path.join(dir, entry.name);
      const content = fs.readFileSync(filePath, 'utf8');
      if (content.includes('data-theme-toggle')) results.push(filePath);
    }
  }
  return results;
}

// Audyt 2026-08-20: przycisk przelacznika motywu mial WYLACZNIE dynamicznie
// (JS, dopiero po DOMContentLoaded) ustawiany aria-label - w statycznym
// zrodle HTML/przy wylaczonym JS byl anonimowym "button" bez dostepnej nazwy
// dla czytnika ekranu. Naprawa: staly aria-label wprost w markupie (theme.js
// i tak go pozniej nadpisuje precyzyjniejszym "Przelacz na jasny/ciemny
// motyw" - patrz shared-styles/theme.js#updateToggleIcon), wiec zachowanie
// dla widzacego uzytkownika sie nie zmienia, a nazwa dostepna jest zawsze
// obecna od pierwszego renderu.
test('kazdy przycisk data-theme-toggle w repo ma staly aria-label w HTML (nie tylko dynamicznie z JS)', () => {
  const files = findHtmlFilesWithThemeToggle(ROOT);
  assert.ok(files.length > 5, `oczekiwano wielu plikow HTML z przelacznikiem motywu, znaleziono ${files.length} - sprawdz czy skanowanie dziala`);
  const bezAriaLabel = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    // Wyciagnij kazdy tag <button ...data-theme-toggle...> i sprawdz aria-label W TYM SAMYM tagu.
    const buttonTagPattern = /<button\b[^>]*data-theme-toggle[^>]*>/g;
    const matches = content.match(buttonTagPattern) || [];
    for (const tag of matches) {
      if (!/aria-label=/.test(tag)) bezAriaLabel.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(bezAriaLabel, [], `pliki z przyciskiem data-theme-toggle bez statycznego aria-label: ${bezAriaLabel.join(', ')}`);
});

// =====================================================================
// Standard UI aplikacji (2026-08-28, "standaryzacja wszystkich apek"):
// kazda apka w apps/ ma identyczna strukture strony glownej i Pomocy.
// Test wymusza standard, zeby kolejne apki nie odjezdzaly stylistycznie.
// =====================================================================
const APPS_DIR = path.join(ROOT, 'apps');

function readText(p) { return fs.readFileSync(p, 'utf8'); }

test('standard UI: kazda apka - index.html z shared CSS, headerem (Pomoc -> pomoc.html, Panel glowny), zwartym wstepem (tool-intro/h1/lead)', () => {
  const apps = fs.readdirSync(APPS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  assert.ok(apps.length >= 10, `oczekiwano co najmniej 10 apek, znaleziono ${apps.length}`);
  const problems = [];
  for (const app of apps) {
    const pub = path.join(APPS_DIR, app, 'public');
    const idx = path.join(pub, 'index.html');
    if (!fs.existsSync(idx)) { problems.push(`${app}: brak public/index.html`); continue; }
    const c = readText(idx);
    for (const needle of [
      '/shared/tokens.css',
      '/shared/components.css',
      'href="app.css"',
      '/shared/theme.js',
      'href="pomoc.html"',
      'data-main-link',
      'data-theme-toggle',
      'class="tool-intro"',
      '<h1',
      'class="lead"'
    ]) {
      if (!c.includes(needle)) problems.push(`${app}: index.html brak "${needle}"`);
    }
    // 2026-12-30: dwie duze karty "hero" spychaly formularz pod krawedz ekranu.
    for (const old of ['class="kicker"', 'class="hero"', 'pill-list']) {
      if (c.includes(old)) problems.push(`${app}: index.html ma stary, duzy naglowek (${old})`);
    }
    const pomoc = path.join(pub, 'pomoc.html');
    if (!fs.existsSync(pomoc)) { problems.push(`${app}: brak public/pomoc.html`); continue; }
    const p = readText(pomoc);
    for (const needle of ['/shared/help.css', 'help-tagline', 'Krok po kroku', 'help-callout', 'href="index.html"']) {
      if (!p.includes(needle)) problems.push(`${app}: pomoc.html brak "${needle}"`);
    }
  }
  assert.deepEqual(problems, [], `apki odstajace od standardu:\n${problems.join('\n')}`);
});

test('standard UI: zero legacy CSS (base.css/styles.css) i zero martwych stron (folder.html/folder.js) w public apek', () => {
  const bad = [];
  for (const app of fs.readdirSync(APPS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
    const pub = path.join(APPS_DIR, app, 'public');
    if (!fs.existsSync(pub)) continue;
    for (const f of fs.readdirSync(pub)) {
      if (/^(base|styles)\.css$/i.test(f) || /^folder\.(html|js)$/i.test(f)) bad.push(`${app}/public/${f}`);
    }
  }
  assert.deepEqual(bad, [], `zbedne pliki w public apek: ${bad.join(', ')}`);
});

// Dlugie objasnienia naleza do pomoc.html, nie do strony glownej - na stronie
// tylko krotki hint (max 150 znakow) + wskazanie "szczegoly w Pomocy"
// (decyzja wlasciciela 2026-08-28: strony main byly gestymi scianami tekstu).
const MAX_INDEX_HINT_LEN = 150;
const HINT_CLASSES = /class="(?:field-help|panel-desc|hint|dz-hint)"/g;

test('standard UI: zaden tekst podpowiedzi (field-help/panel-desc/hint) na stronie glownej apki nie przekracza 150 znakow - dlugie opisy zyja w pomoc.html', () => {
  const tooLong = [];
  for (const app of fs.readdirSync(APPS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
    const idx = path.join(APPS_DIR, app, 'public', 'index.html');
    if (!fs.existsSync(idx)) continue;
    const c = readText(idx);
    for (const m of c.matchAll(/class="(?:field-help|panel-desc|hint|dz-hint)"[^>]*>([\s\S]*?)<\//g)) {
      const text = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (text.length > MAX_INDEX_HINT_LEN) {
        tooLong.push(`${app}: ${text.length} zn. - "${text.slice(0, 80)}..."`);
      }
    }
  }
  assert.deepEqual(tooLong, [], `podpowiedzi przekraczajace ${MAX_INDEX_HINT_LEN} znakow (przenies do pomoc.html):\n${tooLong.join('\n')}`);
});

// 2026-12-30: w Pieczatkach PDF pole #pdfs mialo `required`, a app.js czysci je
// zaraz po wyborze plikow (value = ''), wiec przegladarka po cichu blokowala
// KAZDE wyslanie formularza ("invalid form control is not focusable") - narzedzie
// nie dzialalo w ogole. Regula .primary { background: surface } robila dodatkowo
// z przycisku bialy napis na bialym tle.
test('Pieczatki: pole PDF czyszczone przez JS nie jest required, a przycisk wysylania ma tlo przycisku', () => {
  const pub = path.join(APPS_DIR, 'pieczatki-pdf', 'public');
  const input = readText(path.join(pub, 'index.html')).match(/<input id="pdfs"[^>]*>/)[0];
  assert.match(readText(path.join(pub, 'app.js')), /pdfInput\.value = ''/);
  assert.doesNotMatch(input, /\brequired\b/);
  assert.doesNotMatch(readText(path.join(pub, 'app.css')), /^\.(?:primary|btn-primary)\s*\{[^}]*background/m);
});

test('kazda ikona uzyta w HTML istnieje w shared-styles/icons.svg (i plik jest poprawny)', () => {
  const sprite = readText(path.join(ROOT, 'shared-styles', 'icons.svg'));
  const withoutComments = sprite.replace(/<!--[\s\S]*?-->/g, '');
  const known = new Set([...withoutComments.matchAll(/<symbol id="(i-[\w-]+)"/g)].map(m => m[1]));
  const missing = [];
  for (const file of findHtmlFilesWithThemeToggle(ROOT)) {
    for (const m of readText(file).matchAll(/icons\.svg#(i-[\w-]+)/g)) if (!known.has(m[1])) missing.push(`${path.relative(ROOT, file)}: ${m[1]}`);
  }
  assert.deepEqual(missing, []);
});

test('panel pokazuje kazda aplikacje z apps/ dokladnie raz', () => {
  const panel = readText(path.join(ROOT, 'public', 'index.html'));
  const shown = [...panel.matchAll(/data-app="([\w-]+)"/g)].map(m => m[1]).sort();
  const apps = fs.readdirSync(APPS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
  assert.deepEqual(shown, apps);
});

test('Nazywarka skanow: sciezka skanera jest wylaczona z podpowiedzi ostatnich folderow', () => {
  assert.match(readText(path.join(APPS_DIR, 'nazywarka-skanow', 'public', 'index.html')), /id="folderPathInput"[^>]*data-no-path-history/);
  assert.match(readText(path.join(ROOT, 'shared-styles', 'theme.js')), /data-no-path-history/);
});

test('Wnioski: tryb folderu WM ma przycisk Przegladaj i endpoint /api/browse-folder', () => {
  assert.match(readText(path.join(APPS_DIR, 'wnioski-powykonawcze', 'public', 'index.html')), /id="browseFolderBtn"/);
  assert.match(readText(path.join(APPS_DIR, 'wnioski-powykonawcze', 'server.js')), /app\.get\('\/api\/browse-folder'/);
});

// 2026-12-30: "uzytkownik po wejsciu jest zagubiony" - kazde narzedzie ma mowic, co
// przygotowac i co sie dostanie, a odnosniki kolejnosci pracy maja prowadzic do kart.
test('panel: kazda karta ma "Przygotuj" i "Dostaniesz", menu i kroki wskazuja istniejace widoki i narzedzia', () => {
  const panel = readText(path.join(ROOT, 'public', 'index.html'));
  const cards = panel.split('<article class="tool-card"').slice(1).map(part => part.split('</article>')[0]);
  for (const card of cards) {
    assert.match(card, /<dt>Przygotuj<\/dt><dd>[^<]+<\/dd>/, card.slice(0, 60));
    assert.match(card, /<dt>Dostaniesz<\/dt><dd>[^<]+<\/dd>/, card.slice(0, 60));
  }
  const apps = new Set([...panel.matchAll(/data-app="([\w-]+)"/g)].map(m => m[1]));
  const opened = new Set([...panel.matchAll(/data-open="([\w-]+)"/g)].map(m => m[1]));
  assert.deepEqual([...opened].filter(slug => !apps.has(slug)), []);
  assert.deepEqual([...apps].filter(slug => !opened.has(slug)), [], 'narzedzie nieobecne na stronie startowej');
  const views = new Set([...panel.matchAll(/data-view="([\w-]+)"/g)].map(m => m[1]));
  assert.deepEqual([...panel.matchAll(/data-view-link="([\w-]+)"/g)].map(m => m[1]).sort(), [...views].sort());
  const guide = fs.readdirSync(path.join(ROOT, 'public', 'instrukcja-sections')).map(f => readText(path.join(ROOT, 'public', 'instrukcja-sections', f))).join('');
  for (const m of panel.matchAll(/href="\/instrukcja\.html#([\w-]+)"/g)) assert.ok(guide.includes(`id="${m[1]}"`), `instrukcja nie ma sekcji ${m[1]}`);
});
