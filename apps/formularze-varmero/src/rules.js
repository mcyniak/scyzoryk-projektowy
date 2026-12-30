// Czysta logika doboru - bez Excela, bez przegladarki. Parser liczb
// wzorowany 1:1 na apps/formularze-ecodan/src/rules.js#parseStrictDecimal:
// wieloznaczny zapis typu "7/8" albo "10+6" jest jawnie odrzucany zamiast po
// cichu sklejany w jedna cyfre (ten sam realny blad, ktory tamta appka juz
// raz zlapala - patrz komentarz w oryginale).
function parseStrictDecimal(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { value: 0, raw, present: false, valid: true, error: null };
  const normalized = raw.replace(/,/g, '.');
  const numberGroups = normalized.match(/-?\d+(?:\.\d+)?/g) || [];
  if (/[/+]/.test(normalized) || numberGroups.length > 1) {
    return { value: 0, raw, present: true, valid: false, error: `niejednoznaczna wartość "${raw}" - podaj jedną liczbę, nie zakres/sumę` };
  }
  if (numberGroups.length !== 1) {
    return { value: 0, raw, present: true, valid: false, error: `nie rozpoznaję liczby w wartości "${raw}"` };
  }
  const parsed = Number(numberGroups[0]);
  if (parsed < 0) {
    return { value: 0, raw, present: true, valid: false, error: `wartość ujemna "${raw}" nie jest tu dopuszczalna` };
  }
  return { value: parsed, raw, present: true, valid: true, error: null };
}

export function parseOzc(value) {
  const r = parseStrictDecimal(value);
  return { ozcKw: r.value, raw: r.raw, present: r.present, valid: r.valid, error: r.error ? `Nie rozumiem wartości OZC: ${r.error}.` : null };
}

export function parseHeatingSharePercent(value, fieldLabel) {
  const r = parseStrictDecimal(value);
  return { percent: r.value, raw: r.raw, present: r.present, valid: r.valid, error: r.error ? `Nie rozumiem wartości "${fieldLabel}": ${r.error}.` : null };
}

// Rodzaj ogrzewania na kalkulatorze Varmero to wybor binarny (podlogowe 35C
// / sredniotemperaturowe 55C), a tabela adresowa ma dwie osobne kolumny
// procentowe (grzejnikowe/podlogowe) - wiekszosc grzejnikowa = 55C,
// wiekszosc/rownowaga podlogowa = 35C. Prog 50% jest tymczasowy - do
// potwierdzenia z wlascicielem przy realnym wdrozeniu (patrz plan).
export function chooseHeatingType(radiatorsPercent, floorPercent) {
  if (radiatorsPercent > floorPercent) return 'ogrzewanie średniotemperaturowe 55 ℃';
  return 'ogrzewanie podłogowe 35 ℃';
}

// Model pompy wybiera PROJEKTANT i wpisuje go w tabeli adresowej (kolumna
// "Model pompy", obok "Moc dobrana") - to jest zrodlo prawdy. Do 1.9.0 program
// tej kolumny w ogole nie czytal i dobieral model sam, z progow 8/12/20 kW
// zgadnietych z nazw modeli. Zgloszenie Anity z 2026-12-30 (Stary Sacz): 23 ze
// 105 adresow dostaly pompe o rozmiar za duza (OZC 9,161 -> 9012 zamiast 9008,
// OZC 13,057 -> 9020 zamiast 9012). Zadnym progiem nie da sie tego odtworzyc:
// w tej samej tabeli OZC 9,12 ma VPM9012, a 9,161 ma VPM9008.
//
// maxOzcKw sluzy WYLACZNIE tabelom bez wpisanego modelu. Wartosci sa
// wyprowadzone z decyzji projektanta w tej tabeli (9008 do ok. 9,1 kW, 9012 do
// 13,716, 9020 od 14,545), nie z karty katalogowej - dlatego taki wynik zawsze
// niesie needsConfirmation:true.
const VPM_MODELS = [
  { model: 'VPM 9008', nominalKw: 8, maxOzcKw: 9.1 },
  { model: 'VPM 9012', nominalKw: 12, maxOzcKw: 14 },
  { model: 'VPM 9020', nominalKw: 20, maxOzcKw: 20 }
];

