const cards = new Map([...document.querySelectorAll('.tool-card')].map(card => [card.dataset.app, card]));
function fmtTime(ts) {
  if (!ts) return 'brak';
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? 'brak' : date.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
}
// Przeglad 2026-09-29: zamiast technicznego "proces martwy • 2 ms" na kazdej
// karcie - tylko to, co uzytkownik moze zrozumiec i z czym cos zrobic.
function appMeta(app) {
  const bits = [];
  if (app.child?.problem && !app.running) bits.push(app.child.problem);
  else if (!app.running && app.child?.lastExit && app.child.lastExit.code) bits.push(`Narzędzie samo się wyłączyło o ${fmtTime(app.child.lastExit.at)}.`);
  if (app.running && app.queue && (app.queue.queued || app.queue.active)) {
    const waiting = Number(app.queue.queued || 0);
    bits.push(app.queue.active ? `pracuje${waiting ? `, w kolejce: ${waiting}` : ''}` : `w kolejce: ${waiting}`);
  }
  return bits.join(' • ');
}
// Status pokazujemy tylko wtedy, gdy cos mowi. "Kliknij Otworz, aby uruchomic"
// na 14 kartach naraz bylo szumem, w ktorym ginela prawdziwa awaria.
function setBadge(card, text, kind) {
  const badge = card.querySelector('.badge');
  if (!badge) return;
  badge.textContent = text || '';
  badge.hidden = !text;
  for (const name of ['online', 'busy', 'failed']) badge.classList.toggle(name, name === kind);
  // Odnosniki do tego samego narzedzia na stronie startowej - bez wlasnej plakietki,
  // wiec chociaz stan "otwieram" musi byc na nich widoczny.
  document.querySelectorAll(`[data-open="${card.dataset.app}"]`).forEach(link => link.classList.toggle('is-opening', kind === 'busy'));
}
function setText(selector, value) {
  const el = document.querySelector(selector);
  if (el) el.textContent = value;
}
async function refreshStatus() {
  try {
    const response = await fetch('/api/apps', { cache: 'no-store' });
    const data = await response.json();
    const apps = data.apps || [];
    if (data.version) setText('#panelVersionLabel', `v${data.version}`);
    for (const app of apps) {
      const card = cards.get(app.slug);
      if (!card) continue;
      const link = card.querySelector('a.button-link');
      const meta = card.querySelector('.card-meta');
      if (app.url) document.querySelectorAll(`[data-open="${app.slug}"]`).forEach(el => { el.href = app.url; });
      if (link && app.url) link.href = app.url;
      // Trwa klikniecie "otworz" - openTool() sam prowadzi status tej karty.
      if (starting.has(app.slug)) continue;
      // Audyt zuzycia RAM 2026-08-21 (lazy-start): "nieuruchomiona" jest
      // DOMYSLNYM stanem kazdego narzedzia, dopoki ktos go nie otworzy - to nie
      // usterka, wiec taka karta nie ma zadnego statusu.
      const crashed = Boolean(!app.running && app.child?.lastExit?.code);
      const failed = Boolean(app.child?.circuitOpen || crashed || (!app.running && app.child?.problem));
      card.classList.toggle('warn', failed);
      if (app.running) setBadge(card, 'działa', 'online');
      else if (failed) setBadge(card, app.child?.circuitOpen ? 'nie uruchamia się' : 'zatrzymane', 'failed');
      else if (app.processAlive) setBadge(card, 'uruchamia się', 'busy');
      else setBadge(card, '');
      if (meta) meta.textContent = appMeta(app);
    }
  } catch (error) {
    // Panel nie odpowiada (np. Scyzoryk zostal zamkniety w zasobniku).
    for (const card of cards.values()) setBadge(card, 'niedostępne', 'failed');
  }
}
// Lazy-start (audyt zuzycia RAM 2026-08-21): "Otworz" juz nie jest zwyklym
// linkiem do procesu, ktory i tak juz dziala - najpierw prosi panel o start
// (jesli trzeba), krotko odpytuje /api/apps az narzedzie odpowie na
// /api/health, i dopiero wtedy nawiguje. Bez tego pierwsze klikniecie w
// nigdy-nieotwarte narzedzie ladowaloby pusta karte przegladarki ("nie mozna
// polaczyc"), bo proces jeszcze by nie zdazyl wstac.
const starting = new Set();
async function openTool(event) {
  const link = event.currentTarget;
  const card = link.dataset.open ? cards.get(link.dataset.open) : link.closest('.tool-card');
  const slug = card?.dataset.app;
  const url = link.href;
  if (!slug || !url) return;
  // Ctrl/Shift/srodkowy przycisk = otworz w nowej karcie (jak zwykly link).
  rememberTool(slug);
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1) {
    fetch(`/api/apps/${encodeURIComponent(slug)}/start`, { method: 'POST', headers: { 'X-Scyzoryk-Request': '1' } }).catch(() => {});
    return;
  }
  event.preventDefault();
  if (starting.has(slug)) return;
  starting.add(slug);

  const meta = card.querySelector('.card-meta');
  const startedAt = Date.now();
  // Sekundy dopiero, gdy start naprawde trwa - zwykle narzedzie wstaje w 1-2 s.
  const tick = () => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    setBadge(card, seconds > 2 ? `otwieram… ${seconds} s` : 'otwieram…', 'busy');
  };
  const fail = message => {
    setBadge(card, 'nie udało się otworzyć', 'failed');
    card.classList.add('warn');
    if (meta) meta.textContent = message;
    // Klikniete na stronie startowej: przyczyna jest opisana na karcie narzedzia.
    if (link.dataset.open) location.hash = card.closest('.view').id;
  };
  card.classList.remove('warn');
  if (meta) meta.textContent = '';
  tick();
  const ticker = setInterval(tick, 1000);
  try {
    const startRes = await fetch(`/api/apps/${encodeURIComponent(slug)}/start`, { method: 'POST', headers: { 'X-Scyzoryk-Request': '1' } });
    if (!startRes.ok) {
      const data = await startRes.json().catch(() => ({}));
      throw new Error(data.message || 'Nie udało się uruchomić narzędzia.');
    }
    const deadline = Date.now() + 30000;
    let lastApp = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch('/api/apps', { cache: 'no-store' });
        const data = await res.json();
        lastApp = data.apps?.find(a => a.slug === slug) || null;
        if (lastApp?.running) { window.location.href = url; return; }
        // Proces padl i ma znany powod (np. zajety port) - nie czekamy 30 s.
        if (lastApp?.child?.problem && !lastApp.processAlive) break;
      } catch (_) { /* przejsciowy blad sieci - kolejna proba za chwile */ }
      await new Promise(resolve => setTimeout(resolve, 700));
    }
    fail(lastApp?.child?.problem || 'Narzędzie nie odpowiedziało w ciągu 30 s. Spróbuj ponownie; jeśli to się powtarza, uruchom ponownie Scyzoryka.');
  } catch (error) {
    fail(error.message === 'Failed to fetch' ? 'Brak połączenia z panelem Scyzoryka.' : error.message);
  } finally {
    clearInterval(ticker);
    starting.delete(slug);
  }
}
for (const card of cards.values()) {
  card.querySelector('a.button-link')?.addEventListener('click', openTool);
}
document.querySelectorAll('[data-open]').forEach(link => link.addEventListener('click', openTool));
// Powrot przyciskiem "Wstecz" przywraca strone z pamieci przegladarki razem ze
// starym "otwieram…" - zdejmujemy go i pokazujemy aktualny stan.
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  starting.clear();
  renderRecentTools();
  refreshStatus();
});

