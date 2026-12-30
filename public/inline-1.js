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
      if (link && app.url) link.href = app.url;
      // Trwa klikniecie "otworz" - openTool() sam prowadzi status tej karty.
      if (link?.dataset.starting === '1') continue;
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
async function openTool(event) {
  const link = event.currentTarget;
  const card = link.closest('.tool-card');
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
  if (link.dataset.starting === '1') return;
  link.dataset.starting = '1';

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
    delete link.dataset.starting;
  }
}
for (const card of cards.values()) {
  card.querySelector('a.button-link')?.addEventListener('click', openTool);
}
// Powrot przyciskiem "Wstecz" przywraca strone z pamieci przegladarki razem ze
// starym "otwieram…" - zdejmujemy go i pokazujemy aktualny stan.
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  for (const card of cards.values()) delete card.querySelector('a.button-link')?.dataset.starting;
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

// Wyszukiwarka narzedzi: filtruje karty po nazwie, opisie i slowach kluczowych
// (data-keywords), Enter otwiera pierwsze pasujace narzedzie, Esc czysci. Chowa puste
// kategorie, pokazuje stan pusty. Skrot "/" ustawia fokus na polu wyszukiwania,
// o ile uzytkownik nie pisze juz w innym formularzu.
(function () {
  const input = document.getElementById('toolSearchInput');
  const categories = [...document.querySelectorAll('.tool-category')];
  const cardsBySearch = [...document.querySelectorAll('.tool-card')];
  const emptyState = document.getElementById('toolSearchEmpty');
  const emptyQuery = document.getElementById('toolSearchEmptyQuery');
  if (!input) return;

  function normalize(text) {
    return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l');
  }

  function applyFilter() {
    const query = normalize(input.value.trim());
    const words = query.split(/\s+/).filter(Boolean);
    let visibleTotal = 0;
    for (const category of categories) {
      let visibleInCategory = 0;
      for (const card of category.querySelectorAll('.tool-card')) {
        const haystack = normalize([card.querySelector('h3')?.textContent, card.querySelector('.tool-desc')?.textContent, card.dataset.keywords].join(' '));
        const matches = words.every(word => haystack.includes(word));
        card.classList.toggle('is-hidden-by-search', !matches);
        if (matches) visibleInCategory += 1;
      }
      category.classList.toggle('is-empty-by-search', visibleInCategory === 0);
      visibleTotal += visibleInCategory;
    }
    if (emptyState) {
      emptyState.classList.toggle('is-visible', query.length > 0 && visibleTotal === 0);
      if (emptyQuery) emptyQuery.textContent = input.value.trim();
    }
  }

  input.addEventListener('input', applyFilter);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && input.value.trim()) {
      e.preventDefault();
      cardsBySearch.find(card => !card.classList.contains('is-hidden-by-search'))?.querySelector('a.button-link')?.click();
    } else if (e.key === 'Escape' && input.value) {
      input.value = '';
      applyFilter();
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
})();
