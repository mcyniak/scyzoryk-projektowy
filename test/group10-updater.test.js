// Testy systemu aktualizacji przez GitHub Releases: SemVer, dopasowanie
// wydania/assetow, pobieranie+SHA-256, maszyna stanow, bezpieczenstwo API
// tras panelu oraz migracja konfiguracji OCR. Zero prawdziwych polaczen do
// api.github.com - wszystkie testy sieciowe uzywaja lokalnego mock-serwera
// HTTP na loopbacku (patrz startMockServer nizej).
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');

const {
  parseVersion, isValidVersion, compareVersions, isNewerVersion, toPlainVersion
} = require('../lib/updateVersion');
const { assetFileName, findExactAsset, fetchLatestRelease } = require('../lib/updateGithub');
const { downloadText, downloadToPartialFile, parseSha256File } = require('../lib/updateDownload');
const { createUpdateService, cleanupUpdatesDir } = require('../lib/updateService');

function withEnvironment(values, body) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return body();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, close: () => new Promise(r => server.close(r)) }));
  });
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// =====================================================================
// Wersjonowanie (lib/updateVersion.js)
// =====================================================================

test('SemVer: 1.0.1 jest nowsza niz 1.0.0', () => {
  assert.equal(isNewerVersion('1.0.1', '1.0.0'), true);
});

test('SemVer: 1.10.0 jest nowsza niz 1.9.0 (porownanie numeryczne, nie tekstowe)', () => {
  assert.equal(isNewerVersion('1.10.0', '1.9.0'), true);
  assert.equal(compareVersions('1.10.0', '1.9.0') > 0, true);
});

test('SemVer: 2.0.0 jest nowsza niz 1.99.99', () => {
  assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
});

test('SemVer: wersje rowne nie sa "nowsza"', () => {
  assert.equal(isNewerVersion('1.2.3', '1.2.3'), false);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
});

test('SemVer: lokalna wersja wyzsza od wydania nigdy nie jest traktowana jako aktualizacja (brak downgrade)', () => {
  assert.equal(isNewerVersion('1.0.0', '1.2.0'), false);
});

test('SemVer: prefiks "v" jest akceptowany i tozsamy z wersja bez prefiksu', () => {
  const withPrefix = parseVersion('v1.2.0');
  const withoutPrefix = parseVersion('1.2.0');
  assert.deepEqual({ major: withPrefix.major, minor: withPrefix.minor, patch: withPrefix.patch }, { major: withoutPrefix.major, minor: withoutPrefix.minor, patch: withoutPrefix.patch });
  assert.equal(isNewerVersion('v2.0.0', '1.9.9'), true);
  assert.equal(toPlainVersion('v1.2.0'), '1.2.0');
});

test('SemVer: niepoprawny format jest odrzucany, nie cichy fallback', () => {
  assert.equal(isValidVersion('1.2'), false);
  assert.equal(isValidVersion('1.2.3-beta'), false);
  assert.equal(isValidVersion('abc'), false);
  assert.equal(isValidVersion(''), false);
  assert.throws(() => compareVersions('1.2.3', 'abc'));
  assert.throws(() => compareVersions('abc', '1.2.3'));
});

// =====================================================================
// Release + dopasowanie assetow (lib/updateGithub.js)
// =====================================================================

test('assetFileName generuje dokladny wzorzec nazwy instalatora', () => {
  assert.equal(assetFileName('1.2.0'), 'ScyzorykProjektowy-Setup-1.2.0.exe');
  assert.equal(assetFileName('v1.2.0'), 'ScyzorykProjektowy-Setup-1.2.0.exe');
});

test('findExactAsset: blad przy braku i przy wielu dopasowaniach', () => {
  const assets = [{ name: 'a.exe' }, { name: 'a.exe' }, { name: 'b.exe' }];
  assert.throws(() => findExactAsset(assets, 'c.exe'), /Nie znaleziono/);
  assert.throws(() => findExactAsset(assets, 'a.exe'), /Znaleziono 2/);
  assert.equal(findExactAsset(assets, 'b.exe').name, 'b.exe');
});

test('fetchLatestRelease: poprawnie odczytuje wersje i dopasowuje assety po nazwie', async () => {
  const mock = await startMockServer((req, res) => {
    if (req.url === '/repos/o/r/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        tag_name: 'v3.4.5', name: 'Scyzoryk 3.4.5', body: 'Opis.', published_at: '2026-01-01T00:00:00Z',
        draft: false, prerelease: false,
        assets: [
          { name: 'ScyzorykProjektowy-Setup-3.4.5.exe', browser_download_url: 'http://x/exe', size: 10 },
          { name: 'ScyzorykProjektowy-Setup-3.4.5.exe.sha256', browser_download_url: 'http://x/sha', size: 5 }
        ]
      }));
    }
    res.writeHead(404); res.end();
  });
  try {
    const release = await fetchLatestRelease('o/r', { apiBaseUrl: `http://127.0.0.1:${mock.port}` });
    assert.equal(release.version, '3.4.5');
    assert.equal(release.installerAsset.name, 'ScyzorykProjektowy-Setup-3.4.5.exe');
    assert.equal(release.shaAsset.name, 'ScyzorykProjektowy-Setup-3.4.5.exe.sha256');
    assert.equal(typeof release.notes, 'string');
  } finally {
    await mock.close();
  }
});

test('fetchLatestRelease: blad gdy brakuje instalatora dla wersji z taga', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tag_name: 'v1.0.0', draft: false, prerelease: false, assets: [] }));
  });
  try {
    await assert.rejects(fetchLatestRelease('o/r', { apiBaseUrl: `http://127.0.0.1:${mock.port}` }), /Nie znaleziono/);
  } finally {
    await mock.close();
  }
});

test('fetchLatestRelease: blad gdy jest kilka assetow o tej samej nazwie (niejednoznaczne wydanie)', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v1.0.0', draft: false, prerelease: false,
      assets: [
        { name: 'ScyzorykProjektowy-Setup-1.0.0.exe', browser_download_url: 'http://x/1' },
        { name: 'ScyzorykProjektowy-Setup-1.0.0.exe', browser_download_url: 'http://x/2' },
        { name: 'ScyzorykProjektowy-Setup-1.0.0.exe.sha256', browser_download_url: 'http://x/3' }
      ]
    }));
  });
  try {
    await assert.rejects(fetchLatestRelease('o/r', { apiBaseUrl: `http://127.0.0.1:${mock.port}` }), /Znaleziono 2/);
  } finally {
    await mock.close();
  }
});