// Ostatnio uzywane narzedzia - zwykle wraca sie do tych samych 3-4. Tylko w tej
// przegladarce; bez historii caly wiersz jest ukryty.
const RECENT_KEY = 'scyzorykRecentTools';
function readRecentTools() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter(slug => cards.has(slug)) : [];
  } catch { return []; }
}
function rememberTool(slug) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([slug, ...readRecentTools().filter(s => s !== slug)].slice(0, 4))); } catch { /* prywatne okno */ }
}
function renderRecentTools() {
  const box = document.getElementById('recentTools');
  if (!box) return;
  box.querySelectorAll('button').forEach(button => button.remove());
  const recent = readRecentTools();
  for (const slug of recent) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = cards.get(slug).querySelector('h3').textContent;
    button.addEventListener('click', () => cards.get(slug).querySelector('a.button-link').click());
    box.appendChild(button);
  }
  box.hidden = recent.length === 0;
}
renderRecentTools();

// #refreshBtn nie istnieje w HTML - odswiezanie jest tylko automatyczne.
refreshStatus();
// Audyt zuzycia RAM/CPU 2026-08-21: 10s bylo czesciej niz potrzeba dla
// samego "czy apka zyje" (status apek nie zmienia sie co kilka sekund w
// normalnej pracy), a odpytywanie calkiem staje, gdy karta panelu jest
// niewidoczna (uzytkownik pracuje w innej apce/karcie) - zero sensu w
// odpytywaniu w tle.
let statusPollTimer = setInterval(refreshStatus, 20000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearInterval(statusPollTimer);
  } else {
    refreshStatus();
    statusPollTimer = setInterval(refreshStatus, 20000);
  }
});