export function chooseVpmModel(ozcKw) {
  const fit = VPM_MODELS.find(m => m.maxOzcKw >= ozcKw);
  const chosen = fit || VPM_MODELS[VPM_MODELS.length - 1];
  return {
    model: chosen.model,
    source: 'ozc',
    needsConfirmation: true,
    reason: fit
      ? `Brak modelu w tabeli - dobrano orientacyjnie z OZC ${ozcKw} kW, sprawdź przed zgłoszeniem.`
      : `Zapotrzebowanie ${ozcKw} kW przekracza największy model - wymaga ręcznego sprawdzenia.`
  };
}

// "VPM9008", "VPM 9008", "Varmero VPM-9008", "9008" -> "VPM 9008" (dokladnie
// tekst opcji w kalkulatorze). Kazdy inny wpis (inny producent, dwa modele
// naraz, "2xVPM9020") -> null: nie zgadujemy, co autor mial na mysli.
export function parseVpmModel(value) {
  const compact = String(value ?? '').toUpperCase().replace(/[\s\-_]+/g, '');
  const match = /^(?:VARMERO)?(?:VPM)?(9008|9012|9020)$/.exec(compact);
  return match ? `VPM ${match[1]}` : null;
}

function isBlankCell(value) {
  return /^[\s\-–—]*$/.test(String(value ?? ''));
}

// Kolejnosc: "Model pompy" > "Moc dobrana" (8/12/20) > orientacyjnie z OZC.
// Wpisany, ale nierozpoznany model (np. Mitsubishi PUZ-SHWM...) to BLAD, a nie
// powod do dobierania z OZC - inaczej do Varmero poszloby prawdziwe zgloszenie
// na pompe, ktorej nikt nie wybral.
export function resolveVpmDevice({ ozcKw, pumpModel, selectedPowerKw }) {
  const power = parseStrictDecimal(selectedPowerKw);
  const byPower = power.valid && power.present ? VPM_MODELS.find(m => m.nominalKw === power.value) : null;

  if (!isBlankCell(pumpModel)) {
    const model = parseVpmModel(pumpModel);
    if (!model) {
      return { device: null, error: `Model pompy "${String(pumpModel).trim()}" w tabeli nie jest modelem Varmero VPM 9008, 9012 ani 9020.` };
    }
    const conflict = Boolean(byPower && byPower.model !== model);
    return {
      device: {
        model,
        source: 'tabela',
        needsConfirmation: conflict,
        reason: conflict
          ? `Tabela jest niespójna: model ${model}, ale moc dobrana ${power.value} kW. Użyto modelu.`
          : 'Model z kolumny "Model pompy" w tabeli.'
      },
      error: null
    };
  }
  if (byPower) {
    return { device: { model: byPower.model, source: 'tabela', needsConfirmation: false, reason: 'Model z kolumny "Moc dobrana" w tabeli.' }, error: null };
  }
  return { device: chooseVpmModel(ozcKw), error: null };
}

// Druga warstwa obrony (jak w Ecodanie) - nigdy nie pozwalamy automatyzacji
// ruszyc do przegladarki z niepelnymi/niepewnymi danymi, nawet jesli jakas
// inna sciezka (np. pojedyncze /api/calculate) ominie walidacje w excel.js.
export function calculate(input) {
  const ozc = parseOzc(input?.ozc);
  const radiators = parseHeatingSharePercent(input?.radiatorsPercent, 'Ogrzewanie grzejnikowe');
  const floor = parseHeatingSharePercent(input?.floorPercent, 'Ogrzewanie podłogowe');
  const errors = [ozc.error, radiators.error, floor.error].filter(Boolean);
  if (!ozc.present) errors.push('Brak wartości OZC - nie da się dobrać urządzenia bez zapotrzebowania budynku.');
  if (!errors.length && ozc.ozcKw <= 0) errors.push('Wartość OZC musi być większa od zera.');

  const valid = errors.length === 0;
  const heatingType = valid ? chooseHeatingType(radiators.percent, floor.percent) : null;
  const resolved = valid
    ? resolveVpmDevice({ ozcKw: ozc.ozcKw, pumpModel: input?.pumpModel, selectedPowerKw: input?.selectedPowerKw })
    : { device: null, error: null };
  if (resolved.error) errors.push(resolved.error);

  return {
    input: { ozcKw: ozc.ozcKw, radiatorsPercent: radiators.percent, floorPercent: floor.percent },
    calculated: { heatingType, device: resolved.device, errors, valid: errors.length === 0, unknownPumpModel: Boolean(resolved.error) }
  };
}