test('fetchLatestRelease: ignoruje draft i prerelease (traktuje jak brak wydania)', async () => {
  for (const flags of [{ draft: true, prerelease: false }, { draft: false, prerelease: true }]) {
    const mock = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: 'v1.0.0', assets: [], ...flags }));
    });
    try {
      const release = await fetchLatestRelease('o/r', { apiBaseUrl: `http://127.0.0.1:${mock.port}` });
      assert.equal(release, null);
    } finally {
      await mock.close();
    }
  }
});

test('fetchLatestRelease: opis wydania jest zwracany jako zwykly tekst (string), nigdy jako sparsowany HTML/obiekt', async () => {
  const dangerous = '<img src=x onerror="alert(1)"> & "cytat"';
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v1.0.1', draft: false, prerelease: false, body: dangerous,
      assets: [
        { name: 'ScyzorykProjektowy-Setup-1.0.1.exe', browser_download_url: 'http://x/1' },
        { name: 'ScyzorykProjektowy-Setup-1.0.1.exe.sha256', browser_download_url: 'http://x/2' }
      ]
    }));
  });
  try {
    const release = await fetchLatestRelease('o/r', { apiBaseUrl: `http://127.0.0.1:${mock.port}` });
    assert.equal(release.notes, dangerous); // string 1:1, zero interpretacji/HTML-parsowania
    assert.equal(typeof release.notes, 'string');
  } finally {
    await mock.close();
  }
});

// =====================================================================
// Pobieranie i SHA-256 (lib/updateDownload.js)
// =====================================================================

test('parseSha256File: poprawny format, niezgodna nazwa pliku i zly format sa odpowiednio obslugiwane', () => {
  const hex = 'a'.repeat(64);
  assert.equal(parseSha256File(`${hex}  plik.exe\n`, 'plik.exe'), hex);
  assert.equal(parseSha256File(`${hex} *plik.exe`, 'plik.exe'), hex);
  assert.throws(() => parseSha256File(`${hex}  inny.exe`, 'plik.exe'), /inny plik/);
  assert.throws(() => parseSha256File('nie-jest-suma', 'plik.exe'), /nieprawidlowy format/i);
});

test('downloadToPartialFile: poprawne pobranie, poprawna suma SHA-256, atomowa zmiana nazwy przez wywolujacego', async () => {
  const bytes = crypto.randomBytes(50000);
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Length': String(bytes.length) });
    res.end(bytes);
  });
  const dir = tempDir('scz-dl-');
  try {
    const dest = path.join(dir, 'plik.exe');
    const progressCalls = [];
    const result = await downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, dest, {
      onProgress: p => progressCalls.push(p)
    });
    assert.equal(result.sha256, sha256Hex(bytes));
    assert.equal(result.bytes, bytes.length);
    assert.equal(fs.existsSync(result.partialPath), true);
    assert.equal(fs.existsSync(dest), false); // NIE zmieniona nazwa - to robi wywolujacy
    assert.ok(progressCalls.length > 0);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToPartialFile: obsluguje przekierowanie HTTP', async () => {
  const bytes = Buffer.from('zawartosc-po-przekierowaniu');
  const mock = await startMockServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': String(bytes.length) });
    res.end(bytes);
  });
  const dir = tempDir('scz-dl-redirect-');
  try {
    const dest = path.join(dir, 'plik.exe');
    const result = await downloadToPartialFile(`http://127.0.0.1:${mock.port}/redirect`, dest, {});
    assert.equal(result.sha256, sha256Hex(bytes));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToPartialFile: przekroczenie limitu przekierowan konczy sie bledem', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(302, { Location: req.url }); // przekierowuje do siebie w kolko
    res.end();
  });
  const dir = tempDir('scz-dl-loop-');
  try {
    const dest = path.join(dir, 'plik.exe');
    await assert.rejects(
      downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, dest, { maxRedirects: 2 }),
      /przekierowan/i
    );
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToPartialFile: przerwane pobieranie usuwa ".partial" i rzuca blad', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '100000' });
    res.write(Buffer.alloc(1000));
    setTimeout(() => res.destroy(), 30); // przerywamy w polowie
  });
  const dir = tempDir('scz-dl-interrupted-');
  try {
    const dest = path.join(dir, 'plik.exe');
    await assert.rejects(downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, dest, { retries: 2, retryDelayMs: 5 }));
    assert.equal(fs.existsSync(`${dest}.partial`), false);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToPartialFile: deklarowany rozmiar wiekszy niz limit jest odrzucany bez pobierania', async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '999999999' });
    res.end(Buffer.alloc(10));
  });
  const dir = tempDir('scz-dl-toobig-');
  try {
    const dest = path.join(dir, 'plik.exe');
    await assert.rejects(downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, dest, { maxBytes: 1000 }), /limit/i);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadText: pobiera maly plik tekstowy (suma .sha256) w calosci', async () => {
  const mock = await startMockServer((req, res) => { res.writeHead(200); res.end('abc  plik.exe\n'); });
  try {
    const text = await downloadText(`http://127.0.0.1:${mock.port}/x`);
    assert.equal(text, 'abc  plik.exe\n');
  } finally {
    await mock.close();
  }
});

test('Blokada polaczen innych niz HTTPS (poza wyjatkiem loopback do testow)', async () => {
  await assert.rejects(downloadText('http://example.com/plik.sha256'), /HTTPS/);
});

// =====================================================================
// Maszyna stanow / orkiestracja (lib/updateService.js) - z prawdziwym
// mockiem HTTP dla check. Cold-start apply: ten plik juz nigdy sam nie
// spawnuje zadnego procesu aktualizatora - po udanym pobraniu+weryfikacji
// zapisuje tylko Updates/pending-update.json (patrz test nizej), wiec nie
// ma tu juz niczego do "wstrzykiwania zamiast prawdziwego PowerShella".
// =====================================================================

function buildFakeRelease(version, installerBytes) {
  const installerName = assetFileName(version);
  return {
    version, tagName: `v${version}`, name: `Scyzoryk ${version}`, notes: 'Opis testowy.', publishedAt: '2026-01-01T00:00:00Z',
    installerAsset: { name: installerName, url: `fake://installer/${version}`, sizeBytes: installerBytes.length },
    shaAsset: { name: `${installerName}.sha256`, url: `fake://sha/${version}` }
  };
}

function makeTestService(overrides = {}) {
  const updateRoot = tempDir('scz-svc-');
  const deps = {
    fetchLatestRelease: overrides.fetchLatestRelease || (async () => null),
    downloadText: overrides.downloadText,
    downloadToPartialFile: overrides.downloadToPartialFile,
    parseSha256File: overrides.parseSha256File,
    ...(overrides.deps || {})
  };
  const service = createUpdateService({
    rootDir: overrides.rootDir || path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: overrides.currentVersion || '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    enabled: overrides.enabled !== false,
    port: 3000,
    log: () => {},
    deps
  });
  return { service, updateRoot };
}