// Widoki panelu: strona startowa (kolejnosc pracy) i po jednym na rodzaj narzedzi.
// Widok siedzi w adresie (#druk), wiec dziala "Wstecz" i zakladki przegladarki.
// Wyszukiwarka przeszukuje wszystkie karty naraz, niezaleznie od widoku: nazwe,
// opis, "Przygotuj/Dostaniesz" i data-keywords. Enter otwiera pierwsze trafienie,
// Esc wraca do widoku, "/" ustawia fokus w polu.
(function () {
  const input = document.getElementById('toolSearchInput');
  const views = [...document.querySelectorAll('.view')];
  const links = [...document.querySelectorAll('[data-view-link]')];
  const emptyState = document.getElementById('toolSearchEmpty');
  const emptyQuery = document.getElementById('toolSearchEmptyQuery');
  if (!input || !views.length) return;

  function normalize(text) {
    return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l');
  }

  function render() {
    const words = normalize(input.value.trim()).split(/\s+/).filter(Boolean);
    const searching = words.length > 0;
    const current = views.some(view => view.id === location.hash.slice(1)) ? location.hash.slice(1) : 'start';
    let hits = 0;
    for (const view of views) {
      let hitsInView = 0;
      for (const card of view.querySelectorAll('.tool-card')) {
        const haystack = normalize(`${card.querySelector('.tool-text').textContent} ${card.dataset.keywords}`);
        const hit = words.every(word => haystack.includes(word));
        card.hidden = searching && !hit;
        if (searching && hit) hitsInView += 1;
      }
      view.hidden = searching ? hitsInView === 0 : view.id !== current;
      hits += hitsInView;
    }
    for (const link of links) {
      if (!searching && link.dataset.viewLink === current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    emptyState.classList.toggle('is-visible', searching && hits === 0);
    emptyQuery.textContent = input.value.trim();
  }

  // Po kliknieciu w menu czytnik ekranu i klawiatura przechodza do tresci widoku.
  window.addEventListener('hashchange', () => {
    input.value = '';
    render();
    window.scrollTo(0, 0);
    document.querySelector('.view:not([hidden]) [tabindex="-1"]')?.focus({ preventScroll: true });
  });
  // Klik w aktualny widok nie zmienia adresu - ale musi zakonczyc wyszukiwanie.
  links.forEach(link => link.addEventListener('click', () => { if (input.value) { input.value = ''; render(); } }));

  input.addEventListener('input', render);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && input.value.trim()) {
      e.preventDefault();
      document.querySelector('.view:not([hidden]) .tool-card:not([hidden]) a.button-link')?.click();
    } else if (e.key === 'Escape' && input.value) {
      input.value = '';
      render();
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== '/') return;
    const target = e.target;
    const isTyping = target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (isTyping) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
  render();
})();