test('updateService: wykrywa dostepna nowsza wersje i nie pokazuje downgrade', async () => {
  const bytes = Buffer.from('x');
  const release = buildFakeRelease('2.0.0', bytes);
  const { service } = makeTestService({
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release
  });
  const result = await service.checkForUpdate();
  assert.equal(result.ok, true);
  const status = service.getStatusPayload();
  assert.equal(status.state, 'available');
  assert.equal(status.available, true);
  assert.equal(status.latestVersion, '2.0.0');
});

test('updateService: lokalna wersja rowna albo wyzsza od wydania - stan up-to-date, brak downgrade', async () => {
  const release = buildFakeRelease('1.0.0', Buffer.from('x'));
  const { service } = makeTestService({ currentVersion: '1.5.0', fetchLatestRelease: async () => release });
  await service.checkForUpdate();
  const status = service.getStatusPayload();
  assert.equal(status.state, 'up-to-date');
  assert.equal(status.available, false);
});

test('updateService: cale pobieranie -> weryfikacja SHA-256 -> "ready-for-restart" (znacznik pending-update.json zapisany, NIC nie jest spawnowane/zabijane)', async () => {
  const bytes = crypto.randomBytes(20000);
  const hash = sha256Hex(bytes);
  const release = buildFakeRelease('9.9.9', bytes);
  const rootDir = tempDir('scz-svc-root-');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');

  const { service, updateRoot } = makeTestService({
    rootDir,
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release,
    downloadText: async () => `${hash}  ${release.installerAsset.name}`,
    parseSha256File: (text) => text.split(/\s+/)[0],
    downloadToPartialFile: async (url, dest, opts) => {
      opts.onProgress({ downloadedBytes: bytes.length, totalBytes: bytes.length });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(`${dest}.partial`, bytes);
      return { bytes: bytes.length, sha256: hash, partialPath: `${dest}.partial` };
    }
  });

  await service.checkForUpdate();
  const install = service.startInstall();
  assert.equal(install.started, true);
  assert.equal(install.statusCode, 202);
  await install.flowPromise;

  const status = service.getStatusPayload();
  assert.equal(status.state, 'ready-for-restart');
  assert.equal(status.percent, 100);

  const installedExe = path.join(updateRoot, '9.9.9', release.installerAsset.name);
  assert.equal(fs.existsSync(installedExe), true);
  assert.equal(fs.readFileSync(installedExe).equals(bytes), true);

  // Znacznik dla launcher/Scyzoryk.Launcher/LauncherApp.cs
  // (ApplyPendingUpdateIfAnyAsync) - odczytywany i stosowany dopiero przy
  // nastepnym zimnym starcie Scyzoryka, nigdy tutaj.
  const pendingPath = path.join(updateRoot, 'pending-update.json');
  assert.equal(fs.existsSync(pendingPath), true);
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  assert.match(pending.launcherExePath, /Scyzoryk\.exe$/i);
  assert.equal(fs.existsSync(pending.launcherExePath), true);
  assert.equal(pending.installerPath, installedExe);
  assert.equal(pending.installerSha256, hash);
  assert.equal(pending.expectedVersion, '9.9.9');
  // Incydent na zywo (2026-08-06, dawny buildUpdaterInvocation): musi byc
  // PRAWDZIWY katalog instalacji (rootDir), nie katalog aktualizacji, w
  // ktorym fizycznie lezy skopiowany Scyzoryk.exe (launcherExePath) - ten
  // sam wymog przenosi sie teraz na pending-update.json.installDir.
  assert.equal(pending.installDir, rootDir);
  assert.notEqual(pending.installDir, path.dirname(pending.launcherExePath), 'katalog instalacji NIE moze byc tym samym katalogiem co kopia launchera uzyta do aktualizacji');

  fs.rmSync(rootDir, { recursive: true, force: true });
});

test('updateService: juz pobrany, zweryfikowany instalator jest uzyty ponownie (bez ponownego pobierania) - realny przypadek 24.09: 665 MB lezalo, a znacznik zniknal', async () => {
  const bytes = crypto.randomBytes(30000);
  const hash = sha256Hex(bytes);
  const release = buildFakeRelease('9.9.8', bytes);
  const rootDir = tempDir('scz-svc-root-');
  fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');
  let downloads = 0;
  const { service, updateRoot } = makeTestService({
    rootDir,
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release,
    downloadText: async () => `${hash}  ${release.installerAsset.name}`,
    parseSha256File: (text) => text.split(/\s+/)[0],
    downloadToPartialFile: async () => { downloads++; throw new Error('nie powinno pobierac'); }
  });
  fs.mkdirSync(path.join(updateRoot, '9.9.8'), { recursive: true });
  fs.writeFileSync(path.join(updateRoot, '9.9.8', release.installerAsset.name), bytes);

  await service.checkForUpdate();
  const install = service.startInstall();
  await install.flowPromise;

  assert.equal(downloads, 0);
  assert.equal(service.getStatusPayload().state, 'ready-for-restart');
  const pending = JSON.parse(fs.readFileSync(path.join(updateRoot, 'pending-update.json'), 'utf8'));
  assert.equal(pending.installerSha256.toLowerCase(), hash);
  fs.rmSync(rootDir, { recursive: true, force: true });
});

test('updateService: istniejacy plik instalatora z INNA suma jest pobierany od nowa, nie uzywany', async () => {
  const bytes = crypto.randomBytes(30000);
  const hash = sha256Hex(bytes);
  const release = buildFakeRelease('9.9.7', bytes);
  const rootDir = tempDir('scz-svc-root-');
  fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');
  let downloads = 0;
  const { service, updateRoot } = makeTestService({
    rootDir,
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release,
    downloadText: async () => `${hash}  ${release.installerAsset.name}`,
    parseSha256File: (text) => text.split(/\s+/)[0],
    downloadToPartialFile: async (url, dest) => {
      downloads++;
      fs.writeFileSync(`${dest}.partial`, bytes);
      return { bytes: bytes.length, sha256: hash, partialPath: `${dest}.partial` };
    }
  });
  fs.mkdirSync(path.join(updateRoot, '9.9.7'), { recursive: true });
  fs.writeFileSync(path.join(updateRoot, '9.9.7', release.installerAsset.name), 'uszkodzony');

  await service.checkForUpdate();
  await service.startInstall().flowPromise;

  assert.equal(downloads, 1);
  assert.equal(service.getStatusPayload().state, 'ready-for-restart');
  assert.equal(fs.readFileSync(path.join(updateRoot, '9.9.7', release.installerAsset.name)).equals(bytes), true);
  fs.rmSync(rootDir, { recursive: true, force: true });
});

test('updateService: niezgodna suma SHA-256 - instalator jest odrzucony, nic nie jest odpalane', async () => {
  const bytes = crypto.randomBytes(5000);
  const release = buildFakeRelease('3.0.0', bytes);
  const rootDir = tempDir('scz-svc-root2-');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');

  const { service, updateRoot } = makeTestService({
    rootDir,
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release,
    downloadText: async () => `${'0'.repeat(64)}  ${release.installerAsset.name}`, // suma zla z rozmyslu
    parseSha256File: (text) => text.split(/\s+/)[0],
    downloadToPartialFile: async (url, dest) => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(`${dest}.partial`, bytes);
      return { bytes: bytes.length, sha256: sha256Hex(bytes), partialPath: `${dest}.partial` };
    }
  });

  await service.checkForUpdate();
  const install = service.startInstall();
  await install.flowPromise;

  const status = service.getStatusPayload();
  assert.equal(status.state, 'error');
  assert.match(status.error, /suma kontrolna/i);
  assert.equal(fs.existsSync(path.join(updateRoot, 'pending-update.json')), false);
  fs.rmSync(rootDir, { recursive: true, force: true });
});

test('updateService: dwa rownoczesne kliknieca "zainstaluj" nie odpalaja dwoch pobierania', async () => {
  const release = buildFakeRelease('4.0.0', Buffer.from('x'.repeat(1000)));
  let downloadStarts = 0;
  let resolveDownload;
  const { service } = makeTestService({
    currentVersion: '1.0.0',
    fetchLatestRelease: async () => release,
    downloadText: async () => 'a'.repeat(64) + '  ' + release.installerAsset.name,
    parseSha256File: (text) => text.split(/\s+/)[0],
    downloadToPartialFile: async () => {
      downloadStarts += 1;
      await new Promise(r => { resolveDownload = r; });
      return { bytes: 1, sha256: 'a'.repeat(64), partialPath: '/nope' };
    }
  });
  await service.checkForUpdate();
  const first = service.startInstall();
  const second = service.startInstall();
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.statusCode, 409);
  // Pobieranie (mock) rusza asynchronicznie w tle (bez await w startInstall) -
  // czekamy, az faktycznie wejdzie w downloadToPartialFile, zanim je "odblokujemy".
  while (downloadStarts === 0) await new Promise(r => setImmediate(r));
  resolveDownload();
  await first.flowPromise.catch(() => {});
  assert.equal(downloadStarts, 1);
});

test('updateService: sprawdzenie aktualizacji nigdy nie blokuje (zwraca Promise, nie throw synchronicznie)', () => {
  const { service } = makeTestService({ fetchLatestRelease: async () => { throw new Error('brak internetu'); } });
  assert.doesNotThrow(() => { const p = service.checkForUpdate(); p.catch(() => {}); });
});

test('updateService: instalacja jest odrzucona, gdy nie ma wykrytej dostepnej wersji', () => {
  const { service } = makeTestService({});
  const result = service.startInstall();
  assert.equal(result.started, false);
  assert.equal(result.statusCode, 409);
});

test('updateService: aktualizacja jest zablokowana, gdy trwa drukowanie (audyt v1.0.4, P0-8)', async () => {
  const previousDataRoot = process.env.SCYZORYK_DATA_ROOT;
  const dataRoot = tempDir('scz-print-lock-');
  process.env.SCYZORYK_DATA_ROOT = dataRoot;
  try {
    const lockDir = path.join(dataRoot, 'runtime', 'printing');
    fs.mkdirSync(lockDir, { recursive: true });
    // process.pid tego samego (testowego) procesu - z definicji "zywy" PID,
    // wiec isPrintingActive() musi go rozpoznac jako aktywna blokade.
    fs.writeFileSync(path.join(lockDir, 'active.lock'), JSON.stringify({ pid: process.pid, app: 'drukarka' }));

    const bytes = Buffer.from('x');
    const release = buildFakeRelease('9.9.9', bytes);
    const { service } = makeTestService({ currentVersion: '1.0.0', fetchLatestRelease: async () => release });
    await service.checkForUpdate();

    const result = service.startInstall();
    assert.equal(result.started, false);
    assert.equal(result.statusCode, 409);
    assert.match(result.message, /drukowanie/);
  } finally {
    if (previousDataRoot === undefined) delete process.env.SCYZORYK_DATA_ROOT;
    else process.env.SCYZORYK_DATA_ROOT = previousDataRoot;
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('updateService: brak blokady druku (albo osierocony lock z martwym PID) nie przeszkadza w instalacji', async () => {
  const previousDataRoot = process.env.SCYZORYK_DATA_ROOT;
  const dataRoot = tempDir('scz-print-lock-dead-');
  process.env.SCYZORYK_DATA_ROOT = dataRoot;
  try {
    const lockDir = path.join(dataRoot, 'runtime', 'printing');
    fs.mkdirSync(lockDir, { recursive: true });
    // PID prawie na pewno juz nieuzywany - symuluje osierocona blokade po
    // awarii procesu, ktora nie powinna blokowac niczego.
    fs.writeFileSync(path.join(lockDir, 'active.lock'), JSON.stringify({ pid: 2147483647, app: 'drukarka' }));

    const bytes = crypto.randomBytes(2000);
    const hash = sha256Hex(bytes);
    const release = buildFakeRelease('9.9.9', bytes);
    const rootDir = tempDir('scz-print-lock-root-');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');

    const { service } = makeTestService({
      rootDir,
      currentVersion: '1.0.0',
      fetchLatestRelease: async () => release,
      downloadText: async () => `${hash}  ${release.installerAsset.name}`,
      parseSha256File: (text) => text.split(/\s+/)[0],
      downloadToPartialFile: async (url, dest, opts) => {
        opts.onProgress({ downloadedBytes: bytes.length, totalBytes: bytes.length });
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(`${dest}.partial`, bytes);
        return { bytes: bytes.length, sha256: hash, partialPath: `${dest}.partial` };
      }
    });
    await service.checkForUpdate();
    const install = service.startInstall();
    assert.equal(install.started, true);
    await install.flowPromise;
    assert.equal(service.getStatusPayload().state, 'ready-for-restart');
    fs.rmSync(rootDir, { recursive: true, force: true });
  } finally {
    if (previousDataRoot === undefined) delete process.env.SCYZORYK_DATA_ROOT;
    else process.env.SCYZORYK_DATA_ROOT = previousDataRoot;
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('updateService: wylaczony (enabled: false) nigdy nie sprawdza i nigdy nie instaluje', async () => {
  const { service } = makeTestService({ enabled: false, fetchLatestRelease: async () => { throw new Error('nie powinno byc wywolane'); } });
  const checkResult = await service.checkForUpdate();
  assert.equal(checkResult.ok, false);
  assert.equal(service.getStatusPayload().state, 'disabled');
  const installResult = service.startInstall();
  assert.equal(installResult.started, false);
});

// Real bug znaleziony na produkcyjnej maszynie (2026-08-03): uzytkownik
// kliknal "zainstaluj", pobieranie+weryfikacja przeszly, ale sam proces
// aktualizatora nigdy nie ruszyl (cichy blad odpalenia). Po restarcie
// (recznym, przez uzytkownika) panel po prostu wracal do czystego stanu
// "dostepna aktualizacja X" bez ZADNEJ wzmianki, ze cos juz probowano -
// wygladalo jak zero postepu. Te dwa testy pilnuja odczytu stanu z dysku
// przy starcie createUpdateService (patrz sekcja "Cache ostatniego
// poprawnego sprawdzenia" w lib/updateService.js).
test('updateService: restart po nieudanej/przerwanej instalacji pokazuje blad zamiast cichego powrotu do "dostepna"', () => {
  const updateRoot = tempDir('scz-svc-restart-fail-');
  fs.writeFileSync(path.join(updateRoot, 'state.json'), JSON.stringify({
    enabled: true,
    state: 'installing',
    available: true,
    latestVersion: '2.0.0',
    releaseName: 'Scyzoryk 2.0.0',
    releaseNotes: 'Opis.',
    publishedAt: '2026-01-01T00:00:00Z',
    lastCheckedAt: '2026-01-01T00:00:00Z'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }), // nadal stara - instalacja sie NIE udala
    repo: 'o/r',
    updateRoot,
    port: 3000,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const status = service.getStatusPayload();
  assert.equal(status.state, 'error');
  assert.match(status.error, /2\.0\.0/);
  assert.match(status.error, /1\.0\.0/);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('updateService: restart PO udanej instalacji rozpoznaje sukces, mimo ze ostatni zapisany stan to "installing"', () => {
  const updateRoot = tempDir('scz-svc-restart-ok-');
  fs.writeFileSync(path.join(updateRoot, 'state.json'), JSON.stringify({
    enabled: true,
    state: 'installing',
    available: true,
    latestVersion: '2.0.0',
    lastCheckedAt: '2026-01-01T00:00:00Z'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '2.0.0' }), // dogonila latestVersion - sukces
    repo: 'o/r',
    updateRoot,
    port: 3000,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const status = service.getStatusPayload();
  assert.equal(status.state, 'idle');
  assert.equal(status.available, false);
  assert.equal(status.error, null);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('updateService: restart, gdy ostatni stan to zwykle "available" (nigdy nie kliknieto instaluj) - bez fałszywego bledu', () => {
  const updateRoot = tempDir('scz-svc-restart-idle-');
  fs.writeFileSync(path.join(updateRoot, 'state.json'), JSON.stringify({
    enabled: true,
    state: 'available',
    available: true,
    latestVersion: '2.0.0',
    lastCheckedAt: '2026-01-01T00:00:00Z'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    port: 3000,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const status = service.getStatusPayload();
  assert.equal(status.state, 'available');
  assert.equal(status.error, null);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

// Cold-start apply: reconciliacja przy starcie musi rozpoznawac "ready-for-restart"
// dokladnie tak samo jak wczesniej rozpoznawala "installing"/"restarting" (patrz
// INSTALL_ACTIVE_STATES w lib/updateService.js) - stan zapisany na dysku PRZED
// restartem Node (ktory zawsze towarzyszy zastosowaniu aktualizacji przez
// LauncherApp.ApplyPendingUpdateIfAnyAsync).
test('updateService: restart z cached "ready-for-restart" PO udanym zimnym-startowym zastosowaniu aktualizacji rozpoznaje sukces (wersja juz dogonila)', () => {
  const updateRoot = tempDir('scz-svc-restart-ready-ok-');
  fs.writeFileSync(path.join(updateRoot, 'state.json'), JSON.stringify({
    enabled: true,
    state: 'ready-for-restart',
    available: true,
    latestVersion: '2.0.0',
    lastCheckedAt: '2026-01-01T00:00:00Z'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '2.0.0' }), // dogonila latestVersion - aktualizacja przy zimnym starcie sie udala
    repo: 'o/r',
    updateRoot,
    port: 3000,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const status = service.getStatusPayload();
  assert.equal(status.state, 'idle');
  assert.equal(status.available, false);
  assert.equal(status.error, null);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('updateService: restart z cached "ready-for-restart", ale wersja NADAL stara (zastosowanie przy zimnym starcie sie nie udalo/zostalo pominiete) - pokazuje blad', () => {
  const updateRoot = tempDir('scz-svc-restart-ready-fail-');
  fs.writeFileSync(path.join(updateRoot, 'state.json'), JSON.stringify({
    enabled: true,
    state: 'ready-for-restart',
    available: true,
    latestVersion: '2.0.0',
    lastCheckedAt: '2026-01-01T00:00:00Z'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }), // nadal stara
    repo: 'o/r',
    updateRoot,
    port: 3000,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const status = service.getStatusPayload();
  assert.equal(status.state, 'error');
  assert.match(status.error, /2\.0\.0/);
  assert.match(status.error, /1\.0\.0/);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('cleanupUpdatesDir: zachowuje najwyzej 2 najnowsze wersje i usuwa pliki .partial', () => {
  const dir = tempDir('scz-cleanup-');
  try {
    for (const v of ['1.0.0', '1.1.0', '1.2.0', '2.0.0']) {
      fs.mkdirSync(path.join(dir, v), { recursive: true });
      fs.writeFileSync(path.join(dir, v, 'plik.exe'), 'x');
    }
    fs.writeFileSync(path.join(dir, '2.0.0', 'plik.exe.partial'), 'x');
    cleanupUpdatesDir(dir);
    const remaining = fs.readdirSync(dir).sort();
    assert.deepEqual(remaining, ['1.2.0', '2.0.0']);
    assert.equal(fs.existsSync(path.join(dir, '2.0.0', 'plik.exe.partial')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// acknowledgeLastResult() - audyt rozdz. 4, P2: zapisany wynik ostatniej
// proby aktualizacji ma wyskoczyc automatycznie tylko RAZ, nie przy kazdym
// powrocie do panelu. Zlapane realnie przez wlasciciela: okno wyskakiwalo
// ponownie mimo wczesniejszego zamkniecia.
// =====================================================================

test('acknowledgeLastResult: nieoznaczony wynik pokazuje lastResultAcknowledged=false, po potwierdzeniu true', () => {
  const updateRoot = tempDir('scz-ack-basic-');
  fs.writeFileSync(path.join(updateRoot, 'last-result.json'), JSON.stringify({
    ok: false, version: '2.0.0', exitCode: 1, message: 'Instalacja nie powiodla sie.'
  }));
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });

  const before = service.getStatusPayload();
  assert.equal(before.lastResult.ok, false);
  assert.equal(before.lastResultAcknowledged, false);

  const ackResult = service.acknowledgeLastResult();
  assert.equal(ackResult.ok, true);

  const after = service.getStatusPayload();
  assert.equal(after.lastResultAcknowledged, true);

  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('acknowledgeLastResult: potwierdzenie przetrwa restart procesu (ten sam wynik nie wyskakuje ponownie)', () => {
  const updateRoot = tempDir('scz-ack-restart-');
  fs.writeFileSync(path.join(updateRoot, 'last-result.json'), JSON.stringify({
    ok: false, version: '2.0.0', exitCode: 1, message: 'Instalacja nie powiodla sie.'
  }));

  const makeService = () => createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });

  const first = makeService();
  first.acknowledgeLastResult();
  assert.equal(first.getStatusPayload().lastResultAcknowledged, true);

  // Symuluje restart procesu panelu (np. crash-restart niezwiazany z
  // aktualizacja) - nowa instancja usluga czyta TEN SAM stan z dysku.
  const second = makeService();
  assert.equal(second.getStatusPayload().lastResultAcknowledged, true);

  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('acknowledgeLastResult: potwierdzenie przetrwa restart TAKZE gdy sprawdzanie aktualizacji jest wylaczone (audyt v1.0.4, zlapane na prawdziwym serwerze)', () => {
  // Zlapane realnie: odczyt state.json byl przypadkowo schowany za "if (enabled)",
  // wiec na SCYZORYK_UPDATE_ENABLED=0/SCYZORYK_SKIP_CHILD_START=1 (dokladnie
  // srodowisko testowe uzywane przy diagnozowaniu tego zgloszenia) potwierdzenie
  // znikalo po kazdym restarcie procesu, mimo ze test z enabled:true (domyslnym)
  // powyzej przechodzil bez zarzutu.
  const updateRoot = tempDir('scz-ack-restart-disabled-');
  fs.writeFileSync(path.join(updateRoot, 'last-result.json'), JSON.stringify({
    ok: false, version: '2.0.0', exitCode: 1, message: 'Instalacja nie powiodla sie.'
  }));

  const makeService = () => createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    enabled: false,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });

  const first = makeService();
  assert.equal(first.getStatusPayload().enabled, false);
  first.acknowledgeLastResult();
  assert.equal(first.getStatusPayload().lastResultAcknowledged, true);

  const second = makeService();
  assert.equal(second.getStatusPayload().lastResultAcknowledged, true);

  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('acknowledgeLastResult: NOWY wynik (kolejna proba aktualizacji) znowu wymaga potwierdzenia, mimo starego zapisu', () => {
  const updateRoot = tempDir('scz-ack-new-result-');
  fs.writeFileSync(path.join(updateRoot, 'last-result.json'), JSON.stringify({
    ok: false, version: '2.0.0', exitCode: 1, message: 'Pierwsza nieudana proba.'
  }));

  const makeService = () => createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });

  const first = makeService();
  first.acknowledgeLastResult();
  assert.equal(first.getStatusPayload().lastResultAcknowledged, true);

  // Kolejna (nowa, INNA) nieudana proba aktualizacji nadpisuje last-result.json.
  fs.writeFileSync(path.join(updateRoot, 'last-result.json'), JSON.stringify({
    ok: false, version: '2.0.1', exitCode: 1, message: 'Druga, inna nieudana proba.'
  }));

  const second = makeService();
  const status = second.getStatusPayload();
  assert.equal(status.lastResultAcknowledged, false);
  assert.match(status.lastResult.message, /Druga/);

  fs.rmSync(updateRoot, { recursive: true, force: true });
});

test('acknowledgeLastResult: brak lastResult - wywolanie jest bezpiecznym no-opem', () => {
  const updateRoot = tempDir('scz-ack-noop-');
  const service = createUpdateService({
    rootDir: path.join(__dirname, '..'),
    getInstalledVersion: () => ({ version: '1.0.0' }),
    repo: 'o/r',
    updateRoot,
    log: () => {},
    deps: { fetchLatestRelease: async () => null }
  });
  const result = service.acknowledgeLastResult();
  assert.equal(result.ok, true);
  assert.equal(service.getStatusPayload().lastResult, null);
  fs.rmSync(updateRoot, { recursive: true, force: true });
});

// =====================================================================
// Bezpieczenstwo tras panelu (server.js) - prawdziwy proces, prawdziwe
// zadania HTTP, bez uruchamiania osmiu aplikacji-dzieci.
// =====================================================================

function request(port, options) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: options.path, method: options.method || 'GET', headers: options.headers || {}, timeout: 5000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForPanel(port, child) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel zakonczyl sie kodem ${child.exitCode}.`);
    try {
      const res = await request(port, { path: '/api/health' });
      if (res.statusCode === 200) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Panel nie uruchomil sie w wymaganym czasie.');
}

test('trasy /api/update/* - bezpieczenstwo i kontrakt', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scyzoryk-update-routes-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const probe = http.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const panelPort = probe.address().port;
  await new Promise(r => probe.close(r));

  const root = path.resolve(__dirname, '..');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(panelPort),
      LOCALAPPDATA: tempRoot,
      SCYZORYK_SKIP_AUTO_INSTALL: '1',
      SCYZORYK_SKIP_CHILD_START: '1',
      SCYZORYK_SKIP_DATA_MIGRATION: '1',
      SCYZORYK_UPDATE_ENABLED: '0' // testy tras nie potrzebuja prawdziwego sprawdzania
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  await waitForPanel(panelPort, child);

  // GET nigdy nie uruchamia instalacji - tylko odczyt stanu, bez sieci.
  const statusRes = await request(panelPort, { path: '/api/update/status' });
  assert.equal(statusRes.statusCode, 200);
  const status = JSON.parse(statusRes.body);
  assert.equal(status.enabled, false);
  assert.equal(status.state, 'disabled');
  // Zaden wrazliwy szczegol (sciezki, URL-e) nie trafia do frontendu.
  assert.equal(JSON.stringify(status).includes('C:\\'), false);
  assert.equal(JSON.stringify(status).includes('github.com'), false);

  // GET na endpoint instalujacy jest odrzucany (405), nie uruchamia niczego.
  const getInstall = await request(panelPort, { path: '/api/update/install' });
  assert.equal(getInstall.statusCode, 405);

  // POST bez wymaganego naglowka jest odrzucany.
  const noHeader = await request(panelPort, { path: '/api/update/install', method: 'POST' });
  assert.equal(noHeader.statusCode, 403);

  // POST z obcym Originem jest odrzucany, mimo poprawnego naglowka.
  const foreignOrigin = await request(panelPort, {
    path: '/api/update/install', method: 'POST',
    headers: { 'X-Scyzoryk-Request': '1', Origin: 'https://zlosliwa-strona.example' }
  });
  assert.equal(foreignOrigin.statusCode, 403);

  // Poprawny lokalny Origin + naglowek dziala (choc aktualizacje sa
  // wylaczone w tym tescie, wiec konczy sie 409 "nie ma czego instalowac",
  // NIE 403/500 - to potwierdza, ze przeszlo przez ochrone do logiki biznesowej).
  const localOrigin = await request(panelPort, {
    path: '/api/update/install', method: 'POST',
    headers: { 'X-Scyzoryk-Request': '1', Origin: `http://127.0.0.1:${panelPort}` }
  });
  assert.equal(localOrigin.statusCode, 409);

  // Przegladarka nie moze przekazac wlasnego URL-a/wersji/komendy - cialo
  // zadania jest calkowicie ignorowane, wynik jest identyczny z/bez niego.
  const withMaliciousBody = await request(panelPort, {
    path: '/api/update/install', method: 'POST',
    headers: { 'X-Scyzoryk-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://zla.example/evil.exe', version: '0.0.0', command: 'calc.exe' })
  });
  assert.equal(withMaliciousBody.statusCode, 409); // ta sama odpowiedz co bez ciala - tresc byla ignorowana

  // /api/health zwraca wersje dzialajacej aplikacji.
  const health = JSON.parse((await request(panelPort, { path: '/api/health' })).body);
  assert.equal(typeof health.version, 'string');
  assert.ok(isValidVersion(health.version));

  // /api/update/acknowledge-result - ta sama ochrona co /install (audyt
  // rozdz. 4, P2).
  const ackGet = await request(panelPort, { path: '/api/update/acknowledge-result' });
  assert.equal(ackGet.statusCode, 405);

  const ackNoHeader = await request(panelPort, { path: '/api/update/acknowledge-result', method: 'POST' });
  assert.equal(ackNoHeader.statusCode, 403);

  const ackOk = await request(panelPort, {
    path: '/api/update/acknowledge-result', method: 'POST',
    headers: { 'X-Scyzoryk-Request': '1', Origin: `http://127.0.0.1:${panelPort}` }
  });
  assert.equal(ackOk.statusCode, 200);
  assert.equal(JSON.parse(ackOk.body).ok, true);
});

// =====================================================================
// Migracja/konfiguracja klucza OCR - do 2026-08-12 zyla tu jako
// lib/ocrConfigMigration.js (wbudowana w instalator konfiguracja Document AI
// migrowana do profilu uzytkownika). Ten mechanizm zostal usuniety razem z
// migracja OCR audytow na Google Gemini - zaden instalator juz nigdy nie
// bakuje zadnego sekretu, wiec nie ma juz niczego do migrowania. Rownowazne
// testy konfiguracji klucza API Gemini (src/geminiFieldEngine.js#isConfigured/
// saveUserApiKey) zyja teraz w test/group3-ocr.test.js.
// =====================================================================

// =====================================================================
// Statyczne sprawdzenie bezpieczenstwa workflow (zero sekretu OCR w
// publicznym workflow, blokada widocznosci repo w wewnetrznym workflow)
// =====================================================================

test('workflow publicznego wydania nigdy nie uzywa sekretu OCR (od 2026-08-12 zaden workflow go juz nie ma)', async () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release-public-installer.yml'), 'utf8');
  assert.doesNotMatch(workflow, /OCR_DOCAI/);
  assert.doesNotMatch(workflow, /Add-OcrConfigurationToStaging/);
  assert.match(workflow, /forbidden/i);
  assert.match(workflow, /tag Git.*nie zgadza sie z package\.json/i);
  assert.match(workflow, /permissions:\s*\n\s*contents: write/);
});

test('gotowy instalator nie ma juz bramki prywatnosci repo (nie ma zadnego sekretu do ochrony)', async () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build-ready-installer.yml'), 'utf8');
  assert.doesNotMatch(workflow, /Sprawdz, ze repozytorium jest prywatne/);
  assert.doesNotMatch(workflow, /Sprawdz sekret OCR/);
  assert.doesNotMatch(workflow, /OCR_DOCAI/);
});

// Cold-start apply: update-ui.js juz nigdy sam nie "czeka az polaczenie
// padnie" ani nie weryfikuje wersji po restarcie z poziomu przegladarki (ten
// caly dawny mechanizm - trackProgressUntilServerStops/waitForRestart -
// zakladal, ze klikniecie "zainstaluj" zabija/restartuje serwer NA ZYWO, co
// juz nigdy sie nie dzieje: LauncherApp.ApplyPendingUpdateIfAnyAsync stosuje
// aktualizacje dopiero przy nastepnym zimnym starcie, poza cyklem zycia tej
// karty). Rownowazna weryfikacja "czy po restarcie faktycznie dziala
// oczekiwana wersja" zyje teraz po stronie C# (UpdateApplier.cs +
// UpdateApplierTests.cs), nie tutaj.
test('update-ui.js: pobieranie NIGDY nie blokuje zamkniecia modala (nieniszczace - Node nie jest restartowany w tym kroku)', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-ui.js'), 'utf8');
  assert.doesNotMatch(source, /async function waitForRestart/);
  assert.doesNotMatch(source, /async function trackProgressUntilServerStops/);
  const closeModalFn = source.match(/function closeModal\(\) \{[\s\S]*?\n  \}/);
  assert.ok(closeModalFn, 'nie znaleziono closeModal');
  assert.doesNotMatch(closeModalFn[0], /if \(installStarted\) return;/);
});

test('update-ui.js: po pobraniu odpytuje status az do stanu koncowego "ready-for-restart"/"error", z zapamietana oczekiwana wersja', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-ui.js'), 'utf8');
  assert.match(source, /async function pollUntilReadyOrError\(expectedVersion\)/);
  assert.match(source, /status\.state === 'ready-for-restart'/);
  assert.match(source, /showReadyForRestartMessage/);
  // expectedVersion musi byc przekazywane od momentu kliknięcia "zainstaluj",
  // nie zgadywane pozniej.
  assert.match(source, /const expectedVersion = lastStatus \? lastStatus\.latestVersion : null;/);
  assert.match(source, /pollUntilReadyOrError\(expectedVersion\)/);
});

// =====================================================================
// 2026-12-30: wznawianie pobierania i "Zainstaluj teraz"
// =====================================================================

test('downloadToPartialFile: zerwane polaczenie jest wznawiane od miejsca przerwania (Range), suma sie zgadza', async () => {
  const bytes = crypto.randomBytes(300000);
  const ranges = [];
  const mock = await startMockServer((req, res) => {
    ranges.push(req.headers.range || null);
    const from = req.headers.range ? Number(/bytes=(\d+)-/.exec(req.headers.range)[1]) : 0;
    res.writeHead(from ? 206 : 200, {
      'Content-Length': bytes.length - from,
      ...(from ? { 'Content-Range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` } : {})
    });
    if (ranges.length < 4) {
      res.write(bytes.subarray(from, from + 70000));
      setTimeout(() => res.destroy(), 40);
    } else res.end(bytes.subarray(from));
  });
  const dir = tempDir('scz-dl-resume-');
  try {
    const dest = path.join(dir, 'plik.exe');
    const result = await downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, dest, { retryDelayMs: 5 });
    assert.equal(result.sha256, sha256Hex(bytes));
    assert.equal(sha256Hex(fs.readFileSync(result.partialPath)), sha256Hex(bytes));
    assert.equal(ranges[0], null);
    assert.ok(ranges.slice(1).every(r => /^bytes=[1-9]\d*-$/.test(r)), `kolejne proby maja dociagac reszte: ${ranges.join(', ')}`);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToPartialFile: serwer bez obslugi Range (200) - pobieranie od nowa, plik nie jest sklejony', async () => {
  const bytes = crypto.randomBytes(200000);
  let calls = 0;
  const mock = await startMockServer((req, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Length': bytes.length });
    if (calls === 1) { res.write(bytes.subarray(0, 50000)); setTimeout(() => res.destroy(), 40); } else res.end(bytes);
  });
  const dir = tempDir('scz-dl-norange-');
  try {
    const result = await downloadToPartialFile(`http://127.0.0.1:${mock.port}/x`, path.join(dir, 'plik.exe'), { retryDelayMs: 5 });
    assert.equal(result.bytes, bytes.length);
    assert.equal(sha256Hex(fs.readFileSync(result.partialPath)), sha256Hex(bytes));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function readyService(deps = {}) {
  const bytes = crypto.randomBytes(5000);
  const hash = sha256Hex(bytes);
  const release = buildFakeRelease('9.9.9', bytes);
  const rootDir = tempDir('scz-svc-root-');
  fs.writeFileSync(path.join(rootDir, 'Scyzoryk.exe'), '# test');
  const spawned = [];
  const made = makeTestService({
    rootDir,
    fetchLatestRelease: async () => release,
    downloadText: async () => `${hash}  ${release.installerAsset.name}`,
    parseSha256File: text => text.split(/\s+/)[0],
    downloadToPartialFile: async (url, dest) => {
      fs.writeFileSync(`${dest}.partial`, bytes);
      return { bytes: bytes.length, sha256: hash, partialPath: `${dest}.partial` };
    },
    deps: {
      spawnUpdater: async (exe, args) => { spawned.push({ exe, args }); return 1; },
      confirmUpdaterStarted: async () => true,
      ...deps
    }
  });
  await made.service.checkForUpdate();
  await made.service.startInstall().flowPromise;
  assert.equal(made.service.getStatusPayload().state, 'ready-for-restart');
  return { ...made, spawned, rootDir, pendingPath: path.join(made.updateRoot, 'pending-update.json') };
}

test('applyNow: uruchamia kopie Scyzoryk.exe --apply-update z PID panelu i kasuje znacznik', async () => {
  const { service, spawned, rootDir, pendingPath } = await readyService();
  const result = await service.applyNow();
  assert.equal(result.started, true);
  assert.equal(result.expectedVersion, '9.9.9');
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].exe, /9\.9\.9.Scyzoryk\.exe$/);
  assert.equal(spawned[0].args[0], '--apply-update');
  assert.equal(spawned[0].args[2], '9.9.9');
  assert.equal(spawned[0].args[3], rootDir);
  assert.equal(spawned[0].args[4], String(process.pid));
  assert.equal(spawned[0].args[6], '--show-progress');
  assert.equal(fs.existsSync(pendingPath), false, 'inaczej nastepny start zainstaluje to samo drugi raz');
  assert.equal(service.getStatusPayload().state, 'installing');
});

test('applyNow: pracujace narzedzie blokuje instalacje, znacznik zostaje na nastepny start', async () => {
  const { service, spawned, pendingPath } = await readyService({ getBusyTools: async () => ['Dobory Varmero'] });
  const result = await service.applyNow();
  assert.equal(result.started, false);
  assert.equal(result.statusCode, 409);
  assert.match(result.message, /Dobory Varmero/);
  assert.equal(spawned.length, 0);
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(service.getStatusPayload().state, 'ready-for-restart');
});

test('applyNow: aktualizator nie wystartowal (np. antywirus) - znacznik zostaje, mozna zainstalowac przez restart', async () => {
  const { service, pendingPath } = await readyService({ confirmUpdaterStarted: async () => false });
  const result = await service.applyNow();
  assert.equal(result.started, false);
  assert.equal(result.statusCode, 500);
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(service.getStatusPayload().state, 'ready-for-restart');
});

test('applyNow: bez pobranej aktualizacji i przy uszkodzonym pliku nic nie jest uruchamiane', async () => {
  const { service: empty } = makeTestService({});
  assert.equal((await empty.applyNow()).statusCode, 409);

  const { service, spawned, pendingPath } = await readyService();
  const { installerPath } = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  fs.appendFileSync(installerPath, 'x');
  const result = await service.applyNow();
  assert.equal(result.started, false);
  assert.match(result.message, /uszkodzony/);
  assert.equal(spawned.length, 0);
  assert.equal(service.getStatusPayload().state, 'available');
});

test('trwajace zadanie zmieniajace stan jest widoczne w naglowku /api/health (X-Scyzoryk-Busy)', async () => {
  const { applySecurityHeaders, applyMutationGuard } = require('../lib/localRequestSecurity');
  const express = require('../apps/drukarka/node_modules/express');
  const app = express();
  applySecurityHeaders(app, "default-src 'self'");
  applyMutationGuard(app, (req, res) => res.status(403).end());
  let finish;
  app.post('/praca', (req, res) => { finish = () => res.json({ ok: true }); });
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const busy = async () => (await fetch(`${base}/api/health`)).headers.get('x-scyzoryk-busy');
    assert.equal(await busy(), null);
    const work = fetch(`${base}/praca`, { method: 'POST', headers: { 'X-Scyzoryk-Request': '1' } });
    while (!finish) await new Promise(r => setTimeout(r, 5));
    assert.equal(await busy(), '1');
    finish();
    await (await work).text();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(await busy(), null);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('update-ui.js: blad sprawdzania ma pierwszenstwo przed "Masz najnowsza wersje", pobieranie nie ma limitu 5 minut', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'update-ui.js'), 'utf8');
  assert.ok(source.indexOf('if (status && status.error) showCheckToast') < source.indexOf('Masz najnowszą wersję${'));
  assert.doesNotMatch(source, /i < 300/);
  assert.match(source, /\/api\/update\/apply/);
});
